import type { CustomerStatus } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { audit } from '@/lib/audit'
import { processSoon, reconnectCustomer, suspendCustomer } from '@/lib/zones/network'

export const STATUS_WORD: Record<CustomerStatus, string> = { ACTIVE: 'activo', SUSPENDED: 'suspendido', CANCELLED: 'cancelado', PENDING: 'pendiente' }

/**
 * Cambia el estado de un cliente y lo aplica en el router: suspender o retirar corta sus servicios,
 * activar a un suspendido o retirado los reconecta. Devuelve cuántos servicios se enviaron al router.
 */
export async function applyCustomerStatus(
  user: { id: string; tenantId: string },
  customer: { id: string; status: CustomerStatus },
  status: CustomerStatus
) {
  const reason = `Cambio manual a ${STATUS_WORD[status]}`
  let queued = 0
  if (status === 'SUSPENDED' || status === 'CANCELLED') {
    const r = await suspendCustomer(customer.id, 'MANUAL', reason, user.id)
    if (status === 'CANCELLED') await prisma.customer.update({ where: { id: customer.id }, data: { status: 'CANCELLED' } })
    queued = r?.queued ?? 0
  } else if (status === 'ACTIVE' && (customer.status === 'SUSPENDED' || customer.status === 'CANCELLED')) {
    const r = await reconnectCustomer(customer.id, 'MANUAL', reason, user.id)
    queued = r?.queued ?? 0
  } else {
    await prisma.customer.update({ where: { id: customer.id }, data: { status } })
  }
  await audit({ tenantId: user.tenantId, userId: user.id, action: 'customer.status', entity: 'Customer', entityId: customer.id, details: { status } })
  processSoon(customer.id)
  return { queued }
}
