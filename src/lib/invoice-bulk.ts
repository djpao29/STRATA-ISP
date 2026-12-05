import { Prisma, type InvoiceStatus } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { nextInvoiceNumber } from '@/lib/billing'
import { localInputToInstant, localNow, todayIn } from '@/lib/dates'
import { shouldSuspend, zoneSuspendDate } from '@/lib/zones/cycle'

/**
 * Corrección masiva de facturas: eliminar las emitidas por error y volver a generarlas en el mes correcto.
 *
 * Reglas de seguridad:
 * - Nunca se toca a clientes, servicios, routers ni pagos.
 * - Una factura con cualquier pago registrado (aprobado, por revisar o rechazado) no se elimina: a lo sumo se
 *   cambia de mes conservando monto y pago, si se pide.
 * - Al volver a generar, un cliente que ya tiene factura (no anulada) en ese mes no recibe otra.
 * - Todo ocurre en una sola transacción y queda en la auditoría.
 */

export const MAX_BULK_INVOICES = 2000

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre']

/** "2026-11" → límites del mes. `start`/`end` son fechas de calendario (medianoche UTC). */
export function monthRange(ym: string) {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(ym)
  if (!m) throw new Error('Mes inválido.')
  const y = Number(m[1])
  const mo = Number(m[2]) - 1
  return { start: new Date(Date.UTC(y, mo, 1)), end: new Date(Date.UTC(y, mo + 1, 1)), label: `${MONTHS[mo]} de ${y}` }
}

const nextYm = (ym: string) => monthRange(ym).end.toISOString().slice(0, 7)

/**
 * Facturas «del mes»: las de un periodo que empieza ese mes, o las sin periodo (manuales) emitidas ese mes
 * en la hora local de la empresa.
 */
export function invoiceMonthWhere(ym: string, timeZone: string): Prisma.InvoiceWhereInput {
  const { start, end } = monthRange(ym)
  return {
    OR: [
      { periodStart: { gte: start, lt: end } },
      { periodStart: null, issueDate: { gte: localInputToInstant(`${ym}-01T00:00`, timeZone), lt: localInputToInstant(`${nextYm(ym)}-01T00:00`, timeZone) } },
    ],
  }
}

export type BillingFilters = { q?: string; status?: InvoiceStatus; month?: string }

const STATUSES: InvoiceStatus[] = ['PENDING', 'PAID', 'OVERDUE', 'CANCELLED']

export function readBillingFilters(sp: Record<string, string | string[] | undefined>): BillingFilters {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() || undefined
  const status = one(sp.status) as InvoiceStatus | undefined
  const month = one(sp.month)
  return {
    q: one(sp.q),
    status: status && STATUSES.includes(status) ? status : undefined,
    month: month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month : undefined,
  }
}

/** Mismo filtro que la lista de Facturación (búsqueda, estado y mes). */
export function billingWhere(tenantId: string, f: BillingFilters, timeZone: string): Prisma.InvoiceWhereInput {
  return {
    tenantId,
    AND: [
      ...(f.status ? [{ status: f.status }] : []),
      ...(f.q
        ? [
            {
              OR: [
                { number: { contains: f.q, mode: 'insensitive' as const } },
                { customer: { firstName: { contains: f.q, mode: 'insensitive' as const } } },
                { customer: { lastName: { contains: f.q, mode: 'insensitive' as const } } },
                { customer: { cedula: { contains: f.q } } },
              ],
            },
          ]
        : []),
      ...(f.month ? [invoiceMonthWhere(f.month, timeZone)] : []),
    ],
  }
}

/** Las facturas elegidas: una lista de ids, o todas las del filtro actual (consulta de la URL). */
export type InvoiceTarget = { ids?: string[]; filter?: string }

type Tenant = { id: string; timezone: string }

async function selectedInvoices(tenant: Tenant, target: InvoiceTarget) {
  let where: Prisma.InvoiceWhereInput
  if (target.filter !== undefined) {
    where = billingWhere(tenant.id, readBillingFilters(Object.fromEntries(new URLSearchParams(target.filter))), tenant.timezone)
  } else if (target.ids?.length) {
    where = { tenantId: tenant.id, id: { in: target.ids } }
  } else {
    throw new Error('Selecciona al menos una factura.')
  }
  const total = await prisma.invoice.count({ where })
  if (total > MAX_BULK_INVOICES) throw new Error(`Son ${total} facturas: el máximo por operación es ${MAX_BULK_INVOICES}. Filtra más la lista.`)
  const rows = await prisma.invoice.findMany({
    where,
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      number: true,
      status: true,
      amount: true,
      customerId: true,
      serviceId: true,
      _count: { select: { payments: true } },
      customer: { select: { firstName: true, lastName: true, status: true, zoneId: true } },
    },
  })
  if (!rows.length) throw new Error('Ninguna de las facturas elegidas existe ya.')
  return rows
}

type Selected = Awaited<ReturnType<typeof selectedInvoices>>[number]
const hasPayments = (i: Selected) => i._count.payments > 0
const customerName = (i: Selected) => `${i.customer.firstName} ${i.customer.lastName}`.trim()

/** Avisos de WhatsApp todavía en cola sobre estas facturas. */
const queuedNotices = (tenantId: string, ids: string[]) => prisma.waMessage.count({ where: { tenantId, status: 'QUEUED', refId: { in: ids } } })

// ── Eliminar ────────────────────────────────────────────────────────────────

export async function previewDelete(tenant: Tenant, target: InvoiceTarget) {
  const rows = await selectedInvoices(tenant, target)
  const deletable = rows.filter((i) => !hasPayments(i))
  const kept = rows.filter(hasPayments)
  return {
    selected: rows.length,
    deletable: deletable.length,
    amount: deletable.reduce((s, i) => s + Number(i.amount), 0),
    withPayments: kept.length,
    withPaymentsNames: kept.slice(0, 10).map((i) => `${i.number} (${customerName(i)})`),
    queuedNotices: await queuedNotices(tenant.id, deletable.map((i) => i.id)),
  }
}

type Tx = Prisma.TransactionClient

/**
 * Borra dentro de la transacción las facturas sin pagos (vuelve a comprobarlo ahí mismo) y cancela sus avisos
 * de WhatsApp en cola. Los cargos de equipo, promesas y proformas ligados quedan sueltos (no se borran).
 */
async function deleteUnpaid(tx: Tx, tenantId: string, ids: string[]) {
  const safe = (await tx.invoice.findMany({ where: { tenantId, id: { in: ids }, payments: { none: {} } }, select: { id: true, number: true } })).map((i) => i.id)
  if (!safe.length) return { deleted: 0, numbers: [] as string[], notices: 0 }
  const numbers = (await tx.invoice.findMany({ where: { id: { in: safe } }, select: { number: true } })).map((i) => i.number)
  const notices = await tx.waMessage.updateMany({
    where: { tenantId, status: 'QUEUED', refId: { in: safe } },
    data: { status: 'CANCELLED', error: 'La factura se eliminó', failedAt: new Date() },
  })
  const r = await tx.invoice.deleteMany({ where: { tenantId, id: { in: safe }, payments: { none: {} } } })
  return { deleted: r.count, numbers, notices: notices.count }
}

const TX = { timeout: 120_000, maxWait: 15_000 }

export async function deleteInvoices(user: { id: string }, tenant: Tenant, target: InvoiceTarget) {
  const rows = await selectedInvoices(tenant, target)
  const kept = rows.filter(hasPayments)
  const r = await prisma.$transaction(async (tx) => {
    const d = await deleteUnpaid(tx, tenant.id, rows.filter((i) => !hasPayments(i)).map((i) => i.id))
    await tx.auditLog.create({
      data: {
        tenantId: tenant.id,
        userId: user.id,
        action: 'invoice.bulk_delete',
        entity: 'Invoice',
        details: { selected: rows.length, deleted: d.deleted, keptWithPayments: kept.map((i) => i.number), numbers: d.numbers, cancelledNotices: d.notices } as Prisma.InputJsonValue,
      },
    })
    return d
  }, TX)
  return { ...r, selected: rows.length, keptWithPayments: kept.length, keptNames: kept.slice(0, 15).map((i) => `${i.number} (${customerName(i)})`) }
}

// ── Volver a generar en el mes correcto ─────────────────────────────────────

export type RegenerateOptions = {
  /** Mes que se factura, "AAAA-MM". */
  month: string
  /** Fecha límite de pago "AAAA-MM-DD". */
  dueDate: string
  /** Fecha de corte "AAAA-MM-DD" cuando `suspendMode` es 'date'. */
  suspendDate?: string | null
  /**
   * Corte: 'zone' = según la zona de cada cliente (día de corte de su zona desde la fecha límite); 'date' = la fecha
   * indicada; 'none' = sin corte (esas facturas nunca cortan el servicio). Por omisión: 'date' si hay fecha, si no 'none'.
   */
  suspendMode?: SuspendMode
  /** Monto: el de la factura elegida, o el precio actual de sus planes activos. */
  amount: 'same' | 'plan'
  /** Eliminar primero las facturas elegidas que no tienen pagos. */
  deleteSelected: boolean
  /** Pasar al nuevo mes las elegidas con pagos (conservan monto y pago). */
  moveWithPayments: boolean
  /** Avisar por WhatsApp de las facturas nuevas (automatización «Factura pendiente»). */
  notify: boolean
}

const day = (v: string, what: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error(`${what} inválida.`)
  return new Date(`${v}T00:00:00.000Z`)
}

export type SuspendMode = 'zone' | 'date' | 'none'

function readOptions(o: RegenerateOptions) {
  const range = monthRange(o.month)
  const due = day(o.dueDate, 'Fecha límite de pago')
  const mode: SuspendMode = o.suspendMode ?? (o.suspendDate ? 'date' : 'none')
  if (mode === 'date' && !o.suspendDate) throw new Error('Elige la fecha de corte.')
  const suspend = mode === 'date' ? day(o.suspendDate!, 'Fecha de corte') : null
  if (due < range.start) throw new Error('La fecha límite de pago no puede ser anterior al mes que se factura.')
  if (suspend && suspend < due) throw new Error('La fecha de corte no puede ser anterior a la fecha límite de pago.')
  return { range, due, suspend, mode }
}

/** Zonas de la empresa por id (para calcular la fecha de corte de cada cliente). */
async function zonesById(tx: Tx | typeof prisma, tenantId: string) {
  return new Map((await tx.zone.findMany({ where: { tenantId }, select: { id: true, name: true, suspendDay: true, suspendHour: true, suspendAfterInvoices: true, autoSuspend: true } })).map((z) => [z.id, z]))
}

/** Lo que haría la regeneración, sin escribir nada: sirve para la vista previa y para ejecutarla igual. */
async function planRegeneration(tx: Tx | typeof prisma, tenant: Tenant, rows: Selected[], o: RegenerateOptions) {
  const { range } = readOptions(o)
  const withPay = rows.filter(hasPayments)
  const unpaid = rows.filter((i) => !hasPayments(i))
  const toDelete = o.deleteSelected ? unpaid : []
  const toMove = o.moveWithPayments ? withPay : []
  const deleting = new Set(toDelete.map((i) => i.id))
  const moving = new Set(toMove.map((i) => i.id))

  // Un cliente por factura nueva, con el monto de su factura elegida (la mayor, si tenía duplicadas).
  const byCustomer = new Map<string, Selected>()
  // Las anuladas no cuentan para el monto mientras el cliente tenga otra elegida que no lo esté.
  const rank = (i: Selected) => (i.status === 'CANCELLED' ? 0 : 1)
  for (const i of rows) {
    const cur = byCustomer.get(i.customerId)
    if (!cur || rank(i) > rank(cur) || (rank(i) === rank(cur) && Number(i.amount) > Number(cur.amount))) byCustomer.set(i.customerId, i)
  }
  const customerIds = [...byCustomer.keys()]

  // Facturas que ya tienen en el mes destino (sin contar las que se van a borrar), más las que se mueven ahí.
  const existing = await tx.invoice.findMany({
    where: { tenantId: tenant.id, customerId: { in: customerIds }, status: { not: 'CANCELLED' }, ...invoiceMonthWhere(o.month, tenant.timezone) },
    select: { id: true, customerId: true },
  })
  const covered = new Set([...existing.filter((e) => !deleting.has(e.id)).map((e) => e.customerId), ...toMove.map((i) => i.customerId)])

  // Servicios activos: dan el precio del plan y, si es uno solo, el servicio al que se liga la factura.
  const services = await tx.service.findMany({
    where: { customerId: { in: customerIds }, isActive: true },
    select: { id: true, customerId: true, discount: true, plan: { select: { price: true } } },
  })

  const create: Array<{ customerId: string; amount: number; serviceId: string | null; zoneId: string | null; from: string }> = []
  const skipped: Array<{ name: string; reason: string }> = []
  for (const [customerId, inv] of byCustomer) {
    if (covered.has(customerId)) {
      skipped.push({ name: customerName(inv), reason: `ya tiene factura de ${range.label}` })
      continue
    }
    // Sin pagos y sin borrar la elegida, se crearía un duplicado del mismo cobro: no se genera.
    if (!o.deleteSelected && rows.some((r) => r.customerId === customerId && !hasPayments(r) && r.status !== 'CANCELLED')) {
      skipped.push({ name: customerName(inv), reason: 'conserva su factura elegida sin pagos (no se elimina)' })
      continue
    }
    const mine = rows.filter((r) => r.customerId === customerId)
    // Si alguna de sus elegidas tiene pagos y se queda donde está, esa ya es su cobro: otra sería cobrar dos veces.
    if (mine.some((r) => hasPayments(r) && !moving.has(r.id))) {
      skipped.push({ name: customerName(inv), reason: 'su factura elegida ya tiene pagos (no se pasó al nuevo mes)' })
      continue
    }
    // Si todas sus elegidas estaban anuladas, no se le cobraba: no se le genera una nueva.
    if (mine.every((r) => r.status === 'CANCELLED')) {
      skipped.push({ name: customerName(inv), reason: 'su factura elegida estaba anulada' })
      continue
    }
    if (inv.customer.status === 'CANCELLED') {
      skipped.push({ name: customerName(inv), reason: 'cliente retirado' })
      continue
    }
    const own = services.filter((s) => s.customerId === customerId)
    const amount = o.amount === 'same' ? Number(inv.amount) : own.reduce((s, x) => s + Math.max(0, Number(x.plan.price) - Number(x.discount)), 0)
    if (!(amount > 0)) {
      skipped.push({ name: customerName(inv), reason: 'sin plan activo con precio' })
      continue
    }
    create.push({ customerId, amount, serviceId: own.length === 1 ? own[0].id : null, zoneId: inv.customer.zoneId, from: inv.number })
  }
  return { range, toDelete, toMove, create, skipped, withPay }
}

export async function previewRegenerate(tenant: Tenant, target: InvoiceTarget, o: RegenerateOptions) {
  const rows = await selectedInvoices(tenant, target)
  const p = await planRegeneration(prisma, tenant, rows, o)
  return {
    selected: rows.length,
    customers: new Set(rows.map((r) => r.customerId)).size,
    delete: p.toDelete.length,
    move: p.toMove.length,
    withPaymentsKept: o.moveWithPayments ? 0 : p.withPay.length,
    create: p.create.length,
    createAmount: p.create.reduce((s, c) => s + c.amount, 0),
    skipped: p.skipped.length,
    skippedSample: p.skipped.slice(0, 12).map((s) => `${s.name}: ${s.reason}`),
    queuedNotices: await queuedNotices(tenant.id, p.toDelete.map((i) => i.id)),
    month: p.range.label,
  }
}

export async function regenerateInvoices(user: { id: string }, tenant: Tenant, target: InvoiceTarget, o: RegenerateOptions) {
  const { range, due, suspend, mode } = readOptions(o)
  const rows = await selectedInvoices(tenant, target)
  const description = `Servicio de internet ${range.label}`
  const zones = await zonesById(prisma, tenant.id)
  // Fecha de corte de cada factura nueva: la indicada, la de la zona del cliente o ninguna.
  const cutFor = (zoneId: string | null) => (mode === 'date' ? suspend : mode === 'zone' && zoneId && zones.get(zoneId) ? zoneSuspendDate(zones.get(zoneId)!, due) : null)
  return prisma.$transaction(async (tx) => {
    // 1) Las pagadas que se pidió mover: solo cambian concepto, periodo y fecha límite (monto y pagos intactos).
    let moved = 0
    if (o.moveWithPayments) {
      for (const i of rows.filter(hasPayments)) {
        // Si su servicio ya tiene otra factura con ese inicio de periodo, se mueve sin servicio para no chocar.
        const clash = i.serviceId ? await tx.invoice.findFirst({ where: { serviceId: i.serviceId, periodStart: range.start, id: { not: i.id } }, select: { id: true } }) : null
        await tx.invoice.update({
          where: { id: i.id },
          data: { description, periodStart: range.start, periodEnd: range.end, dueDate: due, ...(clash ? { serviceId: null } : {}) },
        })
        moved++
      }
    }
    // 2) Borrar las elegidas sin pagos.
    const d = o.deleteSelected ? await deleteUnpaid(tx, tenant.id, rows.filter((i) => !hasPayments(i)).map((i) => i.id)) : { deleted: 0, numbers: [], notices: 0 }
    // 3) Plan definitivo con el estado ya actualizado dentro de la transacción (evita duplicados).
    const p = await planRegeneration(tx, tenant, rows, o)
    const created: string[] = []
    for (const c of p.create) {
      const inv = await tx.invoice.create({
        data: {
          tenantId: tenant.id,
          customerId: c.customerId,
          serviceId: c.serviceId,
          zoneId: c.zoneId,
          number: await nextInvoiceNumber(tx, tenant.id),
          description,
          amount: c.amount,
          periodStart: range.start,
          periodEnd: range.end,
          dueDate: due,
          suspendDate: cutFor(c.zoneId),
          silent: !o.notify,
        },
        select: { number: true },
      })
      created.push(inv.number)
    }
    await tx.auditLog.create({
      data: {
        tenantId: tenant.id,
        userId: user.id,
        action: 'invoice.bulk_regenerate',
        entity: 'Invoice',
        details: {
          month: o.month,
          dueDate: o.dueDate,
          suspendMode: mode,
          suspendDate: o.suspendDate ?? null,
          amount: o.amount,
          notify: o.notify,
          selected: rows.length,
          moved,
          deleted: d.deleted,
          deletedNumbers: d.numbers,
          cancelledNotices: d.notices,
          created: created.length,
          createdNumbers: created,
          skipped: p.skipped.length,
        } as Prisma.InputJsonValue,
      },
    })
    return {
      month: range.label,
      moved,
      deleted: d.deleted,
      cancelledNotices: d.notices,
      created: created.length,
      createdAmount: p.create.reduce((s, c) => s + c.amount, 0),
      skipped: p.skipped.slice(0, 20).map((s) => `${s.name}: ${s.reason}`),
      skippedCount: p.skipped.length,
    }
  }, TX)
}

/** Meses con facturas (para el filtro), del más reciente al más antiguo. */
export async function invoiceMonths(tenant: Tenant) {
  const rows = await prisma.$queryRaw<Array<{ ym: string; n: bigint }>>`
    SELECT to_char(COALESCE("periodStart", ("issueDate" AT TIME ZONE 'UTC') AT TIME ZONE ${tenant.timezone}), 'YYYY-MM') AS ym, count(*) AS n
    FROM invoices WHERE "tenantId" = ${tenant.id} GROUP BY 1 ORDER BY 1 DESC LIMIT 36`
  return rows.map((r) => ({ ym: r.ym, label: monthRange(r.ym).label, count: Number(r.n) }))
}


// ── Cambiar fechas (límite de pago y corte) ─────────────────────────────────

export type DatesOptions = {
  /** Nueva fecha límite de pago "AAAA-MM-DD"; vacía = no cambiarla. */
  dueDate?: string | null
  /** Corte: 'keep' = no cambiarlo; 'zone' = según la zona de cada cliente; 'date' = la fecha indicada; 'none' = quitarlo. */
  suspend: 'keep' | SuspendMode
  suspendDate?: string | null
}

type DatesPlan = Array<{ id: string; number: string; customerId: string; name: string; due: Date; cut: Date | null }>

/** Calcula las fechas nuevas de las facturas sin pagar elegidas (las pagadas o anuladas no se tocan). */
async function planDates(tenant: Tenant, target: InvoiceTarget, o: DatesOptions) {
  const rows = await selectedInvoices(tenant, target)
  const newDue = o.dueDate ? day(o.dueDate, 'Fecha límite de pago') : null
  if (o.suspend === 'date' && !o.suspendDate) throw new Error('Elige la fecha de corte.')
  const fixedCut = o.suspend === 'date' ? day(o.suspendDate!, 'Fecha de corte') : null
  if (!newDue && o.suspend === 'keep') throw new Error('No hay nada que cambiar: elige una fecha límite o una opción de corte.')
  const open = rows.filter((i) => i.status === 'PENDING' || i.status === 'OVERDUE')
  const current = await prisma.invoice.findMany({ where: { id: { in: open.map((i) => i.id) } }, select: { id: true, dueDate: true, suspendDate: true } })
  const byId = new Map(current.map((c) => [c.id, c]))
  const zones = await zonesById(prisma, tenant.id)
  const noZone: string[] = []
  const plan: DatesPlan = open.map((i) => {
    const cur = byId.get(i.id)!
    const due = newDue ?? cur.dueDate
    let cut = cur.suspendDate
    if (o.suspend === 'none') cut = null
    else if (o.suspend === 'date') cut = fixedCut
    else if (o.suspend === 'zone') {
      const z = i.customer.zoneId ? zones.get(i.customer.zoneId) : undefined
      cut = z ? zoneSuspendDate(z, due) : null
      if (!z) noZone.push(customerName(i))
    }
    return { id: i.id, number: i.number, customerId: i.customerId, name: customerName(i), due, cut }
  })
  const bad = plan.find((p) => p.cut && p.cut < p.due)
  if (bad) throw new Error(`La fecha de corte no puede ser anterior a la fecha límite de pago (factura ${bad.number}).`)
  return { rows, plan, zones, noZone, excluded: rows.length - open.length }
}

/**
 * Clientes a los que el corte automático cortaría en el próximo minuto con estas fechas: activos, de una zona con
 * corte automático, no exentos, sin promesa de pago vigente y con su fecha de corte (y la hora de su zona) cumplida.
 */
async function immediateCuts(tenant: Tenant, plan: DatesPlan, zones: Awaited<ReturnType<typeof zonesById>>, now = new Date()) {
  const ids = [...new Set(plan.map((p) => p.customerId))]
  const local = localNow(tenant.timezone, now)
  const today = todayIn(tenant.timezone, now)
  const customers = await prisma.customer.findMany({
    where: { id: { in: ids }, status: 'ACTIVE', suspendExempt: false, zoneId: { not: null } },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      zoneId: true,
      paymentPromises: { where: { status: 'ACTIVE', promisedDate: { gte: today } }, select: { id: true } },
      invoices: { where: { status: { in: ['PENDING', 'OVERDUE'] } }, select: { id: true, status: true, suspendDate: true } },
    },
  })
  const changed = new Map(plan.map((p) => [p.id, p.cut]))
  const out: string[] = []
  for (const c of customers) {
    const z = zones.get(c.zoneId!)
    if (!z?.autoSuspend || c.paymentPromises.length) continue
    const invoices = c.invoices.map((i) => ({ status: i.status, suspendDate: changed.has(i.id) ? changed.get(i.id)! : i.suspendDate }))
    if (shouldSuspend(invoices, z.suspendHour, z.suspendAfterInvoices, local)) out.push(`${c.firstName} ${c.lastName}`.trim())
  }
  return out
}

export async function previewDates(tenant: Tenant, target: InvoiceTarget, o: DatesOptions) {
  const p = await planDates(tenant, target, o)
  const cuts = await immediateCuts(tenant, p.plan, p.zones)
  const withCut = p.plan.filter((x) => x.cut)
  const firstCut = withCut.map((x) => x.cut!.getTime()).sort((a, b) => a - b)[0]
  return {
    selected: p.rows.length,
    change: p.plan.length,
    excluded: p.excluded,
    withCut: withCut.length,
    withoutCut: p.plan.length - withCut.length,
    firstCut: firstCut ? new Date(firstCut).toISOString().slice(0, 10) : null,
    noZone: p.noZone.length,
    immediateCuts: cuts.length,
    immediateSample: cuts.slice(0, 12),
  }
}

/** Aplica las fechas (en una transacción) y lo deja en la auditoría. No corta a nadie: eso lo hace el corte automático. */
export async function changeDates(user: { id: string }, tenant: Tenant, target: InvoiceTarget, o: DatesOptions, opts: { acceptImmediateCuts: boolean }) {
  const p = await planDates(tenant, target, o)
  const cuts = await immediateCuts(tenant, p.plan, p.zones)
  if (cuts.length && !opts.acceptImmediateCuts) throw new Error(`Con estas fechas se cortaría enseguida a ${cuts.length} cliente(s). Confírmalo para continuar.`)
  const today = todayIn(tenant.timezone)
  await prisma.$transaction(async (tx) => {
    for (const x of p.plan) {
      await tx.invoice.updateMany({
        where: { id: x.id, status: { in: ['PENDING', 'OVERDUE'] } },
        // Si la nueva fecha límite todavía no llegó, una vencida vuelve a «pendiente».
        data: { dueDate: x.due, suspendDate: x.cut, ...(x.due >= today ? { status: 'PENDING' } : {}) },
      })
    }
    await tx.auditLog.create({
      data: {
        tenantId: tenant.id,
        userId: user.id,
        action: 'invoice.bulk_dates',
        entity: 'Invoice',
        details: { ...o, changed: p.plan.length, excluded: p.excluded, immediateCuts: cuts.length, numbers: p.plan.map((x) => x.number) } as Prisma.InputJsonValue,
      },
    })
  }, TX)
  return { changed: p.plan.length, excluded: p.excluded, immediateCuts: cuts.length, noZone: p.noZone.length }
}
