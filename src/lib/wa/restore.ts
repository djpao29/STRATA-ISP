import { prisma } from '@/lib/prisma'

/**
 * Tras restaurar un respaldo, la cola y las automatizaciones son de otra fecha: enviarlas repetiría avisos que los
 * clientes ya recibieron. Se cancela la cola y las automatizaciones quedan apagadas para activarlas una a una.
 */
export async function resetAfterRestore(tenantId: string) {
  const now = new Date()
  await prisma.$transaction([
    prisma.waMessage.updateMany({
      where: { tenantId, status: { in: ['QUEUED', 'SENDING'] } },
      data: { status: 'CANCELLED', error: 'Se restauró un respaldo', failedAt: now },
    }),
    prisma.waAutomation.updateMany({ where: { tenantId }, data: { enabled: false, enabledAt: null } }),
  ])
}
