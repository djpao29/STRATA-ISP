import { NextResponse } from 'next/server'
import QRCode from 'qrcode'
import { prisma } from '@/lib/prisma'
import { decrypt } from '@/lib/crypto'
import { apiUser, noStore } from '@/lib/monitoring/api-auth'
import { queueBlock } from '@/lib/wa/queue'
import { getSession, isLinked } from '@/lib/wa/state'
import { whatsAppEnabled } from '@/lib/wa/engine'

export const dynamic = 'force-dynamic'

/** Estado de la conexión y de la cola. Las credenciales de la sesión nunca salen del servidor. */
export async function GET() {
  const { user, error } = await apiUser('whatsapp')
  if (error) return error
  const [s, queued, unread] = await Promise.all([
    getSession(user.tenantId),
    prisma.waMessage.count({ where: { tenantId: user.tenantId, status: { in: ['QUEUED', 'SENDING'] } } }),
    prisma.waConversation.aggregate({ where: { tenantId: user.tenantId }, _sum: { unread: true } }),
  ])
  // El QR es una llave de un solo uso: se entrega solo mientras está vigente y se dibuja en el servidor.
  let qr: string | null = null
  if (s.status === 'WAITING_SCAN' && s.qrEnc && s.qrAt && Date.now() - s.qrAt.getTime() < 70_000) {
    qr = await QRCode.toDataURL(decrypt(s.qrEnc), { margin: 2, width: 320, errorCorrectionLevel: 'L' }).catch(() => null)
  }
  return NextResponse.json(
    {
      status: s.status,
      wanted: s.wanted,
      linked: isLinked(s),
      phone: s.phone,
      name: s.pushName,
      qr,
      error: s.lastError,
      connectedAt: s.connectedAt,
      disconnectedAt: s.disconnectedAt,
      paused: s.paused,
      pausedReason: s.pausedReason,
      emergency: s.emergency,
      consecutiveErrors: s.consecutiveErrors,
      queued,
      unread: unread._sum.unread ?? 0,
      block: await queueBlock(user.tenantId),
      nextSendAt: s.nextSendAt,
      engine: whatsAppEnabled(),
      // El motor renueva esta marca cada 8 s; si está vieja, ningún proceso está atendiendo la conexión.
      stale: s.wanted && (!s.heartbeatAt || Date.now() - s.heartbeatAt.getTime() > 45_000),
    },
    noStore
  )
}
