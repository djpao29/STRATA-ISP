import { backupRoute, bodyText, fail, json } from '@/lib/backup/http'
import { startRestore } from '@/lib/backup/service'

export const dynamic = 'force-dynamic'

/** Restaura un respaldo (antes guarda otro con el estado actual). */
export async function POST(request: Request) {
  return backupRoute(request, async (user) => {
    const b = await bodyText(request)
    if (b.confirm !== 'RESTAURAR') return fail('Escribe RESTAURAR para confirmar.')
    return json({ token: await startRestore(user, b.id ?? '', b.password || undefined) })
  })
}
