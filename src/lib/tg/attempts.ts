import type { AttemptOutcome, MsgChannel } from '@prisma/client'
import { prisma } from '@/lib/prisma'

/** Anota un intento en el historial del mensaje, con la hora real en que ocurrió. Nunca rompe el envío. */
export async function logAttempt(tenantId: string, messageId: string, channel: MsgChannel, outcome: AttemptOutcome, error?: string | null, at = new Date()) {
  await prisma.messageAttempt
    .create({ data: { tenantId, messageId, channel, outcome, error: error ? error.slice(0, 300) : null, at } })
    .catch((e) => console.error('[mensajes] historial', e instanceof Error ? e.message : e))
}
