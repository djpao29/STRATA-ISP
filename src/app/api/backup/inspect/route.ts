import { backupRoute, bodyText, json } from '@/lib/backup/http'
import { inspect } from '@/lib/backup/service'

export const dynamic = 'force-dynamic'

/** Comprueba un respaldo y muestra qué contiene, sin cambiar nada. */
export async function POST(request: Request) {
  return backupRoute(request, async (user) => {
    const b = await bodyText(request)
    return json(await inspect(user, b.id ?? '', b.password || undefined))
  })
}
