import { backupRoute, bodyText, json } from '@/lib/backup/http'
import { confirmPassword, protect } from '@/lib/backup/service'

export const dynamic = 'force-dynamic'

/** Pone contraseña a un respaldo automático para poder descargarlo. */
export async function POST(request: Request) {
  return backupRoute(request, async (user) => {
    const b = await bodyText(request)
    await confirmPassword(user.id, b.account ?? '')
    await protect(user, b.id ?? '', b.password ?? '')
    return json({ ok: true })
  })
}
