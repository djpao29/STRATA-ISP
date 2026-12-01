import { prisma } from '@/lib/prisma'

/**
 * Empresas con las tareas automáticas en pausa (recién restauradas). Con datos de otra fecha, facturar,
 * cortar, enviar WhatsApp u operar la OLT podría afectar a clientes reales: un administrador revisa y reanuda.
 */
export async function pausedTenants() {
  return (await prisma.backupState.findMany({ select: { tenantId: true } })).map((s) => s.tenantId)
}

export async function pauseInfo(tenantId: string) {
  return prisma.backupState.findUnique({ where: { tenantId } })
}
