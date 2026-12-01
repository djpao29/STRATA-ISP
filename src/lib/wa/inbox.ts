import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { customerByAddress, optOut } from './contacts'
import { ackFailure, isOptOut, STATUS_RANK } from './rules'
import { registerFailure } from './queue'
import { getSettings, logEvent } from './state'

export type Incoming = {
  waId: string
  /** Teléfono internacional, o "lid:…" si WhatsApp no lo muestra. */
  address: string
  /** Identificador oculto del mismo contacto, si se conoce (para unir conversaciones). */
  lid?: string
  fromMe: boolean
  body: string
  name?: string | null
  at: Date
}

/** Guarda un mensaje recibido (o escrito desde el teléfono). Repetirlo no lo duplica. */
export async function saveIncoming(tenantId: string, m: Incoming) {
  if (await prisma.waMessage.count({ where: { tenantId, waId: m.waId } })) return false
  const settings = await getSettings(tenantId)
  const customer = await customerByAddress(tenantId, m.address)
  if (!customer && !settings.storeUnknown) return false

  // WhatsApp reveló el teléfono de alguien que antes era anónimo: su conversación pasa a ese número.
  if (m.lid && m.address !== m.lid) {
    const exists = await prisma.waConversation.count({ where: { tenantId, address: m.address } })
    if (!exists) await prisma.waConversation.updateMany({ where: { tenantId, address: m.lid }, data: { address: m.address } })
  }
  const name = customer ? `${customer.firstName} ${customer.lastName}` : m.fromMe ? null : m.name?.slice(0, 120) || null
  try {
    await prisma.$transaction(async (tx) => {
      const c = await tx.waConversation.upsert({
        where: { tenantId_address: { tenantId, address: m.address } },
        update: { ...(name ? { name } : {}), ...(customer ? { customerId: customer.id } : {}) },
        create: { tenantId, address: m.address, name, customerId: customer?.id, lastAt: m.at },
      })
      await tx.waMessage.create({
        data: {
          tenantId,
          conversationId: c.id,
          customerId: customer?.id ?? c.customerId,
          kind: m.fromMe ? 'PHONE' : 'INBOUND',
          status: m.fromMe ? 'SENT' : 'RECEIVED',
          body: m.body.slice(0, 8000),
          waId: m.waId,
          createdAt: m.at,
          scheduledAt: m.at,
          sentAt: m.fromMe ? m.at : null,
        },
      })
      await tx.waConversation.update({
        where: { id: c.id },
        data: {
          ...(m.at >= c.lastAt || !c.lastText ? { lastText: m.body.slice(0, 200), lastAt: m.at } : {}),
          ...(m.fromMe ? {} : { unread: { increment: 1 }, ...(!c.lastInboundAt || m.at > c.lastInboundAt ? { lastInboundAt: m.at } : {}) }),
        },
      })
    })
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return false // llegó dos veces
    throw e
  }
  if (!m.fromMe && isOptOut(m.body, settings.optOutKeywords)) {
    const cancelled = await optOut({ tenantId, address: m.address, customerId: customer?.id ?? null, source: 'KEYWORD', reason: m.body.slice(0, 100) })
    await logEvent(tenantId, 'info', 'baja', `${name ?? m.address} pidió no recibir mensajes (${cancelled} cancelados en cola)`)
  }
  return true
}

/** Estado de entrega informado por WhatsApp. Solo avanza, nunca retrocede. */
export async function saveReceipt(tenantId: string, waId: string, status: 'SENT' | 'DELIVERED' | 'READ', at = new Date()) {
  const lower = Object.keys(STATUS_RANK).filter((k) => STATUS_RANK[k] < STATUS_RANK[status] && k !== 'QUEUED') as never[]
  await prisma.waMessage.updateMany({
    where: { tenantId, waId, status: { in: lower } },
    data: { status, error: null, failedAt: null, ...(status === 'DELIVERED' ? { deliveredAt: at } : status === 'READ' ? { readAt: at } : {}) },
  })
}

/** WhatsApp rechazó un mensaje después de aceptarlo. */
export async function saveRejection(tenantId: string, waId: string, code: string) {
  const err = ackFailure(code)
  const r = await prisma.waMessage.updateMany({ where: { tenantId, waId, status: 'SENT' }, data: { status: 'FAILED', error: err.message, failedAt: new Date() } })
  if (r.count) await registerFailure(tenantId, err)
}
