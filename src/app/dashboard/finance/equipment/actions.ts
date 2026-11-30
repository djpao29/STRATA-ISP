'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { requireActionUser } from '@/lib/session'
import { audit } from '@/lib/audit'
import { formToObject, money, toActionError, type ActionState } from '@/lib/actions'
import { dateInput } from '@/lib/payments'
import { todayIn } from '@/lib/dates'
import { addChargeToInvoice, removeChargeFromInvoice } from '@/lib/equipment-charges'

function refresh(customerId: string, invoiceId?: string | null) {
  revalidatePath('/dashboard/finance/equipment')
  revalidatePath('/dashboard/billing')
  revalidatePath(`/dashboard/customers/${customerId}`)
  if (invoiceId) revalidatePath(`/dashboard/billing/${invoiceId}`)
}

export async function createEquipmentCharge(_: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser('finance')
    const data = z
      .object({
        customerId: z.string({ required_error: 'Elige el cliente' }),
        equipment: z.string({ required_error: 'Obligatorio' }).max(120),
        cost: z.coerce.number().positive('Debe ser mayor que 0').max(1_000_000).optional(),
        amount: money,
        changedAt: dateInput,
        notes: z.string().max(500).optional(),
      })
      .parse(formToObject(formData))
    if (data.changedAt > todayIn(user.tenant.timezone)) {
      return { error: 'Revisa los campos marcados.', fieldErrors: { changedAt: ['No puede ser una fecha futura'] } }
    }
    const customer = await prisma.customer.findFirst({ where: { id: data.customerId, tenantId: user.tenantId }, select: { id: true } })
    if (!customer) throw new Error('El cliente no existe.')
    const charge = await prisma.equipmentCharge.create({ data: { ...data, tenantId: user.tenantId, createdById: user.id } })
    await audit({
      tenantId: user.tenantId,
      userId: user.id,
      action: 'equipment_charge.create',
      entity: 'Customer',
      entityId: customer.id,
      details: { chargeId: charge.id, equipment: data.equipment, amount: data.amount },
    })
    refresh(customer.id)
    return { ok: true, message: 'Pendiente anotado. Te lo recordará al facturar o cobrar a este cliente.' }
  } catch (error) {
    return toActionError(error)
  }
}

export async function addEquipmentCharge(_: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser('finance')
    const { id, invoiceId } = z.object({ id: z.string(), invoiceId: z.string() }).parse(formToObject(formData))
    const { charge, invoice } = await addChargeToInvoice(user.tenantId, id, invoiceId)
    await audit({
      tenantId: user.tenantId,
      userId: user.id,
      action: 'equipment_charge.invoice',
      entity: 'Customer',
      entityId: charge.customerId,
      details: { chargeId: id, invoice: invoice.number, amount: charge.amount.toString() },
    })
    refresh(charge.customerId, invoiceId)
    return { ok: true, message: `Agregado a la factura ${invoice.number}` }
  } catch (error) {
    return toActionError(error)
  }
}

export async function removeEquipmentCharge(_: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser('finance')
    const id = z.string().parse(formData.get('id'))
    const { charge, invoice } = await removeChargeFromInvoice(user.tenantId, id)
    await audit({
      tenantId: user.tenantId,
      userId: user.id,
      action: 'equipment_charge.remove',
      entity: 'Customer',
      entityId: charge.customerId,
      details: { chargeId: id, invoice: invoice.number },
    })
    refresh(charge.customerId, invoice.id)
    return { ok: true, message: `Quitado de la factura ${invoice.number}: vuelve a estar pendiente` }
  } catch (error) {
    return toActionError(error)
  }
}

export async function cancelEquipmentCharge(_: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser('finance')
    const id = z.string().parse(formData.get('id'))
    const charge = await prisma.equipmentCharge.findFirst({ where: { id, tenantId: user.tenantId } })
    if (!charge) throw new Error('El pendiente no existe.')
    const r = await prisma.equipmentCharge.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'CANCELLED', resolvedAt: new Date() } })
    if (r.count === 0) throw new Error('Este pendiente ya se agregó a una factura o se canceló.')
    await audit({
      tenantId: user.tenantId,
      userId: user.id,
      action: 'equipment_charge.cancel',
      entity: 'Customer',
      entityId: charge.customerId,
      details: { chargeId: id },
    })
    refresh(charge.customerId)
    return { ok: true, message: 'Pendiente cancelado' }
  } catch (error) {
    return toActionError(error)
  }
}
