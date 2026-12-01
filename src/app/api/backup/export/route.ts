import { backupRoute, json } from '@/lib/backup/http'
import { startExport } from '@/lib/backup/service'

export const dynamic = 'force-dynamic'

/** Crea un respaldo nuevo en segundo plano. */
export async function POST(request: Request) {
  return backupRoute(request, async (user) => {
    return json({ id: await startExport(user) })
  })
}
