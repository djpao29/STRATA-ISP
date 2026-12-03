import type { WaAutomation, WaAutomationKind } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { todayIn } from '@/lib/dates'
import { daysInMonth } from '@/lib/zones/cycle'
import { formatCurrency, formatDate, formatDateTime } from '@/lib/format'
import { resolveAudience, TEMPLATE_VARIABLES, type Audience } from '@/lib/notifications'
import { inWindow, render } from './rules'
import { enqueue } from './queue'
import { getSession, getSettings, isLinked, logEvent } from './state'

const DAY = 86_400_000

export const KINDS: Record<WaAutomationKind, { label: string; help: string; days?: { label: string; min: number; max: number; def: number }; template: string; body: string }> = {
  PAYMENT_REMINDER: {
    label: 'Recordatorio de pago',
    help: 'Antes de que venza la factura.',
    days: { label: 'Días antes del vencimiento', min: 1, max: 30, def: 3 },
    template: 'Recordatorio de pago',
    body: 'Hola {nombre}, te recordamos que tu factura {factura} de {empresa} por {monto} vence el {fecha_vencimiento}. Si ya pagaste, ignora este mensaje.',
  },
  INVOICE_PENDING: {
    label: 'Factura pendiente',
    help: 'Al emitirse una factura y, si quieres, cada cierto número de días mientras siga sin pagarse.',
    days: { label: 'Repetir cada (días, 0 = no repetir)', min: 0, max: 60, def: 0 },
    template: 'Factura pendiente',
    body: 'Hola {nombre}, tienes pendiente la factura {factura} de {empresa} por {monto}, con vencimiento el {fecha_vencimiento}. Tu saldo total es {saldo}.',
  },
  PAYMENT_CONFIRMATION: {
    label: 'Confirmación de pago',
    help: 'Al registrarse o aprobarse un pago.',
    template: 'Confirmación de pago',
    body: 'Hola {nombre}, recibimos tu pago de {monto} el {fecha_pago}. ¡Gracias por preferir {empresa}!',
  },
  DUE_NOTICE: {
    label: 'Aviso de vencimiento',
    help: 'El día en que vence la factura (0) o esos días después, si sigue sin pagarse.',
    days: { label: 'Días después del vencimiento', min: 0, max: 60, def: 0 },
    template: 'Aviso de vencimiento',
    body: 'Hola {nombre}, tu factura {factura} por {monto} venció o vence el {fecha_vencimiento}. Para evitar la suspensión, realiza tu pago antes del {fecha_corte}.',
  },
  SUSPENSION: {
    label: 'Notificación de suspensión',
    help: 'Cuando el servicio se suspende.',
    template: 'Suspensión del servicio',
    body: 'Hola {nombre}, tu servicio de {empresa} fue suspendido. Saldo pendiente: {saldo}. Escríbenos por aquí si necesitas ayuda.',
  },
  REACTIVATION: {
    label: 'Confirmación de reactivación',
    help: 'Cuando el servicio se reactiva.',
    template: 'Reactivación del servicio',
    body: 'Hola {nombre}, tu servicio de {empresa} fue reactivado. Si no navegas en unos minutos, reinicia tu router. ¡Gracias!',
  },
  MAINTENANCE: {
    label: 'Aviso de mantenimiento',
    help: 'Permite enviar el aviso a los clientes de una zona o a todos con el formulario de mantenimiento.',
    template: 'Mantenimiento programado',
    body: 'Hola {nombre}, {empresa} realizará un mantenimiento desde {inicio} hasta {fin}. {detalle} Disculpa las molestias.',
  },
  CUSTOM: { label: 'Mensaje personalizado', help: 'Tu propio mensaje, un día de cada mes o en una fecha.', template: '', body: '' },
}

export const BUILTIN: WaAutomationKind[] = (Object.keys(KINDS) as WaAutomationKind[]).filter((k) => k !== 'CUSTOM')

/** Variables disponibles en las plantillas y en los mensajes. */
export const VARIABLES: Record<string, string> = {
  ...TEMPLATE_VARIABLES,
  '{factura}': 'Número de factura (avisos de factura)',
  '{monto}': 'Monto de la factura o del pago',
  '{fecha_pago}': 'Fecha del pago (confirmación)',
  '{inicio}': 'Inicio del mantenimiento',
  '{fin}': 'Fin del mantenimiento',
  '{detalle}': 'Detalle del mantenimiento',
}

/** Variables sin valor en este mensaje: se ven como un guion en lugar de «{factura}». */
export const BLANKS: Record<string, string> = Object.fromEntries(Object.keys(VARIABLES).map((v) => [v, '—']))

/** Solo tienen valor en los avisos de factura, pago o mantenimiento. */
export const ONLY_AUTO = ['{factura}', '{monto}', '{fecha_pago}', '{inicio}', '{fin}', '{detalle}']

/** Crea una sola vez las plantillas y automatizaciones de serie (todas apagadas). */
export async function ensureDefaults(tenantId: string) {
  const have = await prisma.waAutomation.findMany({ where: { tenantId, kind: { not: 'CUSTOM' } }, select: { kind: true } })
  for (const kind of BUILTIN) {
    if (have.some((h) => h.kind === kind)) continue
    const k = KINDS[kind]
    const t = await prisma.waTemplate.upsert({ where: { tenantId_name: { tenantId, name: k.template } }, update: {}, create: { tenantId, name: k.template, body: k.body } })
    await prisma.waAutomation.upsert({
      where: { tenantId_name: { tenantId, name: k.label } },
      update: {},
      create: { tenantId, kind, name: k.label, templateId: t.id, days: k.days?.def ?? 0 },
    })
  }
}

type Person = Awaited<ReturnType<typeof resolveAudience>>[number]
export type Candidate = { customerId: string; key: string; refId?: string; vars?: Record<string, string> }

const iso = (d: Date) => d.toISOString().slice(0, 10)

/**
 * Clientes a los que hoy les toca este aviso. No escribe nada: también sirve para avisar, antes de activarla,
 * de cuántos mensajes saldrían. `since` es el momento de activación: nunca se avisa de hechos anteriores.
 */
export async function candidates(a: Pick<WaAutomation, 'id' | 'kind' | 'days' | 'audience' | 'monthDay' | 'onDate' | 'tenantId'>, since: Date, now = new Date()): Promise<Candidate[]> {
  const { tenantId } = a
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true, currency: true } })
  const today = todayIn(tenant.timezone, now)
  // Hechos recientes: si el sistema estuvo apagado más de un día, el aviso ya no tiene sentido.
  const from = new Date(Math.max(since.getTime(), now.getTime() - DAY))
  const pending = { tenantId, status: { in: ['PENDING', 'OVERDUE'] as never[] }, customer: { status: { not: 'CANCELLED' as const } } }
  const select = { id: true, number: true, amount: true, dueDate: true, suspendDate: true, customerId: true, issueDate: true, payments: { where: { status: 'APPROVED' as const }, select: { amount: true } } }
  const invoiceVars = (i: { number: string; amount: { toNumber(): number }; dueDate: Date; suspendDate: Date | null; payments: Array<{ amount: { toNumber(): number } }> }) => ({
    '{factura}': i.number,
    '{monto}': formatCurrency(i.amount.toNumber() - i.payments.reduce((s, p) => s + p.amount.toNumber(), 0), tenant.currency),
    '{fecha_vencimiento}': formatDate(i.dueDate),
    ...(i.suspendDate ? { '{fecha_corte}': formatDate(i.suspendDate) } : {}),
  })

  switch (a.kind) {
    case 'PAYMENT_REMINDER':
    case 'DUE_NOTICE': {
      const due = new Date(today.getTime() + (a.kind === 'PAYMENT_REMINDER' ? a.days : -a.days) * DAY)
      const rows = await prisma.invoice.findMany({ where: { ...pending, dueDate: { gte: due, lt: new Date(due.getTime() + DAY) } }, select, orderBy: { createdAt: 'asc' } })
      return rows.map((i) => ({ customerId: i.customerId, key: `${a.kind}:${i.id}:${a.days}`, refId: i.id, vars: invoiceVars(i) }))
    }
    case 'INVOICE_PENDING': {
      // Las marcadas «sin aviso» (facturas regeneradas al corregir un error) no se avisan como nuevas.
      const fresh = await prisma.invoice.findMany({ where: { ...pending, silent: false, createdAt: { gte: from } }, select })
      const out = fresh.map((i) => ({ customerId: i.customerId, key: `${a.kind}:${i.id}`, refId: i.id, vars: invoiceVars(i) }))
      if (a.days > 0) {
        const rest = await prisma.invoice.findMany({ where: { ...pending, issueDate: { lt: today } }, select })
        // Una sola vez por cliente y día, con su factura más antigua.
        const seen = new Set(fresh.map((i) => i.customerId))
        for (const i of rest.sort((x, y) => x.dueDate.getTime() - y.dueDate.getTime())) {
          const age = Math.round((today.getTime() - todayUtc(i.issueDate).getTime()) / DAY)
          if (age <= 0 || age % a.days !== 0 || seen.has(i.customerId)) continue
          seen.add(i.customerId)
          out.push({ customerId: i.customerId, key: `${a.kind}:${i.customerId}:${iso(today)}`, refId: i.id, vars: invoiceVars(i) })
        }
      }
      return out
    }
    case 'PAYMENT_CONFIRMATION': {
      const rows = await prisma.payment.findMany({
        // Registrado en oficina (ya aprobado) o reporte del cliente aprobado ahora.
        where: { tenantId, status: 'APPROVED', OR: [{ createdAt: { gte: from } }, { reviewedAt: { gte: from } }] },
        select: { id: true, amount: true, paidDate: true, customerId: true },
      })
      return rows.map((p) => ({ customerId: p.customerId, key: `${a.kind}:${p.id}`, refId: p.id, vars: { '{monto}': formatCurrency(p.amount, tenant.currency), '{fecha_pago}': formatDate(p.paidDate) } }))
    }
    case 'SUSPENSION': {
      const rows = await prisma.customer.findMany({ where: { tenantId, status: 'SUSPENDED', suspendedAt: { gte: from } }, select: { id: true, suspendedAt: true } })
      return rows.map((c) => ({ customerId: c.id, key: `${a.kind}:${c.id}:${c.suspendedAt!.getTime()}` }))
    }
    case 'REACTIVATION': {
      const rows = await prisma.customer.findMany({ where: { tenantId, status: 'ACTIVE', reconnectedAt: { gte: from } }, select: { id: true, reconnectedAt: true } })
      return rows.map((c) => ({ customerId: c.id, key: `${a.kind}:${c.id}:${c.reconnectedAt!.getTime()}` }))
    }
    case 'CUSTOM': {
      const day = a.monthDay ? Math.min(a.monthDay, daysInMonth(today.getUTCFullYear(), today.getUTCMonth())) : null
      const match = a.onDate ? iso(a.onDate) === iso(today) : day === today.getUTCDate()
      if (!match || !a.audience) return []
      const people = await resolveAudience(tenantId, a.audience as Audience)
      return people.map((p) => ({ customerId: p.id, key: `${a.kind}:${a.id}:${p.id}:${iso(today)}` }))
    }
    case 'MAINTENANCE':
      return [] // se envía desde su formulario
  }
}

const todayUtc = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))

// Avisos que no se pudieron encolar (sin teléfono, excluido…): no se vuelven a intentar durante una hora.
const skipCache = new Map<string, number>()

/** Revisa las automatizaciones activas y encola los avisos que tocan. Repetirlo no duplica nada. */
export async function runAutomations(tenantId: string, now = new Date()) {
  const session = await getSession(tenantId)
  // Con WhatsApp sin vincular, los avisos pueden salir igual por Telegram si la empresa tiene el bot conectado.
  const telegram =
    (await prisma.telegramBot.count({ where: { tenantId, status: 'CONNECTED' } })) + (await prisma.telegramAccount.count({ where: { tenantId, status: 'CONNECTED' } })) > 0
  if ((!isLinked(session) && !telegram) || session.emergency) return { queued: 0, skipped: 0 }
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } })
  const cfg = await getSettings(tenantId)
  const list = await prisma.waAutomation.findMany({ where: { tenantId, enabled: true }, include: { template: true } })
  let queued = 0
  let skipped = 0
  let people: Map<string, Person> | null = null
  for (const [k, until] of skipCache) if (until < now.getTime()) skipCache.delete(k)
  for (const a of list) {
    // Los avisos por fecha (no por hechos) esperan al horario permitido: así no caducan ni se acumulan de madrugada.
    if (['PAYMENT_REMINDER', 'DUE_NOTICE', 'CUSTOM'].includes(a.kind) && !inWindow(cfg, tenant.timezone, now)) continue
    const found = await candidates(a, a.enabledAt ?? now, now)
    if (!found.length) continue
    const known = new Set(
      (await prisma.waMessage.findMany({ where: { tenantId, dedupeKey: { in: found.map((c) => c.key) } }, select: { dedupeKey: true } })).map((m) => m.dedupeKey)
    )
    const todo = found.filter((c) => !known.has(c.key) && !skipCache.has(`${tenantId}:${c.key}`))
    if (!todo.length) continue
    people ??= new Map((await resolveAudience(tenantId, { type: 'all' })).map((p) => [p.id, p]))
    const reasons = new Map<string, number>()
    for (const c of todo) {
      const p = people.get(c.customerId)
      if (!p) continue // cancelado
      const r = await enqueue(
        { tenantId, kind: 'AUTOMATION', customerId: c.customerId, body: render(a.template.body, { ...BLANKS, ...p.vars, ...c.vars }), dedupeKey: c.key, automationId: a.id, refId: c.refId },
        now
      )
      if (r.ok) queued++
      else {
        skipped++
        skipCache.set(`${tenantId}:${c.key}`, now.getTime() + 3_600_000)
        reasons.set(r.reason, (reasons.get(r.reason) ?? 0) + 1)
      }
    }
    if (reasons.size) await logSkipped(tenantId, a, reasons, now)
  }
  return { queued, skipped }
}

/** Un solo registro por hora y automatización: el ciclo se repite cada minuto. */
async function logSkipped(tenantId: string, a: WaAutomation, reasons: Map<string, number>, now: Date) {
  const type = `omitidos:${a.id}`
  if (await prisma.waEvent.count({ where: { tenantId, type, createdAt: { gte: new Date(now.getTime() - 3_600_000) } } })) return
  await logEvent(tenantId, 'warn', type, `${a.name}: sin enviar — ${[...reasons].map(([r, n]) => `${r} (${n})`).join(', ')}`)
}

/** Encola un mensaje para todos los clientes de un filtro. Devuelve cuántos y por qué se omitió el resto. */
export async function enqueueAudience(params: { tenantId: string; userId: string; audience: Audience; body: string; vars?: Record<string, string>; scheduledAt?: Date; kind?: 'BULK' | 'AUTOMATION'; automationId?: string }) {
  const people = await resolveAudience(params.tenantId, params.audience)
  const skipped = new Map<string, number>()
  let queued = 0
  for (const p of people) {
    const r = await enqueue({
      tenantId: params.tenantId,
      kind: params.kind ?? 'BULK',
      customerId: p.id,
      body: render(params.body, { ...BLANKS, ...p.vars, ...params.vars }),
      scheduledAt: params.scheduledAt,
      userId: params.userId,
      automationId: params.automationId,
    })
    if (r.ok) queued++
    else skipped.set(r.reason, (skipped.get(r.reason) ?? 0) + 1)
  }
  return { total: people.length, queued, skipped: [...skipped].map(([reason, n]) => ({ reason, n })) }
}

export const maintenanceVars = (start: Date, end: Date, detail: string, tz: string) => ({ '{inicio}': formatDateTime(start, tz), '{fin}': formatDateTime(end, tz), '{detalle}': detail })
