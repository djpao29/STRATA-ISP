import { NextResponse } from 'next/server'
import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { apiUser, noStore } from '@/lib/monitoring/api-auth'
import { formatDateTime } from '@/lib/format'

export const dynamic = 'force-dynamic'

/** Conversaciones y, si se pide una (`id`), sus últimos mensajes. */
export async function GET(request: Request) {
  const { user, error } = await apiUser('whatsapp')
  if (error) return error
  const sp = new URL(request.url).searchParams
  const q = (sp.get('q') ?? '').trim().slice(0, 80)
  const id = sp.get('id') ?? ''
  const limit = Math.min(500, Math.max(50, Number(sp.get('limit')) || 100))
  const { timezone } = await prisma.tenant.findUniqueOrThrow({ where: { id: user.tenantId }, select: { timezone: true } })
  const digits = q.replace(/\D/g, '')
  const where: Prisma.WaConversationWhereInput = {
    tenantId: user.tenantId,
    // Solo con mensajes de verdad: lo que está en cola se ve en «Cola de mensajes».
    lastText: { not: null },
    ...(q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { lastText: { contains: q, mode: 'insensitive' } }, ...(digits ? [{ address: { contains: digits } }] : [])] } : {}),
  }
  const [list, open] = await Promise.all([
    prisma.waConversation.findMany({ where, orderBy: { lastAt: 'desc' }, take: 100 }),
    id ? prisma.waConversation.findFirst({ where: { id, tenantId: user.tenantId }, include: { customer: { select: { id: true, firstName: true, lastName: true } } } }) : null,
  ])
  const messages = open
    ? await prisma.waMessage.findMany({ where: { conversationId: open.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit, include: { createdBy: { select: { name: true } } } })
    : []
  const opted = open ? await prisma.waOptOut.count({ where: { tenantId: user.tenantId, OR: [{ address: open.address }, ...(open.customerId ? [{ customerId: open.customerId }] : [])] } }) : 0
  return NextResponse.json(
    {
      list: list.map((c) => ({ id: c.id, address: c.address, name: c.name, customer: !!c.customerId, unread: c.unread, lastText: c.lastText, at: formatDateTime(c.lastAt, timezone) })),
      open: open && {
        id: open.id,
        address: open.address,
        name: open.name,
        customer: open.customer ? { id: open.customer.id, name: `${open.customer.firstName} ${open.customer.lastName}` } : null,
        optedOut: opted > 0,
        canReply: !!open.customerId || !!open.lastInboundAt,
        more: messages.length === limit,
        messages: messages.reverse().map((m) => ({
          id: m.id,
          out: m.kind !== 'INBOUND',
          kind: m.kind,
          status: m.status,
          body: m.body,
          error: m.error,
          by: m.createdBy?.name ?? null,
          at: formatDateTime(m.sentAt ?? m.createdAt, timezone),
        })),
      },
    },
    noStore
  )
}
