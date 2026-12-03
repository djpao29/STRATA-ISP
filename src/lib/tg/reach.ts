import { prisma } from '@/lib/prisma'

/** Un número que no tenía Telegram se vuelve a buscar pasados estos días. */
export const PEER_RECHECK_DAYS = 7

/**
 * Por dónde se le puede escribir a un cliente en Telegram:
 * - 'bot': vinculó su Telegram con el bot (pulsó «Iniciar»);
 * - 'cuenta': la empresa tiene conectada su cuenta personal y el cliente tiene teléfono (salvo que ya se buscó
 *   hace poco y ese número no tiene Telegram);
 * - null: no se puede.
 */
export async function telegramReach(tenantId: string, customerId: string, phone: string | null): Promise<'bot' | 'cuenta' | null> {
  const [link, bot, account, peer] = await Promise.all([
    prisma.telegramLink.findFirst({ where: { tenantId, customerId, active: true }, select: { id: true } }),
    prisma.telegramBot.findUnique({ where: { tenantId }, select: { status: true } }),
    phone ? prisma.telegramAccount.findUnique({ where: { tenantId }, select: { status: true } }) : null,
    phone ? prisma.telegramPeer.findUnique({ where: { customerId } }) : null,
  ])
  if (link && bot?.status === 'CONNECTED') return 'bot'
  if (!phone || account?.status !== 'CONNECTED') return link ? 'bot' : null
  const knownMissing = peer && !peer.found && peer.phone === phone && peer.checkedAt.getTime() > Date.now() - PEER_RECHECK_DAYS * 86_400_000
  if (knownMissing) return link ? 'bot' : null
  return 'cuenta'
}
