import { prisma } from '@/lib/prisma'
import { normalizePhone } from '@/lib/whatsapp'
import { validAddress } from './rules'

/** Teléfono del cliente en formato internacional, o null si no sirve para WhatsApp. */
export function customerAddress(c: { phone: string; phone2?: string | null }, country: string) {
  for (const p of [c.phone, c.phone2]) {
    const a = p?.trim() ? normalizePhone(p, country) : ''
    // Los números locales deben llevar código de país: si no, se escribiría a otra persona.
    const local = country === 'DO' && a.length === 10
    if (!local && validAddress(a)) return a
  }
  return null
}

/** Cliente de la empresa al que pertenece un teléfono (principal o secundario). */
export async function customerByAddress(tenantId: string, address: string) {
  if (!validAddress(address)) return null
  const tail = address.slice(-8)
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { country: true } })
  const rows = await prisma.$queryRaw<Array<{ id: string; phone: string; phone2: string | null; firstName: string; lastName: string }>>`
    SELECT id, phone, phone2, "firstName", "lastName" FROM customers
    WHERE "tenantId" = ${tenantId} AND (right(regexp_replace(phone, '\\D', '', 'g'), 8) = ${tail} OR right(regexp_replace(coalesce(phone2, ''), '\\D', '', 'g'), 8) = ${tail})
    ORDER BY (status = 'CANCELLED'), "createdAt"`
  const same = (p: string | null) => !!p && normalizePhone(p, tenant.country) === address
  return rows.find((r) => same(r.phone) || same(r.phone2)) ?? null
}

/** ¿El cliente o el número pidieron no recibir mensajes? */
export async function isOptedOut(tenantId: string, address: string, customerId: string | null) {
  return (await prisma.waOptOut.count({ where: { tenantId, OR: [{ address }, ...(customerId ? [{ customerId }] : [])] } })) > 0
}

export async function optOut(params: { tenantId: string; address: string; customerId: string | null; source: 'MANUAL' | 'KEYWORD'; reason?: string }) {
  const { tenantId, address, customerId } = params
  await prisma.waOptOut.upsert({
    where: { tenantId_address: { tenantId, address } },
    update: { customerId },
    create: params,
  })
  // Lo que ya estaba en cola para ese cliente tampoco sale.
  const r = await prisma.waMessage.updateMany({
    where: { tenantId, status: 'QUEUED', OR: [{ conversation: { address } }, ...(customerId ? [{ customerId }] : [])] },
    data: { status: 'CANCELLED', error: 'El cliente no desea recibir mensajes', failedAt: new Date() },
  })
  return r.count
}
