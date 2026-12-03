import bigInt from 'big-integer'
import { Api, TelegramClient } from 'telegram'
import { StringSession } from 'telegram/sessions'
import { computeCheck } from 'telegram/Password'
import { prisma } from '@/lib/prisma'
import { audit } from '@/lib/audit'
import { decrypt, encrypt } from '@/lib/crypto'
import { TgError } from './api'

/**
 * Cuenta personal de Telegram (MTProto, con GramJS): escribe a los clientes por su número de teléfono, sin que tengan
 * que vincularse. Requiere la API ID y la API hash de la empresa (my.telegram.org) y un inicio de sesión con el código
 * que Telegram envía a esa cuenta (y la contraseña de verificación en dos pasos, si la tiene).
 *
 * Telegram limita mucho a las cuentas que escriben en masa a desconocidos: el envío va con ritmo propio y se detiene
 * solo si Telegram lo pide (FLOOD_WAIT / PEER_FLOOD).
 */

export type Peer = { userId: string; accessHash: string }

/** Lo que el envío necesita de la cuenta (la real usa GramJS; las pruebas, un doble). */
export type AccountTransport = {
  /** Busca el usuario de Telegram de un teléfono; null si no tiene Telegram o no permite que lo encuentren. */
  resolve(phone: string, name: string): Promise<Peer | null>
  /** Envía (HTML de Telegram) y devuelve el número del mensaje. */
  send(peer: Peer, html: string): Promise<string>
  close(): Promise<void>
}

const opts = { connectionRetries: 3, deviceModel: 'ISP Manager', appVersion: '1.0', systemVersion: 'Servidor', useWSS: false }

/** Traduce los errores de Telegram (RPC) a los del sistema. Nunca incluye claves ni sesión. */
export function accountError(e: unknown): TgError {
  const msg = (e as { errorMessage?: string })?.errorMessage ?? (e instanceof Error ? e.message : String(e))
  const seconds = (e as { seconds?: number })?.seconds
  if (/FLOOD_WAIT|SLOWMODE_WAIT|FLOOD_PREMIUM_WAIT/.test(msg)) return new TgError(`Telegram pidió esperar ${seconds ?? '?'} s antes de seguir`, 'transient', seconds)
  if (/PEER_FLOOD/.test(msg)) return new TgError('Telegram limitó esta cuenta por enviar a muchos desconocidos (PEER_FLOOD). Se pausan los envíos por la cuenta.', 'conflict')
  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/.test(msg))
    return new TgError('La sesión de Telegram se cerró (desde el teléfono o por Telegram). Vuelve a iniciar sesión.', 'auth')
  if (/USER_PRIVACY_RESTRICTED|USER_IS_BLOCKED|INPUT_USER_DEACTIVATED|PEER_ID_INVALID|USER_ID_INVALID|YOU_BLOCKED_USER/.test(msg))
    return new TgError(`No se le puede escribir por Telegram (${msg})`, 'blocked')
  if (/TIMEOUT|Not connected|disconnected|ECONN|ETIMEDOUT|network/i.test(msg)) return new TgError(`Sin conexión con Telegram: ${msg}`, 'transient')
  return new TgError(`Telegram rechazó la operación: ${msg}`, 'permanent')
}

async function client(apiId: number, apiHash: string, session = '') {
  const c = new TelegramClient(new StringSession(session), apiId, apiHash, opts)
  c.setLogLevel('error' as never)
  await c.connect()
  return c
}

const save = (c: TelegramClient) => encrypt((c.session as StringSession).save())

/** Paso 1: guarda la API ID/hash y el número, y pide a Telegram el código de inicio de sesión. */
export async function startLogin(user: { id: string; tenantId: string }, input: { apiId: number; apiHash: string; phone: string }) {
  const phone = input.phone.replace(/\D/g, '')
  if (!/^\d{8,15}$/.test(phone)) throw new Error('Escribe el número con código de país, solo dígitos (ej. 18091234567).')
  if (!Number.isInteger(input.apiId) || input.apiId <= 0) throw new Error('La API ID es un número (my.telegram.org › API development tools).')
  if (!/^[a-f0-9]{32}$/i.test(input.apiHash)) throw new Error('La API hash tiene 32 caracteres (my.telegram.org › API development tools).')
  const c = await client(input.apiId, input.apiHash)
  try {
    const r = await c.invoke(new Api.auth.SendCode({ phoneNumber: `+${phone}`, apiId: input.apiId, apiHash: input.apiHash, settings: new Api.CodeSettings({}) }))
    if (!(r instanceof Api.auth.SentCode)) throw new Error('Esa cuenta ya tenía la sesión iniciada; vuelve a intentarlo.')
    const data = { apiId: input.apiId, apiHashEnc: encrypt(input.apiHash), phone, sessionEnc: save(c), phoneCodeHash: r.phoneCodeHash, status: 'WAITING_CODE' as const, lastError: null }
    await prisma.telegramAccount.upsert({ where: { tenantId: user.tenantId }, update: data, create: { tenantId: user.tenantId, ...data } })
    await audit({ tenantId: user.tenantId, userId: user.id, action: 'telegram.account_code', entity: 'TelegramAccount', details: { phone: `…${phone.slice(-4)}` } })
  } catch (e) {
    if (e instanceof Error && !(e as { errorMessage?: string }).errorMessage) throw e
    throw new Error(accountError(e).message)
  } finally {
    await c.disconnect().catch(() => undefined)
  }
}

async function finish(tenantId: string, c: TelegramClient) {
  const me = (await c.getMe()) as Api.User
  await prisma.telegramAccount.update({
    where: { tenantId },
    data: {
      sessionEnc: save(c),
      phoneCodeHash: null,
      status: 'CONNECTED',
      userId: String(me.id),
      username: me.username ?? null,
      name: [me.firstName, me.lastName].filter(Boolean).join(' ') || null,
      lastError: null,
      connectedAt: new Date(),
      floodUntil: null,
    },
  })
  return me
}

async function pending(tenantId: string, status: 'WAITING_CODE' | 'WAITING_PASSWORD') {
  const a = await prisma.telegramAccount.findUnique({ where: { tenantId } })
  if (!a || a.status !== status || !a.sessionEnc) throw new Error(status === 'WAITING_CODE' ? 'Primero pide el código.' : 'No hay un inicio de sesión esperando la contraseña.')
  return { a, c: await client(a.apiId, decrypt(a.apiHashEnc), decrypt(a.sessionEnc)) }
}

/** Paso 2: el código que llegó a la cuenta de Telegram. */
export async function submitCode(user: { id: string; tenantId: string }, code: string) {
  const { a, c } = await pending(user.tenantId, 'WAITING_CODE')
  try {
    try {
      await c.invoke(new Api.auth.SignIn({ phoneNumber: `+${a.phone}`, phoneCodeHash: a.phoneCodeHash!, phoneCode: code.replace(/\D/g, '') }))
    } catch (e) {
      const msg = (e as { errorMessage?: string })?.errorMessage ?? ''
      if (msg === 'SESSION_PASSWORD_NEEDED') {
        await prisma.telegramAccount.update({ where: { tenantId: user.tenantId }, data: { status: 'WAITING_PASSWORD', sessionEnc: save(c) } })
        return { needPassword: true as const }
      }
      if (/PHONE_CODE_INVALID/.test(msg)) throw new Error('El código no es correcto. Revísalo y vuelve a escribirlo.')
      if (/PHONE_CODE_EXPIRED/.test(msg)) throw new Error('El código caducó. Pide uno nuevo.')
      if (/PHONE_NUMBER_UNOCCUPIED/.test(msg)) throw new Error('Ese número no tiene cuenta de Telegram. Créala primero en la aplicación.')
      throw new Error(accountError(e).message)
    }
    const me = await finish(user.tenantId, c)
    await audit({ tenantId: user.tenantId, userId: user.id, action: 'telegram.account_connect', entity: 'TelegramAccount', details: { username: me.username ?? null } })
    return { needPassword: false as const }
  } finally {
    await c.disconnect().catch(() => undefined)
  }
}

/** Paso 3 (solo si la cuenta tiene verificación en dos pasos). La contraseña no se guarda. */
export async function submitPassword(user: { id: string; tenantId: string }, password: string) {
  const { c } = await pending(user.tenantId, 'WAITING_PASSWORD')
  try {
    try {
      const pw = await c.invoke(new Api.account.GetPassword())
      await c.invoke(new Api.auth.CheckPassword({ password: await computeCheck(pw, password) }))
    } catch (e) {
      if (/PASSWORD_HASH_INVALID/.test((e as { errorMessage?: string })?.errorMessage ?? '')) throw new Error('La contraseña de verificación en dos pasos no es correcta.')
      throw new Error(accountError(e).message)
    }
    const me = await finish(user.tenantId, c)
    await audit({ tenantId: user.tenantId, userId: user.id, action: 'telegram.account_connect', entity: 'TelegramAccount', details: { username: me.username ?? null } })
  } finally {
    await c.disconnect().catch(() => undefined)
  }
}

/** Cierra la sesión en Telegram (desaparece de «Dispositivos») y la borra de este servidor. */
export async function logoutAccount(user: { id: string; tenantId: string }) {
  const a = await prisma.telegramAccount.findUnique({ where: { tenantId: user.tenantId } })
  if (!a) return
  closeCached(user.tenantId)
  if (a.sessionEnc && a.status === 'CONNECTED') {
    const c = await client(a.apiId, decrypt(a.apiHashEnc), decrypt(a.sessionEnc)).catch(() => null)
    await c?.invoke(new Api.auth.LogOut()).catch(() => undefined)
    await c?.disconnect().catch(() => undefined)
  }
  await prisma.telegramAccount.update({ where: { tenantId: user.tenantId }, data: { sessionEnc: null, phoneCodeHash: null, status: 'DISCONNECTED', lastError: null } })
  await audit({ tenantId: user.tenantId, userId: user.id, action: 'telegram.account_logout', entity: 'TelegramAccount' })
}

// ── Conexión para enviar (una por empresa, se reutiliza) ───────────────────

class GramTransport implements AccountTransport {
  constructor(private c: TelegramClient) {}
  async resolve(phone: string, name: string) {
    const r = await this.c.invoke(
      new Api.contacts.ImportContacts({ contacts: [new Api.InputPhoneContact({ clientId: bigInt(Date.now()), phone: `+${phone}`, firstName: name.slice(0, 60) || 'Cliente', lastName: '' })] })
    )
    const u = r.users.find((x): x is Api.User => x instanceof Api.User)
    if (!u || u.accessHash === undefined) return null
    return { userId: u.id.toString(), accessHash: u.accessHash.toString() }
  }
  async send(peer: Peer, html: string) {
    const m = await this.c.sendMessage(new Api.InputPeerUser({ userId: bigInt(peer.userId), accessHash: bigInt(peer.accessHash) }), { message: html, parseMode: 'html', linkPreview: false })
    return String(m.id)
  }
  async close() {
    await this.c.disconnect().catch(() => undefined)
  }
}

type Cached = { transport: AccountTransport; session: string }
const g = globalThis as unknown as { __wispxTgAccounts?: Map<string, Cached>; __wispxTgFactory?: (tenantId: string) => Promise<AccountTransport | null> }
const cache = (g.__wispxTgAccounts ??= new Map())

function closeCached(tenantId: string) {
  const c = cache.get(tenantId)
  cache.delete(tenantId)
  void c?.transport.close()
}

/** Las pruebas sustituyen la conexión real por un doble. */
export function setAccountFactory(f: ((tenantId: string) => Promise<AccountTransport | null>) | undefined) {
  g.__wispxTgFactory = f
  cache.clear()
}

/** Conexión lista de la cuenta de la empresa, o null si no está conectada. */
export async function accountTransport(tenantId: string): Promise<AccountTransport | null> {
  if (g.__wispxTgFactory) return g.__wispxTgFactory(tenantId)
  const a = await prisma.telegramAccount.findUnique({ where: { tenantId } })
  if (!a || a.status !== 'CONNECTED' || !a.sessionEnc) {
    closeCached(tenantId)
    return null
  }
  const hit = cache.get(tenantId)
  if (hit && hit.session === a.sessionEnc) return hit.transport
  closeCached(tenantId)
  const c = await client(a.apiId, decrypt(a.apiHashEnc), decrypt(a.sessionEnc))
  const transport = new GramTransport(c)
  cache.set(tenantId, { transport, session: a.sessionEnc })
  return transport
}

/** Si la conexión falla, se descarta para abrir otra en el próximo intento. */
export const dropAccountTransport = closeCached
