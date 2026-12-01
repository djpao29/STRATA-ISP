import type { WAMessage, WAMessageKey, WAVersion, WASocket } from 'baileys'
import { prisma } from '@/lib/prisma'
import { encrypt } from '@/lib/crypto'
import { loadAuth, wipeAuth } from './auth-store'
import { saveIncoming, saveReceipt, saveRejection } from './inbox'
import type { Transport } from './queue'
import { ackFailure, backoffMs, onClose, WaSendError } from './rules'
import { logEvent, pauseSending } from './state'

// Baileys es un módulo ESM: se carga con import() y Next no lo empaqueta (serverComponentsExternalPackages).
const baileys = () => import('baileys')
type Baileys = Awaited<ReturnType<typeof baileys>>

const ACK_TIMEOUT_MS = 25_000
const SEND_TIMEOUT_MS = 60_000
const VERSION_TTL_MS = 6 * 3_600_000

let version: { value: WAVersion; at: number } | null = null

/** Versión vigente de WhatsApp Web: con la que trae la librería, WhatsApp rechaza la conexión al quedar antigua. */
async function waVersion(b: Baileys, tenantId: string): Promise<WAVersion | undefined> {
  if (version && Date.now() - version.at < VERSION_TTL_MS) return version.value
  const r = await b.fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10_000) }).catch(() => null)
  if (r?.isLatest) {
    version = { value: r.version, at: Date.now() }
    await prisma.waSession.update({ where: { tenantId }, data: { waVersion: r.version.join('.') } })
    return r.version
  }
  const saved = (await prisma.waSession.findUnique({ where: { tenantId }, select: { waVersion: true } }))?.waVersion?.split('.').map(Number)
  return saved?.length === 3 && saved.every(Number.isFinite) ? (saved as WAVersion) : undefined
}

const silent = {
  level: 'silent',
  child: () => silent,
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
}

const seconds = (v: unknown) => Number(v && typeof v === 'object' && 'toNumber' in v ? (v as { toNumber(): number }).toNumber() : v)

/**
 * Conexión de una empresa con WhatsApp. La crea y la cierra el motor, que garantiza con el bloqueo que
 * solo hay una en todo el sistema (`owned`).
 */
export class WaConnection implements Transport {
  private sock: WASocket | null = null
  private b: Baileys | null = null
  private closed = false
  private attempt = 0
  private badSessions = 0
  private timer?: NodeJS.Timeout
  private auth: Awaited<ReturnType<typeof loadAuth>> | null = null
  private work: Promise<unknown> = Promise.resolve()
  private acks = new Map<string, (error: WaSendError | null) => void>()
  connected = false
  /** La conexión terminó por decisión de WhatsApp o del usuario: el motor no la vuelve a abrir. */
  finished = false

  constructor(
    readonly tenantId: string,
    private readonly owned: () => boolean
  ) {}

  private get live() {
    return !this.closed && this.owned()
  }

  private async set(data: Parameters<typeof prisma.waSession.update>[0]['data']) {
    if (this.live) await prisma.waSession.update({ where: { tenantId: this.tenantId }, data })
  }

  /** Los eventos se guardan en orden y un fallo no detiene los siguientes. */
  private queue(what: string, job: () => Promise<unknown>) {
    this.work = this.work.then(job).catch((e) => console.error(`[whatsapp] ${what}:`, e instanceof Error ? e.message : e))
    return this.work
  }

  async open() {
    if (!this.live) return
    try {
      this.b ??= await baileys()
      const b = this.b
      await this.auth?.settled()
      try {
        this.auth = await loadAuth(this.tenantId, b, () => this.live)
      } catch (e) {
        console.error('[whatsapp] sesión ilegible', e instanceof Error ? e.message : e)
        await this.stop('ERROR', 'La sesión guardada no se puede descifrar (¿cambió ENCRYPTION_KEY?). Vuelve a vincular el número.')
        return
      }
      const { state, saveCreds } = this.auth
      await this.set({ status: 'RECONNECTING', qrEnc: null, qrAt: null })
      const v = await waVersion(b, this.tenantId)
      if (!this.live) return
      const sock = b.makeWASocket({
        ...(v ? { version: v } : {}),
        auth: { creds: state.creds, keys: b.makeCacheableSignalKeyStore(state.keys, silent) },
        logger: silent,
        browser: b.Browsers.ubuntu('Chrome'),
        // El teléfono sigue recibiendo sus notificaciones.
        markOnlineOnConnect: false,
        // Ni historial ni grupos, estados o canales: solo conversaciones nuevas con personas.
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        shouldIgnoreJid: (jid) => !!(b.isJidGroup(jid) || b.isJidBroadcast(jid) || b.isJidNewsletter(jid)),
        emitOwnEvents: false,
        getMessage: (key) => this.stored(key),
      })
      this.sock = sock
      const mine = () => this.sock === sock

      sock.ev.on('creds.update', () => {
        if (mine()) saveCreds().catch((e) => console.error('[whatsapp] guardar sesión', e instanceof Error ? e.message : e))
      })
      sock.ev.on('connection.update', (u) => {
        if (!mine()) return
        if (u.qr) {
          const qr = u.qr
          void this.queue('qr', () => this.set({ status: 'WAITING_SCAN', qrEnc: encrypt(qr), qrAt: new Date(), lastError: null }))
        }
        if (u.reachoutTimeLock?.isActive) {
          const until = u.reachoutTimeLock.timeEnforcementEnds
          void this.queue('restricción', () => pauseSending(this.tenantId, `Pausa automática: WhatsApp restringió este número${until ? ` hasta el ${until.toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}`))
        }
        if (u.connection === 'open') void this.queue('conectado', () =>
            this.onOpen(sock).catch(async (e) => {
              // Sin poder guardar el estado no se queda a medias: se cierra y se reintenta.
              await sock.end(e instanceof Error ? e : undefined)
              throw e
            })
          )
        if (u.connection === 'close') {
          const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode
          this.connected = false
          this.sock = null
          this.failPending()
          void this.queue('cierre', () => this.onClosed(code, u.lastDisconnect?.error?.message))
        }
      })
      sock.ev.on('messages.upsert', ({ messages }) => {
        for (const m of messages) void this.queue('mensaje', () => this.onMessage(m, sock))
      })
      sock.ev.on('messages.update', (updates) => {
        for (const { key, update } of updates) {
          if (!key.id || !key.fromMe) continue
          const id = key.id
          const status = update.status
          if (status === b.proto.WebMessageInfo.Status.ERROR) {
            const code = String(update.messageStubParameters?.[0] ?? 'desconocido')
            const waiting = this.acks.get(id)
            if (waiting) waiting(ackFailure(code))
            else void this.queue('rechazo', () => saveRejection(this.tenantId, id, code))
          } else if (status != null && status >= 3) {
            this.acks.get(id)?.(null)
            void this.queue('entrega', () => saveReceipt(this.tenantId, id, status >= 4 ? 'READ' : 'DELIVERED'))
          }
        }
      })
      // Confirmación del servidor de WhatsApp: el mensaje fue aceptado.
      sock.ws.on('CB:ack,class:message', (node: { attrs: Record<string, string> }) => {
        if (!node.attrs.error && node.attrs.id) {
          const id = node.attrs.id
          if (this.acks.has(id)) this.acks.get(id)!(null)
          else void this.queue('confirmación', () => saveReceipt(this.tenantId, id, 'SENT'))
        }
      })
    } catch (e) {
      console.error('[whatsapp] abrir', e instanceof Error ? e.message : e)
      await this.retry(e instanceof Error ? e.message : 'No se pudo conectar').catch(() => undefined)
    }
  }

  private async onOpen(sock: WASocket) {
    if (!this.live || this.sock !== sock) return
    this.attempt = 0
    this.badSessions = 0
    const me = sock.user
    await this.auth?.saveCreds()
    await this.set({
      status: 'CONNECTED',
      qrEnc: null,
      qrAt: null,
      phone: me?.id?.split(/[:@]/)[0] ?? null,
      pushName: me?.name ?? null,
      connectedAt: new Date(),
      lastError: null,
    })
    this.connected = true
    await logEvent(this.tenantId, 'info', 'conexion', `Conectado con el número +${me?.id?.split(/[:@]/)[0] ?? '?'}`)
  }

  private async onClosed(code: number | undefined, message?: string) {
    if (!this.live) return
    await this.auth?.settled()
    const linked = !!this.auth?.state.creds.me
    const action = onClose(code, linked)
    switch (action) {
      case 'reconnect-now':
        // Normal justo después de escanear: WhatsApp pide abrir de nuevo con la sesión recién creada.
        this.schedule(300)
        await this.set({ status: 'RECONNECTING', qrEnc: null, qrAt: null })
        return
      case 'logged-out':
        await wipeAuth(this.tenantId)
        await this.stop('DISCONNECTED', 'La vinculación se cerró desde el teléfono (Dispositivos vinculados). Vuelve a vincular el número.')
        return
      case 'restricted':
        await pauseSending(this.tenantId, 'Pausa automática: WhatsApp rechazó la sesión (posible restricción del número)')
        await this.stop('ERROR', 'WhatsApp rechazó la conexión de este número (403). Puede estar restringido: revísalo en el teléfono antes de reconectar.')
        return
      case 'replaced':
        await this.stop('ERROR', 'La misma sesión se abrió en otro lugar. Se detuvo aquí para no dañar la vinculación.')
        return
      case 'qr-expired':
        await this.stop('DISCONNECTED', 'El código QR caducó sin escanearse. Genera uno nuevo.')
        return
      case 'bad-session':
        if (++this.badSessions >= 3) {
          await this.stop('ERROR', `WhatsApp no acepta la sesión guardada (${code}). Vuelve a vincular el número.`)
          return
        }
        await this.retry(`Sesión rechazada (${code})`)
        return
      default:
        if (code === 405) version = null // versión antigua: se vuelve a consultar
        await this.retry(message ? `${message}${code ? ` (${code})` : ''}` : `Conexión cerrada (${code ?? 'sin código'})`)
    }
  }

  private async retry(reason: string) {
    const wait = backoffMs(this.attempt++, Math.random())
    this.schedule(wait)
    await this.set({ status: 'RECONNECTING', qrEnc: null, qrAt: null, lastError: reason.slice(0, 300), disconnectedAt: new Date() })
    if (this.attempt === 1 || this.attempt % 10 === 0) await logEvent(this.tenantId, 'warn', 'conexion', `Reconectando (intento ${this.attempt}): ${reason}`)
  }

  private schedule(ms: number) {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.open(), ms)
  }

  /** Termina y deja dicho por qué. No se reconecta sola. */
  private async stop(status: 'DISCONNECTED' | 'ERROR', reason: string) {
    await this.set({ status, wanted: false, qrEnc: null, qrAt: null, lastError: reason, disconnectedAt: new Date() })
    await logEvent(this.tenantId, status === 'ERROR' ? 'error' : 'warn', 'conexion', reason)
    this.finished = true
    await this.close()
  }

  /** Cierra sin desvincular: la sesión guardada sigue valiendo. */
  async close() {
    clearTimeout(this.timer)
    const sock = this.sock
    this.sock = null
    this.connected = false
    this.failPending()
    // Las claves que Baileys estuviera guardando terminan de escribirse antes de ceder la sesión.
    await Promise.race([this.auth?.settled(), new Promise((r) => setTimeout(r, 3000))])
    this.closed = true
    try {
      await sock?.end(undefined)
    } catch {
      /* ya estaba cerrada */
    }
  }

  /** Cierra la sesión en WhatsApp (desaparece de «Dispositivos vinculados») y borra lo guardado. */
  async logout() {
    const sock = this.sock
    this.sock = null
    this.connected = false
    this.failPending()
    clearTimeout(this.timer)
    let remote = false
    try {
      if (sock && this.auth?.state.creds.me) {
        await Promise.race([sock.logout().then(() => (remote = true)), new Promise((r) => setTimeout(r, 8000))])
      } else await sock?.end(undefined)
    } catch (e) {
      console.error('[whatsapp] cerrar sesión', e instanceof Error ? e.message : e)
    }
    await this.auth?.settled()
    this.closed = true
    return remote
  }

  private failPending() {
    for (const [, done] of this.acks) done(new WaSendError('uncertain', 'La conexión se cortó durante el envío: no se sabe si salió. No se reintenta solo para no duplicarlo'))
    this.acks.clear()
  }

  /** Envía un texto y espera la confirmación del servidor de WhatsApp. */
  async send(m: { address: string; body: string; waId: string; known: boolean }) {
    const sock = this.sock
    if (!sock || !this.connected || !this.live) throw new WaSendError('transient', 'WhatsApp no está conectado')
    let jid = m.address.startsWith('lid:') ? `${m.address.slice(4)}@lid` : `${m.address}@s.whatsapp.net`
    if (!m.known && !m.address.startsWith('lid:')) {
      const found = await sock.onWhatsApp(m.address).catch(() => undefined)
      if (!found) throw new WaSendError('transient', 'No se pudo comprobar si el número tiene WhatsApp')
      if (!found[0]?.exists) throw new WaSendError('permanent', 'El número no tiene WhatsApp')
      jid = found[0].jid
    }
    // Pudo activarse la parada mientras se comprobaba el número.
    const s = await prisma.waSession.findUnique({ where: { tenantId: this.tenantId }, select: { emergency: true, paused: true } })
    if (s?.emergency) throw new WaSendError('uncertain', 'Parada de emergencia')
    if (s?.paused) throw new WaSendError('transient', 'Envíos en pausa')

    let timer: NodeJS.Timeout | undefined
    const ack = new Promise<WaSendError | null>((resolve) => this.acks.set(m.waId, resolve))
    const timeout = (ms: number, text: string) => new Promise<WaSendError>((resolve) => (timer = setTimeout(() => resolve(new WaSendError('uncertain', text)), ms)))
    try {
      // Sin vista previa de enlaces: evita que el servidor visite direcciones escritas en un mensaje.
      const sending = sock.sendMessage(jid, { text: m.body, linkPreview: null }, { messageId: m.waId }).then(
        () => null,
        (e: unknown) => new WaSendError('uncertain', `Error al enviar: ${e instanceof Error ? e.message : 'desconocido'}. No se reintenta solo para no duplicarlo`)
      )
      const first = await Promise.race([sending, ack.then((r) => r ?? ('ok' as const)), timeout(SEND_TIMEOUT_MS, 'WhatsApp no respondió al enviar: no se sabe si salió')])
      clearTimeout(timer)
      if (first === 'ok') return
      if (first) throw first
      const r = await Promise.race([ack, timeout(ACK_TIMEOUT_MS, 'WhatsApp no confirmó el mensaje: no se sabe si salió. No se reintenta solo para no duplicarlo')])
      if (r) throw r
    } finally {
      clearTimeout(timer)
      this.acks.delete(m.waId)
    }
  }

  /** Texto de un mensaje ya enviado, por si el teléfono del destinatario pide repetirlo para descifrarlo. */
  private async stored(key: WAMessageKey) {
    if (!key.id) return undefined
    const m = await prisma.waMessage.findFirst({ where: { tenantId: this.tenantId, waId: key.id, kind: { not: 'INBOUND' } }, select: { body: true } })
    return m ? { conversation: m.body } : undefined
  }

  private async onMessage(m: WAMessage, sock: WASocket) {
    const b = this.b!
    const jid = m.key.remoteJid
    if (!m.key.id || !jid || !this.live) return
    const isLid = b.isLidUser(jid)
    if (!isLid && !b.isPnUser(jid)) return // grupos, estados y canales no se guardan
    const body = messageText(b, m)
    if (!body) return
    const alt = m.key.remoteJidAlt
    let pn: string | null = isLid ? (alt && b.isPnUser(alt) ? alt : null) : jid
    if (!pn && isLid) pn = (await sock.signalRepository.lidMapping.getPNForLID(jid).catch(() => null)) ?? null
    const lid = isLid ? jid : alt && b.isLidUser(alt) ? alt : null
    const user = (j: string) => j.split('@')[0].split(':')[0]
    const own = this.auth?.state.creds.me?.id
    if (pn && own && user(pn) === user(own)) return // mensajes a uno mismo
    const at = seconds(m.messageTimestamp)
    const incoming = {
      waId: m.key.id,
      address: pn ? user(pn) : `lid:${user(jid)}`,
      lid: lid ? `lid:${user(lid)}` : undefined,
      fromMe: !!m.key.fromMe,
      body,
      name: m.pushName,
      at: Number.isFinite(at) && at > 0 ? new Date(at * 1000) : new Date(),
    }
    // WhatsApp no lo vuelve a entregar: si la base está ocupada (p. ej. restaurando) se insiste antes de darlo por perdido.
    for (let i = 0; ; i++) {
      try {
        await saveIncoming(this.tenantId, incoming)
        return
      } catch (e) {
        if (i >= 4 || this.closed) throw e
        await new Promise((r) => setTimeout(r, 2000 * (i + 1)))
      }
    }
  }
}

/** Texto visible de un mensaje. Los archivos se anotan (se ven en el teléfono); lo demás se ignora. */
export function messageText(b: Pick<Baileys, 'extractMessageContent'>, m: Pick<WAMessage, 'message'>): string | null {
  const c = b.extractMessageContent(m.message)
  if (!c) return null
  const file = (label: string, caption?: string | null) => (caption ? `[${label}] ${caption}` : `[${label}]`)
  if (c.conversation) return c.conversation
  if (c.extendedTextMessage?.text) return c.extendedTextMessage.text
  if (c.imageMessage) return file('Imagen', c.imageMessage.caption)
  if (c.videoMessage) return file('Video', c.videoMessage.caption)
  if (c.documentMessage) return file('Documento', c.documentMessage.caption || c.documentMessage.fileName)
  if (c.audioMessage) return c.audioMessage.ptt ? '[Nota de voz]' : '[Audio]'
  if (c.stickerMessage) return '[Sticker]'
  if (c.locationMessage || c.liveLocationMessage) return '[Ubicación]'
  if (c.contactMessage || c.contactsArrayMessage) return '[Contacto]'
  if (c.buttonsResponseMessage?.selectedDisplayText) return c.buttonsResponseMessage.selectedDisplayText
  if (c.listResponseMessage?.title) return c.listResponseMessage.title
  if (c.pollCreationMessage || c.pollCreationMessageV3) return '[Encuesta]'
  return null
}
