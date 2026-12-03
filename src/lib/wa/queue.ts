import { randomBytes } from 'crypto'
import { Prisma, type MsgChannel, type WaMessage, type WaMessageKind } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { audit } from '@/lib/audit'
import { todayIn } from '@/lib/dates'
import { pauseInfo } from '@/lib/backup/pause'
import { customerAddress, customerByAddress, isOptedOut } from './contacts'
import { afterSend, inWindow, textHash, WaSendError } from './rules'
import { getSession, getSettings, isLinked, logEvent, pauseSending } from './state'
import { logAttempt } from '@/lib/tg/attempts'
import { telegramReach } from '@/lib/tg/reach'

/**
 * Cola de mensajes: un mensaje en cola es una fila de whatsapp_messages con estado QUEUED.
 * Encolar valida a quién se escribe; `processNext` envía como mucho uno, respetando ritmo y protecciones.
 */

/** Quien envía de verdad (la conexión). Debe resolver cuando WhatsApp acepta el mensaje, o lanzar WaSendError. */
export type Transport = { send(m: { address: string; body: string; waId: string; known: boolean }): Promise<void> }

export type EnqueueInput = {
  tenantId: string
  kind: Extract<WaMessageKind, 'REPLY' | 'MANUAL' | 'BULK' | 'AUTOMATION'>
  customerId?: string | null
  conversationId?: string
  body: string
  dedupeKey?: string
  automationId?: string
  refId?: string
  scheduledAt?: Date
  userId?: string
}

export type EnqueueResult = { ok: true; id: string } | { ok: false; reason: string }

const DAY = 86_400_000
/** Un envío que quedó a medias más de este tiempo se da por incierto (el proceso se detuvo). */
const STALE_MS = 2 * 60_000

export const newWaId = () => '3EB0' + randomBytes(18).toString('hex').toUpperCase()

/** Encola un mensaje para un cliente propio, o una respuesta a quien ya escribió. */
export async function enqueue(input: EnqueueInput, now = new Date()): Promise<EnqueueResult> {
  const { tenantId, kind } = input
  const body = input.body.trim()
  if (!body) return { ok: false, reason: 'El mensaje está vacío' }
  if (body.length > 4000) return { ok: false, reason: 'El mensaje supera los 4000 caracteres' }
  const session = await getSession(tenantId)
  if (session.emergency) return { ok: false, reason: 'La parada de emergencia está activada' }
  const settings = await getSettings(tenantId)

  let address: string
  let customerId: string | null = null
  let name: string | null = null
  // Canal: WhatsApp salvo que la empresa use solo Telegram o que el cliente no tenga teléfono pero sí Telegram.
  let channel: MsgChannel = 'WHATSAPP'
  let telegram = false
  if (input.conversationId) {
    const c = await prisma.waConversation.findFirst({ where: { id: input.conversationId, tenantId } })
    if (!c) return { ok: false, reason: 'La conversación no existe' }
    address = c.address
    customerId = c.customerId ?? (await customerByAddress(tenantId, address))?.id ?? null
    // Fuera de los clientes propios solo se puede contestar a quien escribió.
    if (!customerId && !c.lastInboundAt) return { ok: false, reason: 'Ese número no es de un cliente y no ha escrito' }
  } else {
    const c = input.customerId
      ? await prisma.customer.findFirst({ where: { id: input.customerId, tenantId }, include: { tenant: { select: { country: true } } } })
      : null
    if (!c) return { ok: false, reason: 'El cliente no existe' }
    const a = customerAddress(c, c.tenant.country)
    // Telegram: por el bot si se vinculó, o por la cuenta de la empresa con su número.
    telegram = !!(await telegramReach(tenantId, c.id, a))
    const withTelegram = settings.channelMode === 'WHATSAPP_FIRST' || settings.channelMode === 'BOTH'
    if (settings.channelMode === 'TELEGRAM_ONLY') {
      if (!telegram) return { ok: false, reason: 'Sin Telegram vinculado (la empresa envía solo por Telegram)' }
      channel = 'TELEGRAM'
    } else if (!a || !isLinked(session)) {
      // Sin teléfono, o con WhatsApp sin vincular: si tiene Telegram (y se permite como alternativo), sale por ahí.
      if (withTelegram && telegram) channel = 'TELEGRAM'
      else if (a) channel = 'WHATSAPP' // esperará a que se vincule WhatsApp
      else return { ok: false, reason: withTelegram ? 'Sin teléfono válido ni Telegram vinculado' : 'Sin teléfono válido' }
    }
    // Sin teléfono, la conversación del cliente se identifica por su ficha (solo se usa en Telegram).
    address = a ?? `tg:${c.id}`
    customerId = c.id
    name = `${c.firstName} ${c.lastName}`
  }

  if (await isOptedOut(tenantId, address, customerId)) {
    // Excluido: solo se le puede contestar si escribió en las últimas 24 horas.
    const recent = await prisma.waConversation.count({ where: { tenantId, address, lastInboundAt: { gte: new Date(now.getTime() - DAY) } } })
    if (kind !== 'REPLY' || !recent) return { ok: false, reason: 'El cliente no desea recibir mensajes' }
  }

  const hash = textHash(body)
  try {
    return await prisma.$transaction(async (tx) => {
      // Dos peticiones simultáneas al mismo número (doble clic) se evalúan una después de la otra.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wa:${tenantId}:${address}`}))`
      if (input.dedupeKey && (await tx.waMessage.count({ where: { tenantId, dedupeKey: input.dedupeKey } }))) return { ok: false as const, reason: 'Ya se había enviado o encolado' }
      const windowMs = kind === 'REPLY' ? 30_000 : settings.duplicateHours * 3_600_000
      const recent = await tx.waMessage.findMany({
        where: { tenantId, conversation: { address }, kind: { not: 'INBOUND' }, status: { notIn: ['CANCELLED', 'EXPIRED', 'FAILED'] }, createdAt: { gte: new Date(now.getTime() - windowMs) } },
        select: { body: true },
      })
      if (windowMs > 0 && recent.some((m) => textHash(m.body) === hash)) return { ok: false as const, reason: 'Mensaje duplicado: ya se envió o está en cola' }

      const conversation = await tx.waConversation.upsert({
        where: { tenantId_address: { tenantId, address } },
        update: { ...(customerId ? { customerId } : {}), ...(name ? { name } : {}), ...(kind === 'REPLY' ? { unread: 0 } : {}) },
        create: { tenantId, address, customerId, name, lastAt: now },
      })
      const scheduledAt = input.scheduledAt && input.scheduledAt > now ? input.scheduledAt : now
      const m = await tx.waMessage.create({
        data: {
          tenantId,
          conversationId: conversation.id,
          customerId,
          kind,
          status: 'QUEUED',
          channel,
          body,
          dedupeKey: input.dedupeKey,
          automationId: input.automationId,
          refId: input.refId,
          scheduledAt,
          expiresAt: new Date(scheduledAt.getTime() + settings.expireHours * 3_600_000),
          createdById: input.userId,
          createdAt: now,
        },
      })
      // Modo «ambos canales»: el mismo aviso sale también por Telegram (una copia propia, con su clave de no duplicar).
      if (settings.channelMode === 'BOTH' && channel === 'WHATSAPP' && telegram && kind !== 'REPLY') {
        await tx.waMessage.create({
          data: {
            tenantId,
            conversationId: conversation.id,
            customerId,
            kind,
            status: 'QUEUED',
            channel: 'TELEGRAM',
            body,
            dedupeKey: input.dedupeKey ? `${input.dedupeKey}#tg` : undefined,
            automationId: input.automationId,
            refId: input.refId,
            scheduledAt,
            expiresAt: m.expiresAt,
            createdById: input.userId,
            createdAt: now,
          },
        })
      }
      return { ok: true as const, id: m.id }
    })
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return { ok: false, reason: 'Ya se había enviado o encolado' }
    throw e
  }
}

/** Por qué no está saliendo la cola ahora mismo (null = puede salir). También se muestra en el panel. */
export async function queueBlock(tenantId: string, now = new Date()): Promise<string | null> {
  const [s, cfg, tenant, restored] = await Promise.all([
    getSession(tenantId),
    getSettings(tenantId),
    prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } }),
    pauseInfo(tenantId),
  ])
  if (restored) return 'Tareas automáticas en pausa por una restauración'
  if (s.emergency) return 'Parada de emergencia activada'
  if (s.paused) return s.pausedReason ?? 'Envíos en pausa'
  if (s.status !== 'CONNECTED') return 'WhatsApp no está conectado'
  if (!inWindow(cfg, tenant.timezone, now)) return 'Fuera del horario o de los días permitidos'
  const sent = await sentCounts(tenantId, tenant.timezone, now)
  if (sent.hour >= cfg.maxPerHour) return `Límite por hora alcanzado (${cfg.maxPerHour})`
  if (sent.day >= cfg.maxPerDay) return `Límite por día alcanzado (${cfg.maxPerDay})`
  if (s.nextSendAt && s.nextSendAt > now) return s.sentInBatch === 0 ? 'Pausa entre tandas' : 'Esperando el intervalo entre mensajes'
  return null
}

/** Mensajes salidos por la cola en la última hora y en el día (las respuestas manuales no consumen cupo). */
async function sentCounts(tenantId: string, timeZone: string, now: Date) {
  const where = { tenantId, kind: { in: ['MANUAL', 'BULK', 'AUTOMATION'] as WaMessageKind[] }, status: { notIn: ['QUEUED', 'CANCELLED', 'EXPIRED'] as never[] } }
  const today = todayIn(timeZone, now)
  const [hour, recent] = await Promise.all([
    prisma.waMessage.count({ where: { ...where, claimedAt: { gte: new Date(now.getTime() - 3_600_000), lte: now } } }),
    prisma.waMessage.findMany({ where: { ...where, claimedAt: { gte: new Date(now.getTime() - DAY - 3_600_000), lte: now } }, select: { claimedAt: true } }),
  ])
  return { hour, day: recent.filter((m) => m.claimedAt && todayIn(timeZone, m.claimedAt).getTime() === today.getTime()).length }
}

/** Justo antes de enviar: ¿el aviso sigue siendo cierto? (no recordar una factura ya pagada, etc.). También lo usa Telegram. */
export async function stillValid(m: WaMessage): Promise<string | null> {
  if (m.kind === 'REPLY') return null
  if (m.kind !== 'AUTOMATION') return null
  const a = m.automationId ? await prisma.waAutomation.findUnique({ where: { id: m.automationId } }) : null
  if (!a) return 'La automatización ya no existe'
  if (!a.enabled) return 'La automatización está desactivada'
  if (['PAYMENT_REMINDER', 'INVOICE_PENDING', 'DUE_NOTICE'].includes(a.kind)) {
    const i = m.refId ? await prisma.invoice.findUnique({ where: { id: m.refId }, select: { status: true } }) : null
    if (!i || !['PENDING', 'OVERDUE'].includes(i.status)) return 'La factura ya no está pendiente'
  }
  if (a.kind === 'PAYMENT_CONFIRMATION') {
    const p = m.refId ? await prisma.payment.findUnique({ where: { id: m.refId }, select: { status: true } }) : null
    if (p?.status !== 'APPROVED') return 'El pago ya no está aprobado'
  }
  const c = m.customerId ? await prisma.customer.findUnique({ where: { id: m.customerId }, select: { status: true } }) : null
  if (!c) return 'El cliente ya no existe'
  if (c.status === 'CANCELLED') return 'El cliente está cancelado'
  if (a.kind === 'SUSPENSION' && c.status !== 'SUSPENDED') return 'El cliente ya no está suspendido'
  if (a.kind === 'REACTIVATION' && c.status !== 'ACTIVE') return 'El cliente ya no está activo'
  return null
}

/** Caducados y envíos que quedaron a medias por un reinicio. */
export async function cleanQueue(tenantId: string, now = new Date()) {
  await prisma.waMessage.updateMany({
    where: { tenantId, status: 'QUEUED', expiresAt: { lt: now } },
    data: { status: 'EXPIRED', error: 'Caducó en la cola sin poder enviarse', failedAt: now },
  })
  const stale = await prisma.waMessage.updateMany({
    where: { tenantId, status: 'SENDING', claimedAt: { lt: new Date(now.getTime() - STALE_MS) } },
    data: { status: 'FAILED', error: 'Envío interrumpido: no se sabe si salió. No se reintenta solo para no duplicarlo', failedAt: now },
  })
  if (stale.count) await logEvent(tenantId, 'warn', 'envio', `${stale.count} envíos quedaron interrumpidos y no se repiten solos`)
}

export type Step = { sent?: string; failed?: string; skipped?: string; retry?: string; idle?: string }

/** Envía como mucho un mensaje. Devuelve qué hizo (para las pruebas y el registro). */
export async function processNext(tenantId: string, transport: Transport, opts: { now?: () => Date; rand?: () => number } = {}): Promise<Step> {
  const clock = opts.now ?? (() => new Date())
  const rand = opts.rand ?? Math.random
  const now = clock()
  const block = await queueBlock(tenantId, now)
  const session = await getSession(tenantId)
  const cfg = await getSettings(tenantId)
  if (session.emergency || session.paused || session.status !== 'CONNECTED' || (await pauseInfo(tenantId))) return { idle: block ?? 'bloqueado' }

  // Solo los de WhatsApp: los que van (o pasaron) a Telegram los envía su propio motor.
  const ready = { tenantId, channel: 'WHATSAPP' as const, status: 'QUEUED' as const, scheduledAt: { lte: now }, OR: [{ expiresAt: null }, { expiresAt: { gte: now } }] }
  // Las respuestas a clientes que escribieron no esperan el horario ni las tandas, solo un intervalo corto.
  const replyOk = !session.lastSentAt || now.getTime() - session.lastSentAt.getTime() >= cfg.replyDelaySec * 1000
  let m = replyOk ? await prisma.waMessage.findFirst({ where: { ...ready, kind: 'REPLY' }, orderBy: { createdAt: 'asc' } }) : null
  if (!m && block) return { idle: block }
  m ??= await prisma.waMessage.findFirst({ where: { ...ready, kind: { not: 'REPLY' } }, orderBy: [{ scheduledAt: 'asc' }, { createdAt: 'asc' }] })
  if (!m) return { idle: 'Cola vacía' }
  const isReply = m.kind === 'REPLY'

  const waId = m.waId ?? newWaId()
  const attempts = m.attempts + 1
  const claim = await prisma.waMessage.updateMany({ where: { id: m.id, status: 'QUEUED' }, data: { status: 'SENDING', claimedAt: now, attempts, waId } })
  if (claim.count === 0) return { idle: 'Otro proceso lo tomó' }
  const conv = await prisma.waConversation.findUniqueOrThrow({ where: { id: m.conversationId } })

  const discard = async (reason: string): Promise<Step> => {
    await prisma.waMessage.updateMany({ where: { id: m!.id, status: 'SENDING' }, data: { status: 'CANCELLED', error: reason, failedAt: clock() } })
    await logAttempt(tenantId, m!.id, 'WHATSAPP', 'SKIPPED', reason)
    return { skipped: reason }
  }
  const invalid = await stillValid(m)
  if (invalid) return discard(invalid)
  if (!isReply && (await isOptedOut(tenantId, conv.address, m.customerId))) return discard('El cliente no desea recibir mensajes')

  // Última comprobación: pudieron pausar o parar entre elegir el mensaje y enviarlo.
  const fresh = await prisma.waSession.findUniqueOrThrow({ where: { tenantId } })
  if (fresh.emergency) return discard('Parada de emergencia')
  if (fresh.paused || fresh.status !== 'CONNECTED') {
    await prisma.waMessage.updateMany({ where: { id: m.id, status: 'SENDING' }, data: { status: 'QUEUED', attempts: m.attempts, claimedAt: null } })
    return { idle: 'Pausado' }
  }

  // Cada intento consume su intervalo, también si falla: un error no acelera la cola.
  const at = clock()
  const pace = afterSend(cfg, fresh.sentInBatch, at, rand())
  await prisma.waSession.update({ where: { tenantId }, data: { lastSentAt: at, ...(isReply ? {} : { nextSendAt: pace.nextSendAt, sentInBatch: pace.sentInBatch }) } })
  if (pace.pause && !isReply) await logEvent(tenantId, 'info', 'tanda', `Pausa de ${cfg.batchPauseMin} min después de ${cfg.batchSize} mensajes`)

  try {
    const known = !!conv.lastInboundAt || (await prisma.waMessage.count({ where: { conversationId: conv.id, status: { in: ['DELIVERED', 'READ'] } } })) > 0
    await transport.send({ address: conv.address, body: m.body, waId, known })
    const done = clock()
    // Solo si sigue «enviando»: la confirmación de entrega pudo llegar antes y no debe retroceder.
    await prisma.waMessage.updateMany({ where: { id: m.id, status: 'SENDING' }, data: { status: 'SENT', sentAt: done, error: null } })
    await prisma.waMessage.updateMany({ where: { id: m.id, sentAt: null }, data: { sentAt: done, error: null } })
    await prisma.waConversation.update({ where: { id: conv.id }, data: { lastText: m.body.slice(0, 200), lastAt: done } })
    await prisma.waSession.update({ where: { tenantId }, data: { consecutiveErrors: 0 } })
    // Aceptado por WhatsApp; la entrega se confirma aparte (DELIVERED/READ) cuando llega el acuse.
    await logAttempt(tenantId, m.id, 'WHATSAPP', 'ACCEPTED')
    return { sent: m.id }
  } catch (e) {
    const err = e instanceof WaSendError ? e : new WaSendError('transient', e instanceof Error ? e.message : 'Error desconocido')
    const retry = err.kind === 'transient' && cfg.autoRetry && attempts < cfg.maxAttempts
    await prisma.waMessage.updateMany({
      where: { id: m.id, status: 'SENDING' },
      data: retry
        ? { status: 'QUEUED', error: err.message.slice(0, 300), scheduledAt: new Date(clock().getTime() + cfg.retryDelayMin * attempts * 60_000) }
        : { status: 'FAILED', error: err.message.slice(0, 300), failedAt: clock() },
    })
    await logAttempt(tenantId, m.id, 'WHATSAPP', retry ? 'RETRY' : 'FAILED', err.message)
    await registerFailure(tenantId, err)
    return retry ? { retry: err.message } : { failed: err.message }
  }
}

/** Anota un fallo y pausa los envíos si WhatsApp restringe la cuenta o los errores se repiten. */
export async function registerFailure(tenantId: string, err: WaSendError) {
  await logEvent(tenantId, 'error', 'envio', err.message)
  const s = await prisma.waSession.update({ where: { tenantId }, data: { consecutiveErrors: { increment: 1 } } })
  const cfg = await getSettings(tenantId)
  const reason =
    err.kind === 'restricted'
      ? `Pausa automática: ${err.message}`
      : s.consecutiveErrors >= cfg.autoPauseErrors
        ? `Pausa automática: ${s.consecutiveErrors} errores seguidos. Último: ${err.message}`
        : null
  if (reason && (await pauseSending(tenantId, reason))) await audit({ tenantId, action: 'whatsapp.auto_pause', entity: 'WaSession', details: { reason } })
}
