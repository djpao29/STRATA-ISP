import type { WaMessage } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { audit } from '@/lib/audit'
import { decrypt, encrypt } from '@/lib/crypto'
import { customerAddress, isOptedOut } from '@/lib/wa/contacts'
import { inWindow } from '@/lib/wa/rules'
import { getSession, getSettings, logEvent } from '@/lib/wa/state'
import { stillValid } from '@/lib/wa/queue'
import { sendMessage, TgError } from './api'
import { botToken, customerChat, unlinkCustomer } from './bot'
import { accountError, accountTransport, dropAccountTransport } from './account'
import { telegramReach } from './reach'
import { TELEGRAM_MAX, toTelegramHtml } from './format'
import { logAttempt } from './attempts'

/** Un envío interrumpido no se sabe si salió: nunca se pasa a Telegram, para no duplicarlo. */
const UNKNOWN = 'Envío interrumpido'

/** ¿Hay algún medio de Telegram activo (bot o cuenta)? */
async function telegramReady(tenantId: string) {
  const [bot, account] = await Promise.all([
    prisma.telegramBot.findUnique({ where: { tenantId }, select: { status: true } }),
    prisma.telegramAccount.findUnique({ where: { tenantId }, select: { status: true } }),
  ])
  return bot?.status === 'CONNECTED' || account?.status === 'CONNECTED'
}

/** Teléfono del cliente apto para WhatsApp/Telegram (con código de país), o null. */
async function phoneOf(tenantId: string, customerId: string) {
  const c = await prisma.customer.findFirst({ where: { id: customerId, tenantId }, select: { phone: true, phone2: true, firstName: true, lastName: true, tenant: { select: { country: true } } } })
  return c ? { phone: customerAddress(c, c.tenant.country), name: `${c.firstName} ${c.lastName}`.trim() } : null
}

/**
 * Pasa a Telegram los mensajes que WhatsApp no pudo entregar, según los ajustes de la empresa:
 * - fallidos en WhatsApp (no los de estado desconocido);
 * - los que llevan `fallbackStuckMin` minutos sin salir porque WhatsApp está desconectado o en pausa;
 * - opcional: los que WhatsApp aceptó pero no confirmó como entregados en `fallbackUndeliveredMin` minutos.
 * Solo si el cliente es alcanzable por Telegram (bot o cuenta). Cada mensaje pasa una sola vez (`fallback`).
 */
export async function runFallbacks(tenantId: string, now = new Date()) {
  const cfg = await getSettings(tenantId)
  if (cfg.channelMode !== 'WHATSAPP_FIRST' || !cfg.fallbackEnabled) return 0
  if (!(await telegramReady(tenantId))) return 0
  const session = await getSession(tenantId)
  if (session.emergency) return 0

  const base = { tenantId, channel: 'WHATSAPP' as const, fallback: false, customerId: { not: null } }
  const failed = await prisma.waMessage.findMany({
    where: { ...base, status: 'FAILED', failedAt: { gte: new Date(now.getTime() - 86_400_000) }, NOT: { error: { startsWith: UNKNOWN } } },
    select: { id: true, error: true, customerId: true },
    take: 200,
  })
  const waDown = session.status !== 'CONNECTED' || session.paused
  const stuck =
    waDown && cfg.fallbackStuckMin > 0
      ? await prisma.waMessage.findMany({
          where: { ...base, status: 'QUEUED', scheduledAt: { lte: new Date(now.getTime() - cfg.fallbackStuckMin * 60_000) }, OR: [{ expiresAt: null }, { expiresAt: { gte: now } }] },
          select: { id: true, customerId: true },
          take: 200,
        })
      : []
  const undelivered =
    cfg.fallbackUndeliveredMin > 0
      ? await prisma.waMessage.findMany({
          where: { ...base, status: 'SENT', deliveredAt: null, sentAt: { lte: new Date(now.getTime() - cfg.fallbackUndeliveredMin * 60_000), gte: new Date(now.getTime() - 86_400_000) } },
          select: { id: true, customerId: true },
          take: 200,
        })
      : []

  const reach = new Map<string, boolean>()
  const reachable = async (customerId: string) => {
    if (!reach.has(customerId)) {
      const p = await phoneOf(tenantId, customerId)
      reach.set(customerId, !!(await telegramReach(tenantId, customerId, p?.phone ?? null)))
    }
    return reach.get(customerId)!
  }

  let moved = 0
  const move = async (m: { id: string; customerId: string | null }, from: 'FAILED' | 'QUEUED' | 'SENT', why: string) => {
    if (!m.customerId || !(await reachable(m.customerId))) return
    // Condicionado al estado leído: si entretanto WhatsApp lo envió o lo confirmó, no se toca.
    const r = await prisma.waMessage.updateMany({
      where: { id: m.id, status: from, channel: 'WHATSAPP', fallback: false, ...(from === 'SENT' ? { deliveredAt: null } : {}) },
      data: { channel: 'TELEGRAM', fallback: true, status: 'QUEUED', scheduledAt: now, error: null, failedAt: null, claimedAt: null },
    })
    if (r.count) {
      moved++
      await logAttempt(tenantId, m.id, 'WHATSAPP', 'FALLBACK', why)
    }
  }
  for (const m of failed) await move(m, 'FAILED', `WhatsApp falló: ${m.error ?? 'sin detalle'}`)
  for (const m of stuck) await move(m, 'QUEUED', `WhatsApp no pudo enviarlo en ${cfg.fallbackStuckMin} min (${session.paused ? 'en pausa' : 'desconectado'})`)
  for (const m of undelivered) await move(m, 'SENT', `WhatsApp no confirmó la entrega en ${cfg.fallbackUndeliveredMin} min`)
  if (moved) await logEvent(tenantId, 'info', 'telegram', `${moved} mensaje(s) pasaron a Telegram porque WhatsApp no pudo entregarlos`)
  return moved
}

export type TgStep = { sent?: string; failed?: string; retry?: string; skipped?: string; idle?: string }

/** ¿Puede la cuenta personal enviar ahora? (ritmo, límites y esperas pedidas por Telegram). */
async function accountBlock(tenantId: string, now: Date) {
  const [a, cfg] = await Promise.all([prisma.telegramAccount.findUnique({ where: { tenantId } }), getSettings(tenantId)])
  if (!a || a.status !== 'CONNECTED') return 'La cuenta de Telegram no está conectada'
  if (a.floodUntil && a.floodUntil > now) return `Telegram pidió esperar hasta ${a.floodUntil.toISOString().slice(11, 16)} UTC`
  if (a.nextSendAt && a.nextSendAt > now) return 'Esperando el intervalo entre mensajes de la cuenta'
  const sent = (from: number) => prisma.waMessage.count({ where: { tenantId, tgVia: 'cuenta', sentAt: { gte: new Date(now.getTime() - from) } } })
  if ((await sent(3_600_000)) >= cfg.tgAccountMaxPerHour) return `Límite por hora de la cuenta (${cfg.tgAccountMaxPerHour})`
  if ((await sent(86_400_000)) >= cfg.tgAccountMaxPerDay) return `Límite por día de la cuenta (${cfg.tgAccountMaxPerDay})`
  return null
}

/** Envía por Telegram como mucho un mensaje de la cola: por el bot si el cliente se vinculó, o por la cuenta con su número. */
export async function processTelegram(tenantId: string, now = new Date()): Promise<TgStep> {
  if (!(await telegramReady(tenantId))) return { idle: 'Telegram no está conectado' }
  const session = await getSession(tenantId)
  if (session.emergency) return { idle: 'Parada de emergencia activada' }
  const cfg = await getSettings(tenantId)
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } })
  const ready = { tenantId, channel: 'TELEGRAM' as const, status: 'QUEUED' as const, scheduledAt: { lte: now }, OR: [{ expiresAt: null }, { expiresAt: { gte: now } }] }
  // Fuera del horario permitido solo salen las respuestas a quien escribió.
  const list = await prisma.waMessage.findMany({
    where: inWindow(cfg, tenant.timezone, now) ? ready : { ...ready, kind: 'REPLY' },
    orderBy: [{ scheduledAt: 'asc' }, { createdAt: 'asc' }],
    take: 25,
  })
  if (!list.length) return { idle: 'Cola vacía' }
  const bot = await botToken(tenantId)
  const botOk = bot?.bot.status === 'CONNECTED'
  let blockedReason: string | null = null
  for (const m of list) {
    const chat = botOk && m.customerId ? await customerChat(tenantId, m.customerId) : null
    if (!chat && m.customerId) {
      // Sin bot para este cliente: va por la cuenta, si puede enviar ahora. Si no, se prueba el siguiente.
      const block = await accountBlock(tenantId, now)
      if (block) {
        blockedReason ??= block
        // Con cuenta configurada (aunque esté esperando reconexión) el mensaje espera; sin cuenta, no hay cómo enviarlo.
        if (await prisma.telegramAccount.count({ where: { tenantId } })) continue
      }
    }
    return sendOne(tenantId, m, chat, bot?.token ?? null, cfg, now)
  }
  return { idle: blockedReason ?? 'Nada que enviar ahora' }
}

type Cfg = Awaited<ReturnType<typeof getSettings>>

async function sendOne(tenantId: string, m: WaMessage, chat: string | null, token: string | null, cfg: Cfg, now: Date): Promise<TgStep> {
  const attempts = m.tgAttempts + 1
  const claim = await prisma.waMessage.updateMany({ where: { id: m.id, status: 'QUEUED', channel: 'TELEGRAM' }, data: { status: 'SENDING', claimedAt: now, tgAttempts: attempts } })
  if (!claim.count) return { idle: 'Otro proceso lo tomó' }
  const finish = async (data: Record<string, unknown>) => prisma.waMessage.updateMany({ where: { id: m.id, status: 'SENDING' }, data })
  const fail = async (reason: string): Promise<TgStep> => {
    await finish({ status: 'FAILED', error: reason, failedAt: new Date() })
    await logAttempt(tenantId, m.id, 'TELEGRAM', 'FAILED', reason)
    return { failed: reason }
  }
  const skip = async (reason: string): Promise<TgStep> => {
    await finish({ status: 'CANCELLED', error: reason, failedAt: new Date() })
    await logAttempt(tenantId, m.id, 'TELEGRAM', 'SKIPPED', reason)
    return { skipped: reason }
  }
  const invalid = await stillValid(m)
  if (invalid) return skip(invalid)
  if (m.customerId && m.kind !== 'REPLY' && (await isOptedOut(tenantId, '', m.customerId))) return skip('El cliente no desea recibir mensajes')
  const html = toTelegramHtml(m.body).slice(0, TELEGRAM_MAX)
  const via = chat && token ? 'bot' : 'cuenta'

  try {
    let id: string
    if (via === 'bot') {
      const sent = await sendMessage(token!, chat!, html)
      id = `${sent.chat.id}:${sent.message_id}`
    } else {
      if (!m.customerId) return fail('El mensaje no es para un cliente')
      const p = await phoneOf(tenantId, m.customerId)
      if (!p?.phone) return fail('El cliente no tiene teléfono ni Telegram vinculado')
      const transport = await accountTransport(tenantId)
      if (!transport) return fail('El cliente no tiene Telegram vinculado y la cuenta de Telegram no está conectada')
      const peer = await resolvePeer(tenantId, m.customerId, p.phone, p.name, transport)
      if (!peer) return fail('Ese número no tiene Telegram o no permite que lo encuentren por su teléfono')
      id = `${peer.userId}:${await transport.send(peer, html)}`
      const jitter = Math.round(cfg.tgAccountMinDelaySec * (0.5 + Math.random()))
      await prisma.telegramAccount.update({ where: { tenantId }, data: { lastSentAt: new Date(), nextSendAt: new Date(Date.now() + (cfg.tgAccountMinDelaySec + jitter) * 1000), lastError: null } })
    }
    // Telegram confirma que lo recibió su servidor (no avisa de la entrega a los bots).
    await finish({ status: 'SENT', sentAt: new Date(), error: null, tgMessageId: id, tgVia: via })
    await logAttempt(tenantId, m.id, 'TELEGRAM', 'ACCEPTED', via === 'cuenta' ? 'Por la cuenta (número de teléfono)' : null)
    return { sent: m.id }
  } catch (e) {
    const err = e instanceof TgError ? e : via === 'cuenta' ? accountError(e) : new TgError(e instanceof Error ? e.message : 'Error desconocido', 'transient')
    const requeue = async (data: Record<string, unknown>, note: string) => {
      await finish({ status: 'QUEUED', tgAttempts: m.tgAttempts, claimedAt: null, error: err.message, ...data })
      await logAttempt(tenantId, m.id, 'TELEGRAM', 'RETRY', note)
      await logEvent(tenantId, 'error', 'telegram', note)
      return { retry: note }
    }
    if (err.kind === 'auth') {
      // La credencial dejó de servir: el mensaje vuelve a la cola sin gastar intento y se avisa en el panel.
      if (via === 'bot') await prisma.telegramBot.update({ where: { tenantId }, data: { status: 'ERROR', lastError: err.message } })
      else {
        dropAccountTransport(tenantId)
        await prisma.telegramAccount.update({ where: { tenantId }, data: { status: 'ERROR', lastError: err.message } })
      }
      return requeue({}, err.message)
    }
    if (via === 'cuenta' && (err.kind === 'conflict' || (err.kind === 'transient' && err.retryAfterSec))) {
      // Telegram frenó la cuenta: se pausa la cuenta entera (no solo este mensaje) el tiempo que pidió.
      const secs = err.kind === 'conflict' ? 24 * 3600 : err.retryAfterSec!
      await prisma.telegramAccount.update({ where: { tenantId }, data: { floodUntil: new Date(Date.now() + secs * 1000), lastError: err.message } })
      return requeue({ scheduledAt: new Date(Date.now() + secs * 1000) }, err.message)
    }
    if (via === 'cuenta' && err.kind === 'transient') dropAccountTransport(tenantId)
    if (err.kind === 'blocked' && m.customerId) {
      if (via === 'bot') {
        await unlinkCustomer(tenantId, m.customerId, 'El cliente bloqueó el bot o ya no existe en Telegram')
        await audit({ tenantId, action: 'telegram.unlink', entity: 'Customer', entityId: m.customerId, details: { by: 'telegram', reason: err.message } })
      } else {
        await prisma.telegramPeer.updateMany({ where: { customerId: m.customerId }, data: { found: false, checkedAt: new Date() } })
      }
    }
    const retry = err.kind === 'transient' && cfg.autoRetry && attempts < cfg.tgMaxAttempts
    const wait = Math.max(err.retryAfterSec ?? 0, cfg.tgRetryDelayMin * attempts * 60)
    await finish(retry ? { status: 'QUEUED', error: err.message.slice(0, 300), scheduledAt: new Date(Date.now() + wait * 1000) } : { status: 'FAILED', error: err.message.slice(0, 300), failedAt: new Date() })
    await logAttempt(tenantId, m.id, 'TELEGRAM', retry ? 'RETRY' : 'FAILED', err.message)
    await logEvent(tenantId, retry ? 'warn' : 'error', 'telegram', err.message)
    return retry ? { retry: err.message } : { failed: err.message }
  }
}

/** Usuario de Telegram del cliente: guardado de antes, o buscado por su teléfono (y se guarda el resultado). */
async function resolvePeer(tenantId: string, customerId: string, phone: string, name: string, transport: NonNullable<Awaited<ReturnType<typeof accountTransport>>>) {
  const known = await prisma.telegramPeer.findUnique({ where: { customerId } })
  if (known && known.phone === phone && known.found && known.userIdEnc && known.accessHashEnc) return { userId: decrypt(known.userIdEnc), accessHash: decrypt(known.accessHashEnc) }
  const peer = await transport.resolve(phone, name)
  const data = { tenantId, phone, found: !!peer, userIdEnc: peer ? encrypt(peer.userId) : null, accessHashEnc: peer ? encrypt(peer.accessHash) : null, checkedAt: new Date() }
  await prisma.telegramPeer.upsert({ where: { customerId }, update: data, create: { customerId, ...data } })
  return peer
}
