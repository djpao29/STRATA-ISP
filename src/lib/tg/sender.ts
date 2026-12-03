import { prisma } from '@/lib/prisma'
import { audit } from '@/lib/audit'
import { isOptedOut } from '@/lib/wa/contacts'
import { inWindow } from '@/lib/wa/rules'
import { getSession, getSettings, logEvent } from '@/lib/wa/state'
import { stillValid } from '@/lib/wa/queue'
import { sendMessage, TgError } from './api'
import { botToken, customerChat, unlinkCustomer } from './bot'
import { TELEGRAM_MAX, toTelegramHtml } from './format'
import { logAttempt } from './attempts'

/** Un envío interrumpido no se sabe si salió: nunca se pasa a Telegram, para no duplicarlo. */
const UNKNOWN = 'Envío interrumpido'

/**
 * Pasa a Telegram los mensajes que WhatsApp no pudo entregar, según los ajustes de la empresa:
 * - fallidos en WhatsApp (no los de estado desconocido);
 * - los que llevan `fallbackStuckMin` minutos sin salir porque WhatsApp está desconectado o en pausa;
 * - opcional: los que WhatsApp aceptó pero no confirmó como entregados en `fallbackUndeliveredMin` minutos.
 * Solo a clientes con Telegram vinculado. Cada mensaje pasa una sola vez (`fallback`).
 */
export async function runFallbacks(tenantId: string, now = new Date()) {
  const cfg = await getSettings(tenantId)
  if (cfg.channelMode !== 'WHATSAPP_FIRST' || !cfg.fallbackEnabled) return 0
  const bot = await prisma.telegramBot.findUnique({ where: { tenantId }, select: { status: true } })
  if (bot?.status !== 'CONNECTED') return 0
  const session = await getSession(tenantId)
  if (session.emergency) return 0

  const linked = { customer: { telegramLink: { active: true } } }
  const base = { tenantId, channel: 'WHATSAPP' as const, fallback: false, customerId: { not: null }, ...linked }
  const failed = await prisma.waMessage.findMany({
    where: { ...base, status: 'FAILED', failedAt: { gte: new Date(now.getTime() - 86_400_000) }, NOT: { error: { startsWith: UNKNOWN } } },
    select: { id: true, error: true },
    take: 200,
  })
  const waDown = session.status !== 'CONNECTED' || session.paused
  const stuck =
    waDown && cfg.fallbackStuckMin > 0
      ? await prisma.waMessage.findMany({
          where: { ...base, status: 'QUEUED', scheduledAt: { lte: new Date(now.getTime() - cfg.fallbackStuckMin * 60_000) }, OR: [{ expiresAt: null }, { expiresAt: { gte: now } }] },
          select: { id: true },
          take: 200,
        })
      : []
  const undelivered =
    cfg.fallbackUndeliveredMin > 0
      ? await prisma.waMessage.findMany({
          where: { ...base, status: 'SENT', deliveredAt: null, sentAt: { lte: new Date(now.getTime() - cfg.fallbackUndeliveredMin * 60_000), gte: new Date(now.getTime() - 86_400_000) } },
          select: { id: true },
          take: 200,
        })
      : []

  let moved = 0
  const move = async (id: string, from: 'FAILED' | 'QUEUED' | 'SENT', why: string) => {
    // Condicionado al estado leído: si entretanto WhatsApp lo envió o lo confirmó, no se toca.
    const r = await prisma.waMessage.updateMany({
      where: { id, status: from, channel: 'WHATSAPP', fallback: false, ...(from === 'SENT' ? { deliveredAt: null } : {}) },
      data: { channel: 'TELEGRAM', fallback: true, status: 'QUEUED', scheduledAt: now, error: null, failedAt: null, claimedAt: null },
    })
    if (r.count) {
      moved++
      await logAttempt(tenantId, id, 'WHATSAPP', 'FALLBACK', why)
    }
  }
  for (const m of failed) await move(m.id, 'FAILED', `WhatsApp falló: ${m.error ?? 'sin detalle'}`)
  for (const m of stuck) await move(m.id, 'QUEUED', `WhatsApp no pudo enviarlo en ${cfg.fallbackStuckMin} min (${session.paused ? 'en pausa' : 'desconectado'})`)
  for (const m of undelivered) await move(m.id, 'SENT', `WhatsApp no confirmó la entrega en ${cfg.fallbackUndeliveredMin} min`)
  if (moved) await logEvent(tenantId, 'info', 'telegram', `${moved} mensaje(s) pasaron a Telegram porque WhatsApp no pudo entregarlos`)
  return moved
}

export type TgStep = { sent?: string; failed?: string; retry?: string; skipped?: string; idle?: string }

/** Envía por Telegram como mucho un mensaje de la cola. */
export async function processTelegram(tenantId: string, now = new Date()): Promise<TgStep> {
  const b = await botToken(tenantId)
  if (!b || b.bot.status !== 'CONNECTED') return { idle: 'Telegram no está conectado' }
  const session = await getSession(tenantId)
  if (session.emergency) return { idle: 'Parada de emergencia activada' }
  const cfg = await getSettings(tenantId)
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } })
  const ready = { tenantId, channel: 'TELEGRAM' as const, status: 'QUEUED' as const, scheduledAt: { lte: now }, OR: [{ expiresAt: null }, { expiresAt: { gte: now } }] }
  // Fuera del horario permitido solo salen las respuestas a quien escribió.
  const m = await prisma.waMessage.findFirst({
    where: inWindow(cfg, tenant.timezone, now) ? ready : { ...ready, kind: 'REPLY' },
    orderBy: [{ scheduledAt: 'asc' }, { createdAt: 'asc' }],
  })
  if (!m) return { idle: 'Cola vacía' }
  const attempts = m.tgAttempts + 1
  const claim = await prisma.waMessage.updateMany({ where: { id: m.id, status: 'QUEUED', channel: 'TELEGRAM' }, data: { status: 'SENDING', claimedAt: now, tgAttempts: attempts } })
  if (!claim.count) return { idle: 'Otro proceso lo tomó' }

  const finish = async (data: Record<string, unknown>) => prisma.waMessage.updateMany({ where: { id: m.id, status: 'SENDING' }, data })
  const skip = async (reason: string): Promise<TgStep> => {
    await finish({ status: 'CANCELLED', error: reason, failedAt: new Date() })
    await logAttempt(tenantId, m.id, 'TELEGRAM', 'SKIPPED', reason)
    return { skipped: reason }
  }
  const invalid = await stillValid(m)
  if (invalid) return skip(invalid)
  if (m.customerId && m.kind !== 'REPLY' && (await isOptedOut(tenantId, '', m.customerId))) return skip('El cliente no desea recibir mensajes')
  const chat = m.customerId ? await customerChat(tenantId, m.customerId) : null
  if (!chat) {
    await finish({ status: 'FAILED', error: 'El cliente no tiene Telegram vinculado', failedAt: new Date() })
    await logAttempt(tenantId, m.id, 'TELEGRAM', 'FAILED', 'El cliente no tiene Telegram vinculado')
    return { failed: 'sin Telegram' }
  }

  try {
    const sent = await sendMessage(b.token, chat, toTelegramHtml(m.body).slice(0, TELEGRAM_MAX))
    // Telegram confirma que lo recibió su servidor; no avisa a los bots de la entrega ni de la lectura.
    await finish({ status: 'SENT', sentAt: new Date(), error: null, tgMessageId: `${sent.chat.id}:${sent.message_id}` })
    await logAttempt(tenantId, m.id, 'TELEGRAM', 'ACCEPTED')
    return { sent: m.id }
  } catch (e) {
    const err = e instanceof TgError ? e : new TgError(e instanceof Error ? e.message : 'Error desconocido', 'transient')
    if (err.kind === 'auth') {
      // El token dejó de servir: el mensaje vuelve a la cola sin gastar intento y se avisa en el panel.
      await finish({ status: 'QUEUED', tgAttempts: m.tgAttempts, claimedAt: null, error: err.message })
      await prisma.telegramBot.update({ where: { tenantId }, data: { status: 'ERROR', lastError: err.message } })
      await logAttempt(tenantId, m.id, 'TELEGRAM', 'RETRY', err.message)
      await logEvent(tenantId, 'error', 'telegram', err.message)
      return { retry: err.message }
    }
    if (err.kind === 'blocked' && m.customerId) {
      await unlinkCustomer(tenantId, m.customerId, 'El cliente bloqueó el bot o ya no existe en Telegram')
      await audit({ tenantId, action: 'telegram.unlink', entity: 'Customer', entityId: m.customerId, details: { by: 'telegram', reason: err.message } })
    }
    const retry = err.kind === 'transient' && cfg.autoRetry && attempts < cfg.tgMaxAttempts
    const wait = Math.max(err.retryAfterSec ?? 0, cfg.tgRetryDelayMin * attempts * 60)
    await finish(retry ? { status: 'QUEUED', error: err.message.slice(0, 300), scheduledAt: new Date(Date.now() + wait * 1000) } : { status: 'FAILED', error: err.message.slice(0, 300), failedAt: new Date() })
    await logAttempt(tenantId, m.id, 'TELEGRAM', retry ? 'RETRY' : 'FAILED', err.message)
    await logEvent(tenantId, retry ? 'warn' : 'error', 'telegram', err.message)
    return retry ? { retry: err.message } : { failed: err.message }
  }
}
