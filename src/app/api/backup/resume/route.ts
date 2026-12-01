import { backupRoute, json } from '@/lib/backup/http'
import { prisma } from '@/lib/prisma'
import { audit } from '@/lib/audit'
import { resetAfterRestore } from '@/lib/wa/restore'

export const dynamic = 'force-dynamic'

/** Reanuda las tareas automáticas tras revisar una restauración. */
export async function POST(request: Request) {
  return backupRoute(request, async (user) => {
    // Antes de reanudar: los mensajes y avisos de WhatsApp de otra fecha no deben salir solos.
    if (await prisma.backupState.findUnique({ where: { tenantId: user.tenantId } })) await resetAfterRestore(user.tenantId)
    const r = await prisma.backupState.deleteMany({ where: { tenantId: user.tenantId } })
    if (r.count) await audit({ tenantId: user.tenantId, userId: user.id, action: 'backup.resume', entity: 'Backup' })
    return json({ ok: true })
  })
}
