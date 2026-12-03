'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { requireActionUser, type CurrentUser } from '@/lib/session'
import { audit } from '@/lib/audit'
import { localInputToInstant } from '@/lib/dates'
import { formToObject, requiredNumber, toActionError, type ActionState } from '@/lib/actions'
import { resolveAudience, type Audience } from '@/lib/notifications'
import { whatsAppEnabled } from '@/lib/wa/engine'
import { candidates, enqueueAudience, KINDS, maintenanceVars, ONLY_AUTO, VARIABLES } from '@/lib/wa/automations'
import { customerAddress, customerByAddress, optOut } from '@/lib/wa/contacts'
import { enqueue, queueBlock } from '@/lib/wa/queue'
import { render, validAddress } from '@/lib/wa/rules'
import { emergencyStop, getSession, isLinked, logEvent, pauseSending, resumeSending } from '@/lib/wa/state'
import { normalizePhone } from '@/lib/whatsapp'

const PATH = '/dashboard/whatsapp'

/** Toda acción: sesión, permiso del módulo, empresa del usuario y auditoría. */
async function run(
  formData: FormData,
  action: string,
  fn: (user: CurrentUser, data: Record<string, string>) => Promise<{ message: string; details?: Record<string, string | number | boolean>; entityId?: string }>
): Promise<ActionState> {
  try {
    const user = await requireActionUser('whatsapp')
    const r = await fn(user, formToObject(formData))
    await audit({ tenantId: user.tenantId, userId: user.id, action: `whatsapp.${action}`, entity: 'WhatsApp', entityId: r.entityId, details: r.details })
    revalidatePath(PATH)
    return { ok: true, message: r.message }
  } catch (error) {
    return toActionError(error)
  }
}

const id = (d: Record<string, string>) => z.string({ required_error: 'Falta el registro' }).min(1).parse(d.id)

// ── Conexión ──────────────────────────────────────────────────────────────

export async function connect(_: ActionState, f: FormData) {
  return run(f, 'connect', async (user, d) => {
    if (!whatsAppEnabled()) throw new Error('El motor de WhatsApp está desactivado en este servidor (WHATSAPP_ENABLED o JOBS_ENABLED).')
    const s = await getSession(user.tenantId)
    if (s.command) throw new Error('Se está cerrando la sesión anterior. Espera unos segundos.')
    if (!s.riskAcceptedAt && d.accept !== 'on') throw new Error('Lee y acepta la advertencia antes de vincular el número.')
    await prisma.waSession.update({
      where: { tenantId: user.tenantId },
      data: {
        wanted: true,
        lastError: null,
        ...(s.status === 'CONNECTED' ? {} : { status: 'RECONNECTING' }),
        ...(s.riskAcceptedAt ? {} : { riskAcceptedAt: new Date(), riskAcceptedBy: user.name }),
      },
    })
    return { message: isLinked(s) ? 'Conectando…' : 'Generando el código QR…', details: { riskAccepted: !s.riskAcceptedAt } }
  })
}

/** Corta la conexión pero conserva la vinculación: «Conectar» la recupera sin volver a escanear. */
export async function disconnect(_: ActionState, f: FormData) {
  return run(f, 'disconnect', async (user) => {
    await getSession(user.tenantId)
    await prisma.waSession.update({ where: { tenantId: user.tenantId }, data: { wanted: false } })
    await logEvent(user.tenantId, 'info', 'conexion', `Desconectado por ${user.name}`)
    return { message: 'Desconectando. La vinculación se conserva.' }
  })
}

export async function relink(_: ActionState, f: FormData) {
  return run(f, 'relink', async (user, d) => {
    if (!whatsAppEnabled()) throw new Error('El motor de WhatsApp está desactivado en este servidor.')
    const s = await getSession(user.tenantId)
    if (!s.riskAcceptedAt && d.accept !== 'on') throw new Error('Lee y acepta la advertencia antes de vincular el número.')
    await prisma.waSession.update({ where: { tenantId: user.tenantId }, data: { command: 'RELINK', wanted: true, lastError: null, ...(s.riskAcceptedAt ? {} : { riskAcceptedAt: new Date(), riskAcceptedBy: user.name }) } })
    return { message: 'Cerrando la sesión anterior y generando un QR nuevo…' }
  })
}

export async function unlink(_: ActionState, f: FormData) {
  return run(f, 'unlink', async (user) => {
    await getSession(user.tenantId)
    await prisma.waSession.update({ where: { tenantId: user.tenantId }, data: { command: 'LOGOUT', wanted: false } })
    return { message: 'Cerrando la sesión y borrándola de este servidor…' }
  })
}

// ── Protección ────────────────────────────────────────────────────────────

export async function pause(_: ActionState, f: FormData) {
  return run(f, 'pause', async (user) => {
    await getSession(user.tenantId)
    await pauseSending(user.tenantId, `Pausado por ${user.name}`)
    return { message: 'Envíos en pausa' }
  })
}

export async function resume(_: ActionState, f: FormData) {
  return run(f, 'resume', async (user) => {
    await resumeSending(user.tenantId)
    return { message: 'Envíos reanudados' }
  })
}

export async function emergency(_: ActionState, f: FormData) {
  return run(f, 'emergency', async (user) => {
    const n = await emergencyStop(user.tenantId, user.name)
    return { message: `Todo detenido: ${n} mensajes cancelados`, details: { cancelled: n } }
  })
}

export async function liftEmergency(_: ActionState, f: FormData) {
  return run(f, 'emergency_lift', async (user) => {
    await resumeSending(user.tenantId, { emergency: true })
    return { message: 'Parada de emergencia levantada' }
  })
}

// ── Mensajes ──────────────────────────────────────────────────────────────

const bodySchema = z.string({ required_error: 'Escribe el mensaje' }).max(4000, 'Máximo 4000 caracteres')
const audienceSchema = z.object({
  audience: z.enum(['all', 'active', 'debtors', 'suspended', 'zone'], { required_error: 'Elige a quién enviar' }),
  zoneId: z.string().optional(),
})

async function parseAudience(tenantId: string, raw: unknown): Promise<Audience> {
  const a = audienceSchema.parse(raw)
  if (a.audience !== 'zone') return { type: a.audience }
  if (!a.zoneId) throw new z.ZodError([{ code: 'custom', path: ['zoneId'], message: 'Elige la zona' }])
  if (!(await prisma.zone.count({ where: { id: a.zoneId, tenantId } }))) throw new Error('La zona no existe.')
  return { type: 'zone', zoneId: a.zoneId }
}

/**
 * Sin ningún canal no se encola: quedaría esperando y saldría sin que nadie lo recuerde.
 * Con WhatsApp sin vincular basta el bot de Telegram conectado (sale por ahí a quien lo tenga).
 */
async function requireLinked(tenantId: string) {
  if (isLinked(await getSession(tenantId))) return
  if (await prisma.telegramBot.count({ where: { tenantId, status: 'CONNECTED' } })) return
  if (await prisma.telegramAccount.count({ where: { tenantId, status: 'CONNECTED' } })) return
  throw new Error('Primero vincula el número en «Conexión QR» o conecta Telegram (bot o cuenta).')
}

function schedule(value: string | undefined, tz: string) {
  if (!value) return undefined
  const at = localInputToInstant(value, tz)
  if (at.getTime() < Date.now() - 60_000) throw new z.ZodError([{ code: 'custom', path: ['scheduledAt'], message: 'La fecha ya pasó' }])
  if (at.getTime() > Date.now() + 90 * 86_400_000) throw new z.ZodError([{ code: 'custom', path: ['scheduledAt'], message: 'Máximo 90 días' }])
  return at
}

/** Un cliente no debe recibir «{factura}» tal cual. */
function checkManual(body: string) {
  checkVariables(body)
  const bad = ONLY_AUTO.filter((v) => body.includes(v))
  if (bad.length) throw new z.ZodError([{ code: 'custom', path: ['body'], message: `Solo sirve en los avisos automáticos: ${bad.join(', ')}` }])
}

/** Si la cola está detenida, el aviso dice por qué: «en cola» a secas parece enviado. */
async function waiting(tenantId: string, scheduled?: Date, messageId?: string) {
  if (scheduled) return ''
  // Un mensaje que va por Telegram no depende de WhatsApp.
  if (messageId && (await prisma.waMessage.count({ where: { id: messageId, channel: 'TELEGRAM' } }))) return '. Sale por Telegram'
  const block = await queueBlock(tenantId)
  if (!block) return ''
  const tg = (await prisma.telegramBot.count({ where: { tenantId, status: 'CONNECTED' } })) + (await prisma.telegramAccount.count({ where: { tenantId, status: 'CONNECTED' } })) > 0
  return `. Por WhatsApp todavía no sale — ${block}${tg ? '. Los clientes con Telegram vinculado lo recibirán por Telegram si WhatsApp no puede' : ''}`
}

/** Responder en una conversación. */
export async function reply(_: ActionState, f: FormData) {
  return run(f, 'reply', async (user, d) => {
    await requireLinked(user.tenantId)
    const r = await enqueue({ tenantId: user.tenantId, kind: 'REPLY', conversationId: id(d), body: bodySchema.parse(d.body), userId: user.id })
    if (!r.ok) throw new Error(r.reason + '.')
    return { message: 'Mensaje en cola', entityId: r.id }
  })
}

export async function sendOne(_: ActionState, f: FormData) {
  return run(f, 'send', async (user, d) => {
    await requireLinked(user.tenantId)
    const data = z.object({ customerId: z.string({ required_error: 'Elige el cliente' }), body: bodySchema, scheduledAt: z.string().optional() }).parse(d)
    const people = await resolveAudience(user.tenantId, { type: 'customer', customerId: data.customerId })
    if (!people[0]) throw new Error('El cliente no existe.')
    checkManual(data.body)
    const r = await enqueue({
      tenantId: user.tenantId,
      kind: 'MANUAL',
      customerId: data.customerId,
      body: render(data.body, people[0].vars),
      scheduledAt: schedule(data.scheduledAt, user.tenant.timezone),
      userId: user.id,
    })
    if (!r.ok) throw new Error(r.reason + '.')
    return { message: `Mensaje en cola${await waiting(user.tenantId, schedule(data.scheduledAt, user.tenant.timezone), r.id)}`, entityId: r.id }
  })
}

export async function sendBulk(_: ActionState, f: FormData) {
  return run(f, 'bulk', async (user, d) => {
    await requireLinked(user.tenantId)
    const body = bodySchema.parse(d.body)
    checkManual(body)
    const audience = await parseAudience(user.tenantId, d)
    if (d.confirm !== 'on') throw new Error('Confirma que los destinatarios son tus clientes y aceptan recibir este mensaje.')
    const r = await enqueueAudience({ tenantId: user.tenantId, userId: user.id, audience, body, scheduledAt: schedule(d.scheduledAt, user.tenant.timezone) })
    const out = r.skipped.map((s) => `${s.reason}: ${s.n}`).join(' · ')
    if (!r.queued) throw new Error(`No se encoló ningún mensaje. ${out}`)
    return { message: `${r.queued} mensajes en cola${await waiting(user.tenantId, schedule(d.scheduledAt, user.tenant.timezone))}${out ? `. Omitidos — ${out}` : ''}`, details: { queued: r.queued, total: r.total, audience: audience.type } }
  })
}

/** Cuántos clientes lo recibirían y cómo quedaría el primero. No envía ni encola nada. */
export async function previewMessage(input: { audience: string; zoneId?: string; customerId?: string; body: string }) {
  try {
    const user = await requireActionUser('whatsapp')
    const audience: Audience =
      input.audience === 'customer' ? { type: 'customer', customerId: z.string().min(1, 'Elige el cliente').parse(input.customerId) } : await parseAudience(user.tenantId, { audience: input.audience, zoneId: input.zoneId || undefined })
    const [people, tenant, outs] = await Promise.all([
      resolveAudience(user.tenantId, audience),
      prisma.tenant.findUniqueOrThrow({ where: { id: user.tenantId }, select: { country: true } }),
      prisma.waOptOut.findMany({ where: { tenantId: user.tenantId }, select: { address: true, customerId: true } }),
    ])
    const full = await prisma.customer.findMany({ where: { id: { in: people.map((p) => p.id) } }, select: { id: true, phone: true, phone2: true } })
    const address = new Map(full.map((c) => [c.id, customerAddress(c, tenant.country)]))
    const valid = people.filter((p) => address.get(p.id))
    const ok = valid.filter((p) => !outs.some((o) => o.customerId === p.id || o.address === address.get(p.id)))
    const first = ok[0]
    return {
      total: people.length,
      noPhone: people.length - valid.length,
      excluded: valid.length - ok.length,
      ready: ok.length,
      sample: first ? { name: first.name, phone: '+' + address.get(first.id), text: render(input.body.slice(0, 4000), first.vars) } : null,
    }
  } catch (error) {
    const e = toActionError(error)
    return { error: e.fieldErrors ? Object.values(e.fieldErrors).flat()[0] ?? e.error : e.error }
  }
}

export async function markRead(conversationId: string) {
  const user = await requireActionUser('whatsapp')
  await prisma.waConversation.updateMany({ where: { id: conversationId, tenantId: user.tenantId, unread: { gt: 0 } }, data: { unread: 0 } })
}

// ── Plantillas ────────────────────────────────────────────────────────────

const templateSchema = z.object({ name: z.string({ required_error: 'Obligatorio' }).max(80), body: bodySchema })

function checkVariables(body: string) {
  const bad = [...new Set(body.match(/\{[a-z_]+\}/g) ?? [])].filter((v) => !(v in VARIABLES))
  if (bad.length) throw new z.ZodError([{ code: 'custom', path: ['body'], message: `Variable desconocida: ${bad.join(', ')}` }])
}

export async function saveTemplate(_: ActionState, f: FormData) {
  return run(f, 'template', async (user, d) => {
    const data = templateSchema.parse(d)
    checkVariables(data.body)
    if (d.id) {
      const r = await prisma.waTemplate.updateMany({ where: { id: d.id, tenantId: user.tenantId }, data })
      if (!r.count) throw new Error('La plantilla no existe.')
    } else await prisma.waTemplate.create({ data: { ...data, tenantId: user.tenantId } })
    return { message: 'Plantilla guardada', details: { name: data.name } }
  })
}

export async function deleteTemplate(_: ActionState, f: FormData) {
  return run(f, 'template_delete', async (user, d) => {
    const t = await prisma.waTemplate.findFirst({ where: { id: id(d), tenantId: user.tenantId }, include: { automations: { select: { name: true } } } })
    if (!t) throw new Error('La plantilla no existe.')
    if (t.automations.length) throw new Error(`La usa la automatización «${t.automations[0].name}». Cámbiala primero.`)
    await prisma.waTemplate.delete({ where: { id: t.id } })
    return { message: 'Plantilla eliminada', details: { name: t.name } }
  })
}

// ── Automatizaciones ──────────────────────────────────────────────────────

async function automation(user: CurrentUser, d: Record<string, string>) {
  const a = await prisma.waAutomation.findFirst({ where: { id: id(d), tenantId: user.tenantId } })
  if (!a) throw new Error('La automatización no existe.')
  return a
}

async function ownTemplate(tenantId: string, templateId: string | undefined) {
  const t = templateId ? await prisma.waTemplate.findFirst({ where: { id: templateId, tenantId } }) : null
  if (!t) throw new z.ZodError([{ code: 'custom', path: ['templateId'], message: 'Elige la plantilla' }])
  return t
}

export async function toggleAutomation(_: ActionState, f: FormData) {
  return run(f, 'automation_toggle', async (user, d) => {
    const a = await automation(user, d)
    const enabled = !a.enabled
    await prisma.waAutomation.update({ where: { id: a.id }, data: { enabled, enabledAt: enabled ? new Date() : null } })
    let cancelled = 0
    if (!enabled) {
      cancelled = (await prisma.waMessage.updateMany({ where: { tenantId: user.tenantId, automationId: a.id, status: 'QUEUED' }, data: { status: 'CANCELLED', error: 'Se desactivó la automatización', failedAt: new Date() } })).count
    }
    return { message: enabled ? `«${a.name}» activada` : `«${a.name}» desactivada${cancelled ? `: ${cancelled} mensajes en cola cancelados` : ''}`, entityId: a.id, details: { name: a.name, enabled } }
  })
}

export async function saveAutomation(_: ActionState, f: FormData) {
  return run(f, 'automation', async (user, d) => {
    const a = await automation(user, d)
    const t = await ownTemplate(user.tenantId, d.templateId)
    const rule = KINDS[a.kind].days
    const days = rule ? z.object({ days: requiredNumber((n) => n.int('Entero').min(rule.min).max(rule.max)) }).parse(d).days : a.days
    await prisma.waAutomation.update({ where: { id: a.id }, data: { templateId: t.id, days } })
    return { message: 'Automatización guardada', entityId: a.id, details: { name: a.name, template: t.name, days } }
  })
}

/** Cuántos mensajes saldrían hoy si se activara ahora. */
export async function previewAutomation(automationId: string) {
  try {
    const user = await requireActionUser('whatsapp')
    const a = await prisma.waAutomation.findFirst({ where: { id: automationId, tenantId: user.tenantId } })
    if (!a) return { error: 'La automatización no existe.' }
    const list = await candidates(a, new Date())
    const sent = await prisma.waMessage.count({ where: { tenantId: user.tenantId, dedupeKey: { in: list.map((c) => c.key) } } })
    return { count: list.length - sent }
  } catch (error) {
    return { error: toActionError(error).error }
  }
}

export async function saveCustom(_: ActionState, f: FormData) {
  return run(f, 'automation_custom', async (user, d) => {
    const data = z
      .object({
        name: z.string({ required_error: 'Obligatorio' }).max(80),
        when: z.enum(['month', 'date']),
        monthDay: z.coerce.number().int().min(1).max(31).optional(),
        onDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida').optional(),
      })
      .parse(d)
    const t = await ownTemplate(user.tenantId, d.templateId)
    const audience = await parseAudience(user.tenantId, d)
    if (data.when === 'month' && !data.monthDay) throw new z.ZodError([{ code: 'custom', path: ['monthDay'], message: 'Indica el día' }])
    if (data.when === 'date' && !data.onDate) throw new z.ZodError([{ code: 'custom', path: ['onDate'], message: 'Indica la fecha' }])
    const a = await prisma.waAutomation.create({
      data: {
        tenantId: user.tenantId,
        kind: 'CUSTOM',
        name: data.name,
        templateId: t.id,
        audience,
        monthDay: data.when === 'month' ? data.monthDay : null,
        onDate: data.when === 'date' ? new Date(`${data.onDate}T00:00:00.000Z`) : null,
      },
    })
    return { message: 'Creada y apagada. Actívala cuando quieras.', entityId: a.id, details: { name: a.name } }
  })
}

export async function deleteCustom(_: ActionState, f: FormData) {
  return run(f, 'automation_delete', async (user, d) => {
    const a = await automation(user, d)
    if (a.kind !== 'CUSTOM') throw new Error('Esta automatización es del sistema: desactívala en lugar de borrarla.')
    await prisma.$transaction([
      prisma.waMessage.updateMany({ where: { automationId: a.id, status: 'QUEUED' }, data: { status: 'CANCELLED', error: 'Se eliminó la automatización', failedAt: new Date() } }),
      prisma.waAutomation.delete({ where: { id: a.id } }),
    ])
    return { message: 'Automatización eliminada', details: { name: a.name } }
  })
}

export async function sendMaintenance(_: ActionState, f: FormData) {
  return run(f, 'maintenance', async (user, d) => {
    await requireLinked(user.tenantId)
    const a = await prisma.waAutomation.findFirst({ where: { tenantId: user.tenantId, kind: 'MAINTENANCE' }, include: { template: true } })
    if (!a?.enabled) throw new Error('Activa primero «Aviso de mantenimiento».')
    const data = z
      .object({ start: z.string({ required_error: 'Obligatorio' }), end: z.string({ required_error: 'Obligatorio' }), detail: z.string().max(500).default(''), scheduledAt: z.string().optional() })
      .parse(d)
    const start = localInputToInstant(data.start, user.tenant.timezone)
    const end = localInputToInstant(data.end, user.tenant.timezone)
    if (end <= start) throw new z.ZodError([{ code: 'custom', path: ['end'], message: 'Debe ser posterior al inicio' }])
    const audience = await parseAudience(user.tenantId, d)
    const r = await enqueueAudience({
      tenantId: user.tenantId,
      userId: user.id,
      audience,
      body: a.template.body,
      vars: maintenanceVars(start, end, data.detail, user.tenant.timezone),
      scheduledAt: schedule(data.scheduledAt, user.tenant.timezone),
      kind: 'AUTOMATION',
      automationId: a.id,
    })
    const out = r.skipped.map((s) => `${s.reason}: ${s.n}`).join(' · ')
    if (!r.queued) throw new Error(`No se encoló ningún aviso. ${out}`)
    return { message: `${r.queued} avisos en cola${await waiting(user.tenantId, schedule(data.scheduledAt, user.tenant.timezone))}${out ? `. Omitidos — ${out}` : ''}`, details: { queued: r.queued, audience: audience.type } }
  })
}

// ── Intervalos y exclusión ────────────────────────────────────────────────

const int = (min: number, max: number) => requiredNumber((n) => n.int('Debe ser un número entero').min(min, `Mínimo ${min}`).max(max, `Máximo ${max}`))
const time = z
  .string({ required_error: 'Obligatorio' })
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Hora inválida')
  .transform((v) => Number(v.slice(0, 2)) * 60 + Number(v.slice(3)))

export async function saveSettings(_: ActionState, f: FormData) {
  return run(f, 'settings', async (user, d) => {
    const v = z
      .object({
        minDelaySec: int(5, 3600),
        maxDelaySec: int(5, 7200),
        batchSize: int(1, 500),
        batchPauseMin: int(0, 1440),
        start: time,
        end: time,
        maxPerHour: int(1, 1000),
        maxPerDay: int(1, 5000),
        replyDelaySec: int(1, 60),
        maxAttempts: int(1, 5),
        retryDelayMin: int(1, 240),
        autoPauseErrors: int(1, 50),
        duplicateHours: int(0, 720),
        expireHours: int(1, 336),
        optOutKeywords: z.string({ required_error: 'Escribe al menos una palabra' }).max(300),
      })
      .parse(d)
    if (v.maxDelaySec < v.minDelaySec) throw new z.ZodError([{ code: 'custom', path: ['maxDelaySec'], message: 'No puede ser menor que el mínimo' }])
    const days = f.getAll('days').map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
    if (!days.length) throw new z.ZodError([{ code: 'custom', path: ['days'], message: 'Elige al menos un día' }])
    // 00:00 como fin significa hasta la medianoche.
    const { start, end: rawEnd, ...rest } = v
    const end = rawEnd === 0 ? 1440 : rawEnd
    if (end <= start) throw new z.ZodError([{ code: 'custom', path: ['end'], message: 'Debe ser posterior al inicio' }])
    const values = { ...rest, startMinute: start, endMinute: end, days: [...new Set(days)].sort(), randomDelay: d.randomDelay === 'on', storeUnknown: d.storeUnknown === 'on' }
    await prisma.waSettings.upsert({ where: { tenantId: user.tenantId }, update: values, create: { ...values, tenantId: user.tenantId } })
    // El nuevo ritmo vale desde ya, sin arrastrar una espera calculada con el anterior.
    await prisma.waSession.updateMany({ where: { tenantId: user.tenantId, nextSendAt: { gt: new Date(Date.now() + values.maxDelaySec * 1000) } }, data: { nextSendAt: new Date(Date.now() + values.maxDelaySec * 1000) } })
    return { message: 'Configuración guardada', details: { min: values.minDelaySec, max: values.maxDelaySec, perDay: values.maxPerDay } }
  })
}

export async function addOptOut(_: ActionState, f: FormData) {
  return run(f, 'optout_add', async (user, d) => {
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: user.tenantId }, select: { country: true } })
    let address: string | null = null
    let customerId: string | null = null
    if (d.conversationId) {
      const c = await prisma.waConversation.findFirst({ where: { id: d.conversationId, tenantId: user.tenantId } })
      address = c?.address ?? null
      customerId = c?.customerId ?? null
    } else if (d.customerId) {
      const c = await prisma.customer.findFirst({ where: { id: d.customerId, tenantId: user.tenantId } })
      // Sin teléfono también se puede excluir: queda listo para cuando lo registren.
      address = c ? customerAddress(c, tenant.country) ?? `cliente:${c.id}` : null
      customerId = c?.id ?? null
    } else if (d.phone) {
      address = normalizePhone(d.phone, tenant.country)
      if (!validAddress(address)) throw new z.ZodError([{ code: 'custom', path: ['phone'], message: 'Teléfono inválido' }])
      customerId = (await customerByAddress(user.tenantId, address))?.id ?? null
    }
    if (!address) throw new Error('Elige un cliente o escribe un teléfono.')
    const n = await optOut({ tenantId: user.tenantId, address, customerId, source: 'MANUAL', reason: d.reason?.slice(0, 200) })
    return { message: `Excluido de los envíos${n ? `: ${n} mensajes en cola cancelados` : ''}`, entityId: customerId ?? undefined }
  })
}

export async function removeOptOut(_: ActionState, f: FormData) {
  return run(f, 'optout_remove', async (user, d) => {
    if (d.conversationId) {
      const c = await prisma.waConversation.findFirst({ where: { id: d.conversationId, tenantId: user.tenantId } })
      if (!c) throw new Error('La conversación no existe.')
      await prisma.waOptOut.deleteMany({ where: { tenantId: user.tenantId, OR: [{ address: c.address }, ...(c.customerId ? [{ customerId: c.customerId }] : [])] } })
    } else {
      const r = await prisma.waOptOut.deleteMany({ where: { id: id(d), tenantId: user.tenantId } })
      if (!r.count) throw new Error('El registro ya no existe.')
    }
    return { message: 'Vuelve a recibir mensajes' }
  })
}

// ── Cola ──────────────────────────────────────────────────────────────────

export async function cancelMessage(_: ActionState, f: FormData) {
  return run(f, 'queue_cancel', async (user, d) => {
    const r = await prisma.waMessage.updateMany({ where: { id: id(d), tenantId: user.tenantId, status: 'QUEUED' }, data: { status: 'CANCELLED', error: `Cancelado por ${user.name}`, failedAt: new Date() } })
    if (!r.count) throw new Error('El mensaje ya no está en cola.')
    return { message: 'Mensaje cancelado', entityId: d.id }
  })
}

export async function clearQueue(_: ActionState, f: FormData) {
  return run(f, 'queue_clear', async (user) => {
    const r = await prisma.waMessage.updateMany({ where: { tenantId: user.tenantId, status: 'QUEUED' }, data: { status: 'CANCELLED', error: `Cola vaciada por ${user.name}`, failedAt: new Date() } })
    return { message: `${r.count} mensajes cancelados`, details: { count: r.count } }
  })
}

export async function retryMessage(_: ActionState, f: FormData) {
  return run(f, 'queue_retry', async (user, d) => {
    const s = await getSession(user.tenantId)
    if (s.emergency) throw new Error('La parada de emergencia está activada.')
    const m = await prisma.waMessage.findFirst({ where: { id: id(d), tenantId: user.tenantId, status: { in: ['FAILED', 'EXPIRED'] } } })
    if (!m) throw new Error('Solo se reintentan mensajes fallidos o caducados.')
    // Conserva su identificador de WhatsApp: si el primero sí salió, el teléfono del cliente reconoce que es el mismo.
    await prisma.waMessage.updateMany({
      where: { id: m.id, status: m.status },
      data: { status: 'QUEUED', attempts: 0, error: null, failedAt: null, scheduledAt: new Date(), expiresAt: new Date(Date.now() + 48 * 3_600_000) },
    })
    return { message: 'Mensaje de nuevo en cola', entityId: m.id }
  })
}
