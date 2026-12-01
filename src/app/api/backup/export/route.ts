import { backupRoute, bodyText, json } from '@/lib/backup/http'
import { confirmPassword, startExport } from '@/lib/backup/service'

export const dynamic = 'force-dynamic'

/** Crea un respaldo nuevo en segundo plano. */
export async function POST(request: Request) {
  return backupRoute(request, async (user) => {
    const b = await bodyText(request)
    await confirmPassword(user.id, b.account ?? '')
    return json({ id: await startExport(user, b.password ?? '') })
  })
}
