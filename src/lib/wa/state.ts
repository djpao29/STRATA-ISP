import { prisma } from '@/lib/prisma'

/**
 * Estado compartido de WhatsApp. El panel solo escribe aquí (base de datos) y el motor, que posee la conexión,
 * lo lee: así funciona igual aunque la acción y la conexión estén en procesos distintos.
 */

export async function getSettings(tenantId: string) {
  return (
    (await prisma.waSettings.findUnique({ where: { tenantId } })) ??
    (await prisma.waSettings.upsert({ where: { tenantId }, update: {}, create: { tenantId } }))
  )
}

export async function getSession(tenantId: string) {
  return (
    (await prisma.waSession.findUnique({ where: { tenantId } })) ??
    (await prisma.waSession.upsert({ where: { tenantId }, update: {}, create: { tenantId } }))
  )
}

/** Registro visible en «Estadísticas y errores». Nunca rompe la acción principal. */
export async function logEvent(tenantId: string, level: 'info' | 'warn' | 'error', type: string, detail: string) {
  try {
    await prisma.waEvent.create({ data: { tenantId, level, type, detail: detail.slice(0, 500) } })
  } catch (e) {
    console.error('[whatsapp] registro', e instanceof Error ? e.message : e)
  }
}

export async function pauseSending(tenantId: string, reason: string) {
  const r = await prisma.waSession.updateMany({ where: { tenantId, paused: false }, data: { paused: true, pausedAt: new Date(), pausedReason: reason.slice(0, 300) } })
  if (r.count) await logEvent(tenantId, 'warn', 'pausa', reason)
  return r.count > 0
}

/** Reanuda los envíos. No levanta una parada de emergencia salvo que se pida. */
export async function resumeSending(tenantId: string, opts: { emergency?: boolean } = {}) {
  await prisma.waSession.updateMany({
    where: { tenantId },
    data: { paused: false, pausedAt: null, pausedReason: null, consecutiveErrors: 0, ...(opts.emergency ? { emergency: false, emergencyAt: null } : {}) },
  })
  await logEvent(tenantId, 'info', 'reanudar', opts.emergency ? 'Se levantó la parada de emergencia' : 'Envíos reanudados')
}

/** Detiene todo de inmediato: cancela la cola y no se envía nada más (ni respuestas) hasta levantarla. */
export async function emergencyStop(tenantId: string, who: string) {
  await getSession(tenantId)
  const now = new Date()
  const [, cancelled] = await prisma.$transaction([
    prisma.waSession.update({ where: { tenantId }, data: { emergency: true, emergencyAt: now } }),
    prisma.waMessage.updateMany({ where: { tenantId, status: 'QUEUED' }, data: { status: 'CANCELLED', error: 'Parada de emergencia', failedAt: now } }),
  ])
  await logEvent(tenantId, 'error', 'emergencia', `Parada de emergencia activada por ${who}: ${cancelled.count} mensajes cancelados`)
  return cancelled.count
}

/** Hay credenciales de una vinculación completada (aunque ahora mismo no esté conectada). */
export const isLinked = (s: { credsEnc: string | null; phone: string | null } | null) => !!s?.credsEnc && !!s.phone
