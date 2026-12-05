'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { requireActionUser } from '@/lib/session'
import { audit } from '@/lib/audit'
import { toActionError } from '@/lib/actions'
import { nextInvoiceNumber } from '@/lib/billing'
import { customerWhere, readCustomerFilters } from '@/lib/customer-list'
import { applyCustomerStatus } from '@/lib/customer-status'
import { connectionFor } from '@/lib/mikrotik/connection'
import { rosGet, rosRequest, RouterOSError } from '@/lib/mikrotik/client'
import { removeServiceFromRouter } from '@/lib/mikrotik/remove-service'
import { can } from '@/lib/permissions'
import { invoiceMonthWhere, monthRange } from '@/lib/invoice-bulk'
import { zoneSuspendDate } from '@/lib/zones/cycle'

/** Tope por acción masiva, para que una sola corrida no se alargue demasiado. */
const MAX_BULK = 1000

/** Los clientes elegidos: una lista de ids, o «todos los del filtro» (la consulta de la lista, sin la página). */
export type BulkTarget = { ids?: string[]; filter?: string }
export type BulkResult = { ok: boolean; message?: string; error?: string; errors?: string[] }

async function resolve(tenantId: string, target: BulkTarget) {
  const t = z.object({ ids: z.array(z.string().max(64)).max(MAX_BULK).optional(), filter: z.string().max(2000).optional() }).parse(target)
  let where
  if (t.filter !== undefined) {
    const sp = Object.fromEntries(new URLSearchParams(t.filter))
    where = customerWhere(tenantId, readCustomerFilters(sp))
  } else if (t.ids?.length) {
    where = { tenantId, id: { in: t.ids } }
  } else {
    throw new Error('Selecciona al menos un cliente.')
  }
  const total = await prisma.customer.count({ where })
  if (total > MAX_BULK) throw new Error(`Son ${total} clientes: el máximo por acción es ${MAX_BULK}. Filtra la lista para elegir menos.`)
  const customers = await prisma.customer.findMany({ where, select: { id: true, status: true, firstName: true, lastName: true } })
  if (!customers.length) throw new Error('Ninguno de los clientes elegidos existe ya.')
  return customers
}

const name = (c: { firstName: string; lastName: string }) => `${c.firstName} ${c.lastName}`.trim()

const done = () => {
  revalidatePath('/dashboard/customers')
}

/** Activar, desactivar (suspender) o retirar. Se aplica en el router como el botón de cada cliente. */
export async function bulkStatus(target: BulkTarget, status: 'ACTIVE' | 'SUSPENDED' | 'CANCELLED'): Promise<BulkResult> {
  try {
    const user = await requireActionUser('customersWrite')
    z.enum(['ACTIVE', 'SUSPENDED', 'CANCELLED']).parse(status)
    const customers = await resolve(user.tenantId, target)
    // Solo los que cambian: activar a quien no está activo, suspender a los activos, retirar a quien no está retirado.
    const todo = customers.filter((c) => (status === 'ACTIVE' ? c.status !== 'ACTIVE' : status === 'SUSPENDED' ? c.status === 'ACTIVE' : c.status !== 'CANCELLED'))
    let changed = 0
    let queued = 0
    const errors: string[] = []
    for (const c of todo) {
      try {
        queued += (await applyCustomerStatus(user, c, status)).queued
        changed++
      } catch (e) {
        errors.push(`${name(c)}: ${e instanceof Error ? e.message : 'error'}`)
      }
    }
    done()
    const verb = status === 'ACTIVE' ? 'activado(s)' : status === 'SUSPENDED' ? 'desactivado(s)' : 'retirado(s)'
    const skipped = customers.length - todo.length
    return {
      ok: errors.length === 0,
      message:
        `${changed} cliente(s) ${verb}` +
        (queued ? `; ${queued} servicio(s) enviados al router` : '') +
        (skipped ? `; ${skipped} ya estaban así` : '') +
        (errors.length ? `; ${errors.length} con error` : '') +
        '.',
      errors: errors.slice(0, 20),
    }
  } catch (e) {
    return { ok: false, error: toActionError(e).error }
  }
}

const invoiceInput = z.object({
  /** Mes que se factura (AAAA-MM): queda como periodo de la factura y evita facturar dos veces el mismo mes. */
  month: z.string({ required_error: 'Elige el mes que se factura' }).regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Elige el mes que se factura'),
  description: z.string().trim().min(1, 'Escribe la descripción').max(300),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida'),
  mode: z.enum(['plan', 'fixed']),
  amount: z.coerce.number().positive('El monto debe ser mayor que 0').max(1_000_000).optional(),
  /** Corte: según la zona de cada cliente (por defecto), una fecha, o ninguno. */
  suspend: z.enum(['zone', 'date', 'none']).default('zone'),
  suspendDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha de corte inválida').nullable().optional(),
})

/**
 * Una factura por cliente: con el precio de sus planes activos (suma) o con un monto fijo.
 * Los clientes sin planes con precio quedan fuera y se informa.
 */
export async function bulkInvoice(target: BulkTarget, input: z.input<typeof invoiceInput>): Promise<BulkResult> {
  try {
    const user = await requireActionUser('billing')
    const d = invoiceInput.parse(input)
    if (d.mode === 'fixed' && !d.amount) throw new Error('Escribe el monto de la factura.')
    const customers = await resolve(user.tenantId, target)
    const services = await prisma.service.findMany({
      where: { customerId: { in: customers.map((c) => c.id) }, isActive: true },
      select: { customerId: true, plan: { select: { price: true } } },
    })
    const dueDate = new Date(`${d.dueDate}T00:00:00.000Z`)
    if (d.suspend === 'date' && !d.suspendDate) throw new Error('Elige la fecha de corte.')
    const fixedCut = d.suspend === 'date' ? new Date(`${d.suspendDate}T00:00:00.000Z`) : null
    if (fixedCut && fixedCut < dueDate) throw new Error('La fecha de corte no puede ser anterior a la fecha límite de pago.')
    const zoneOf = new Map(
      (await prisma.customer.findMany({ where: { id: { in: customers.map((c) => c.id) } }, select: { id: true, zone: { select: { suspendDay: true } } } })).map((c) => [c.id, c.zone])
    )
    const cutFor = (customerId: string) => {
      if (d.suspend === 'date') return fixedCut
      const z = d.suspend === 'zone' ? zoneOf.get(customerId) : null
      return z ? zoneSuspendDate(z, dueDate) : null
    }
    const range = monthRange(d.month)
    if (dueDate < range.start) throw new Error('La fecha de vencimiento no puede ser anterior al mes que se factura.')
    const tz = user.tenant.timezone
    const already = new Set(
      (
        await prisma.invoice.findMany({
          where: { tenantId: user.tenantId, customerId: { in: customers.map((c) => c.id) }, status: { not: 'CANCELLED' }, ...invoiceMonthWhere(d.month, tz) },
          select: { customerId: true },
        })
      ).map((i) => i.customerId)
    )
    const duplicated: string[] = []
    let created = 0
    let total = 0
    const skipped: string[] = []
    const errors: string[] = []
    for (const c of customers) {
      if (already.has(c.id)) {
        duplicated.push(name(c))
        continue
      }
      const amount = d.mode === 'fixed' ? d.amount! : services.filter((s) => s.customerId === c.id).reduce((a, s) => a + Number(s.plan.price), 0)
      if (!(amount > 0)) {
        skipped.push(name(c))
        continue
      }
      try {
        const inv = await prisma.$transaction(async (tx) =>
          tx.invoice.create({
            data: { customerId: c.id, tenantId: user.tenantId, description: d.description, amount, dueDate, suspendDate: cutFor(c.id), periodStart: range.start, periodEnd: range.end, number: await nextInvoiceNumber(tx, user.tenantId) },
          })
        )
        await audit({ tenantId: user.tenantId, userId: user.id, action: 'invoice.create', entity: 'Invoice', entityId: inv.id, details: { number: inv.number, bulk: true } })
        created++
        total += amount
      } catch (e) {
        errors.push(`${name(c)}: ${e instanceof Error ? e.message : 'error'}`)
      }
    }
    done()
    revalidatePath('/dashboard/billing')
    return {
      ok: errors.length === 0,
      message:
        `${created} factura(s) creada(s) por ${total.toLocaleString('es-DO', { minimumFractionDigits: 2 })} en total` +
        (duplicated.length ? `; ${duplicated.length} ya tenían factura de ${range.label} y no se les creó otra` : '') +
        (skipped.length ? `; ${skipped.length} sin factura porque no tienen plan activo con precio` : '') +
        (errors.length ? `; ${errors.length} con error` : '') +
        '.',
      errors: [
        ...errors,
        ...(duplicated.length ? [`Ya facturados en ${range.label}: ${duplicated.slice(0, 15).join(', ')}${duplicated.length > 15 ? '…' : ''}`] : []),
        ...(skipped.length ? [`Sin plan con precio: ${skipped.slice(0, 15).join(', ')}${skipped.length > 15 ? '…' : ''}`] : [])].slice(0, 20),
    }
  } catch (e) {
    return { ok: false, error: toActionError(e).error }
  }
}

/** Cambia de zona. Las facturas ya emitidas no cambian: la nueva zona factura desde su próximo ciclo. */
export async function bulkZone(target: BulkTarget, zoneId: string): Promise<BulkResult> {
  try {
    const user = await requireActionUser('customersWrite')
    const zone = await prisma.zone.findFirst({ where: { id: z.string().parse(zoneId), tenantId: user.tenantId } })
    if (!zone) throw new Error('Elige la zona.')
    const customers = await resolve(user.tenantId, target)
    const moving = await prisma.customer.findMany({ where: { id: { in: customers.map((c) => c.id) }, NOT: { zoneId: zone.id } }, select: { id: true, zoneId: true } })
    await prisma.customer.updateMany({ where: { id: { in: moving.map((c) => c.id) } }, data: { zoneId: zone.id } })
    for (const c of moving) {
      await audit({ tenantId: user.tenantId, userId: user.id, action: 'customer.zone', entity: 'Customer', entityId: c.id, details: { fromId: c.zoneId, toId: zone.id, toName: zone.name, bulk: true } })
    }
    done()
    return { ok: true, message: `${moving.length} cliente(s) movido(s) a ${zone.name}${customers.length - moving.length ? `; ${customers.length - moving.length} ya estaban ahí` : ''}.` }
  } catch (e) {
    return { ok: false, error: toActionError(e).error }
  }
}

export type DeleteOptions = {
  /** Borrar también su usuario PPPoE o su cola simple en el MikroTik. */
  router: boolean
  /** Borrar aunque tenga facturas, pagos o cargos (se borran con él). Solo administradores. */
  withBilling: boolean
}

/**
 * Elimina clientes. Sin `withBilling`, solo los que no tienen facturas, pagos ni cargos pendientes.
 * Con `router`, primero se borra del MikroTik y se confirma; si el router falla, ese cliente no se
 * elimina del panel (para no dejar en el router algo que ya nadie ve).
 */
export async function bulkDelete(target: BulkTarget, opts: DeleteOptions = { router: false, withBilling: false }): Promise<BulkResult> {
  try {
    const user = await requireActionUser('customersWrite')
    const o = z.object({ router: z.boolean(), withBilling: z.boolean() }).parse(opts)
    if (o.withBilling && !can(user.role, 'settings')) throw new Error('Solo un administrador puede eliminar clientes con facturas o pagos.')
    const customers = await resolve(user.tenantId, target)
    const ids = customers.map((c) => c.id)
    const [inv, pay, charges] = await Promise.all([
      prisma.invoice.groupBy({ by: ['customerId'], where: { customerId: { in: ids } } }),
      prisma.payment.groupBy({ by: ['customerId'], where: { customerId: { in: ids } } }),
      prisma.equipmentCharge.groupBy({ by: ['customerId'], where: { customerId: { in: ids }, status: 'PENDING' } }),
    ])
    const blocked = o.withBilling ? new Set<string>() : new Set([...inv, ...pay, ...charges].map((r) => r.customerId))
    const removable = customers.filter((c) => !blocked.has(c.id))
    const errors: string[] = []
    const routerNotes: string[] = []
    let deleted = 0
    let billing = { invoices: 0, payments: 0 }
    for (const c of removable) {
      try {
        if (o.router) {
          const services = await prisma.service.findMany({ where: { customerId: c.id }, include: { router: true } })
          for (const s of services) {
            if (!s.router || s.router.type !== 'MIKROTIK') continue
            try {
              routerNotes.push(...(await removeServiceFromRouter(s, s.router)).map((d) => `${name(c)}: ${d} en ${s.router!.name}`))
            } catch (e) {
              throw new Error(`no se pudo borrar en ${s.router.name} (${e instanceof Error ? e.message : 'error'}); no se eliminó del panel`)
            }
          }
        }
        const r = await prisma.$transaction(async (tx) => {
          await tx.ticket.deleteMany({ where: { customerId: c.id } })
          const p = o.withBilling ? await tx.payment.deleteMany({ where: { customerId: c.id } }) : { count: 0 }
          const i = o.withBilling ? await tx.invoice.deleteMany({ where: { customerId: c.id } }) : { count: 0 }
          await tx.customer.delete({ where: { id: c.id } })
          return { invoices: i.count, payments: p.count }
        })
        billing = { invoices: billing.invoices + r.invoices, payments: billing.payments + r.payments }
        await audit({
          tenantId: user.tenantId,
          userId: user.id,
          action: 'customer.delete',
          entity: 'Customer',
          entityId: c.id,
          details: { name: name(c), bulk: true, fromRouter: o.router, invoicesDeleted: r.invoices, paymentsDeleted: r.payments },
        })
        deleted++
      } catch (e) {
        errors.push(`${name(c)}: ${e instanceof Error ? e.message.split('\n')[0] : 'error'}`)
      }
    }
    done()
    revalidatePath('/dashboard/billing')
    const kept = customers.filter((c) => blocked.has(c.id))
    return {
      ok: errors.length === 0,
      message:
        `${deleted} cliente(s) eliminado(s)` +
        (o.router ? ' del panel y del MikroTik' : ' del panel') +
        (billing.invoices || billing.payments ? `, con ${billing.invoices} factura(s) y ${billing.payments} pago(s)` : '') +
        (kept.length ? `; ${kept.length} no se eliminaron porque tienen facturas, pagos o cargos (marca «borrar también sus facturas y pagos» o retíralos)` : '') +
        (errors.length ? `; ${errors.length} con error` : '') +
        '.',
      errors: [
        ...errors,
        ...(kept.length ? [`Con facturas o pagos: ${kept.slice(0, 15).map(name).join(', ')}${kept.length > 15 ? '…' : ''}`] : []),
        ...routerNotes.slice(0, 10),
      ].slice(0, 25),
    }
  } catch (e) {
    return { ok: false, error: toActionError(e).error }
  }
}

type PingRow = { host?: string; sent?: string; received?: string; 'packet-loss'?: string; 'avg-rtt'?: string; time?: string; status?: string }

/**
 * Ping al cliente desde su propio MikroTik (por la API, solo lectura): a la IP fija del servicio o, si es
 * PPPoE, a la IP de su sesión activa.
 */
export async function pingCustomer(customerId: string): Promise<BulkResult> {
  try {
    const user = await requireActionUser('monitoring')
    const services = await prisma.service.findMany({
      where: { customerId: z.string().parse(customerId), tenantId: user.tenantId, isActive: true },
      include: { router: true, plan: { select: { name: true } } },
    })
    if (!services.length) throw new Error('El cliente no tiene servicios activos.')
    const lines: string[] = []
    for (const s of services) {
      if (!s.router || s.router.type !== 'MIKROTIK') {
        lines.push(`${s.plan.name}: sin router MikroTik asignado.`)
        continue
      }
      const conn = connectionFor(s.router, 15)
      try {
        let ip = s.ipAddress
        if (s.mode === 'PPPoE' && s.pppoeUser) {
          const active = await rosGet<Array<{ address?: string }>>(conn, '/ppp/active', ['address'], { name: s.pppoeUser })
          if (!active.length) {
            lines.push(`${s.plan.name} (${s.pppoeUser}): no está conectado ahora en ${s.router.name}.`)
            continue
          }
          ip = active[0].address || ip
        }
        if (!ip) {
          lines.push(`${s.plan.name}: no tiene IP para hacer ping.`)
          continue
        }
        const rows = await rosRequest<PingRow[]>(conn, 'POST', '/ping', { body: { address: ip, count: '4' } })
        const last = [...rows].reverse().find((r) => r.sent !== undefined) ?? {}
        const sent = Number(last.sent ?? rows.length)
        const received = Number(last.received ?? rows.filter((r) => r.time).length)
        lines.push(
          received > 0
            ? `${ip} responde desde ${s.router.name}: ${received}/${sent} paquetes, promedio ${last['avg-rtt'] ?? '—'}.`
            : `${ip} no responde desde ${s.router.name} (0/${sent} paquetes).`
        )
      } catch (e) {
        lines.push(`${s.router.name}: ${e instanceof RouterOSError ? e.message : 'no se pudo hacer ping'}.`)
      }
    }
    return { ok: true, message: lines.join(' ') }
  } catch (e) {
    return { ok: false, error: toActionError(e).error }
  }
}
