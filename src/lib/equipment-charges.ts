import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { refreshInvoiceStatus } from '@/lib/billing'

type Tx = Prisma.TransactionClient

const OPEN = { in: ['PENDING', 'OVERDUE'] as Array<'PENDING' | 'OVERDUE'> }

/** Bloquea la factura (para que un pago, una anulación u otro cargo no se crucen) y la devuelve. */
async function lockInvoice(tx: Tx, id: string, tenantId: string) {
  await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`
  const invoice = await tx.invoice.findFirst({ where: { id, tenantId } })
  if (!invoice) throw new Error('La factura no existe.')
  return invoice
}

/** Suma el pendiente por cambio de equipo al total de una factura abierta del mismo cliente. */
export async function addChargeToInvoice(tenantId: string, chargeId: string, invoiceId: string) {
  return prisma.$transaction(async (tx) => {
    const invoice = await lockInvoice(tx, invoiceId, tenantId)
    if (invoice.status !== 'PENDING' && invoice.status !== 'OVERDUE') throw new Error('Solo se puede agregar a una factura sin pagar.')
    const charge = await tx.equipmentCharge.findFirst({ where: { id: chargeId, tenantId } })
    if (!charge) throw new Error('El pendiente no existe.')
    if (charge.customerId !== invoice.customerId) throw new Error('La factura es de otro cliente.')
    // Condicionado al estado: con dos clics a la vez solo uno lo suma.
    const taken = await tx.equipmentCharge.updateMany({
      where: { id: chargeId, status: 'PENDING' },
      data: { status: 'INVOICED', invoiceId, resolvedAt: new Date() },
    })
    if (taken.count === 0) throw new Error('Este pendiente ya se agregó a una factura o se canceló.')
    await tx.invoice.update({ where: { id: invoiceId }, data: { amount: { increment: charge.amount } } })
    await refreshInvoiceStatus(tx, invoiceId)
    return { charge, invoice }
  })
}

/** Quita el cargo de la factura: vuelve a quedar como pendiente. */
export async function removeChargeFromInvoice(tenantId: string, chargeId: string) {
  return prisma.$transaction(async (tx) => {
    const found = await tx.equipmentCharge.findFirst({ where: { id: chargeId, tenantId, status: 'INVOICED' } })
    if (!found?.invoiceId) throw new Error('El pendiente no está en ninguna factura.')
    const invoice = await lockInvoice(tx, found.invoiceId, tenantId)
    if (invoice.status !== 'PENDING' && invoice.status !== 'OVERDUE') throw new Error('La factura ya está pagada o anulada: no se puede quitar.')
    // También cuentan los pagos por revisar: si se aprueban después, no pueden superar el total.
    const paid = await tx.payment.aggregate({ where: { invoiceId: invoice.id, status: { in: ['APPROVED', 'PENDING'] } }, _sum: { amount: true } })
    const left = invoice.amount.minus(found.amount)
    if (left.lte(0) || left.lt(paid._sum.amount ?? 0)) throw new Error('No se puede quitar: lo pagado (o por revisar) ya cubre parte de este cargo.')
    const released = await tx.equipmentCharge.updateMany({
      where: { id: chargeId, status: 'INVOICED', invoiceId: invoice.id },
      data: { status: 'PENDING', invoiceId: null, resolvedAt: null },
    })
    if (released.count === 0) throw new Error('El pendiente ya se quitó de la factura.')
    await tx.invoice.update({ where: { id: invoice.id }, data: { amount: left } })
    await refreshInvoiceStatus(tx, invoice.id)
    return { charge: found, invoice }
  })
}

/**
 * Anula una factura sin pagos. Sus cargos por cambio de equipo vuelven a quedar pendientes
 * (para no perderlos) y el total de la factura anulada queda sin ellos.
 */
export async function cancelInvoiceAndRelease(tenantId: string, invoiceId: string) {
  return prisma.$transaction(async (tx) => {
    const invoice = await lockInvoice(tx, invoiceId, tenantId)
    if (invoice.status === 'CANCELLED') throw new Error('La factura ya está anulada.')
    const paid = await tx.payment.count({ where: { invoiceId, status: 'APPROVED' } })
    if (paid > 0) throw new Error('La factura tiene pagos aprobados. Rechaza o revisa los pagos antes de anularla.')
    const charges = await tx.equipmentCharge.aggregate({ where: { invoiceId, status: 'INVOICED' }, _sum: { amount: true }, _count: true })
    await tx.invoice.update({
      where: { id: invoiceId },
      data: { status: 'CANCELLED', ...(charges._sum.amount ? { amount: { decrement: charges._sum.amount } } : {}) },
    })
    await tx.equipmentCharge.updateMany({ where: { invoiceId, status: 'INVOICED' }, data: { status: 'PENDING', invoiceId: null, resolvedAt: null } })
    return charges._count
  })
}

/** Pendientes por cambio de equipo de un cliente y sus facturas sin pagar (a las que se pueden sumar). */
export async function pendingChargesFor(tenantId: string, customerId: string) {
  const [charges, invoices] = await Promise.all([
    prisma.equipmentCharge.findMany({ where: { tenantId, customerId, status: 'PENDING' }, orderBy: { changedAt: 'asc' } }),
    prisma.invoice.findMany({ where: { tenantId, customerId, status: OPEN }, orderBy: { issueDate: 'desc' }, select: { id: true, number: true } }),
  ])
  return { charges, invoices }
}
