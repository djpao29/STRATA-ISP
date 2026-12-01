import { backupRoute, fail, json } from '@/lib/backup/http'
import { saveUpload } from '@/lib/backup/service'

export const dynamic = 'force-dynamic'

/** Recibe el ZIP como cuerpo de la petición y lo guarda por partes. */
export async function POST(request: Request) {
  return backupRoute(request, async (user) => {
    if (!request.body) return fail('No se recibió ningún archivo.')
    let name = 'respaldo.zip'
    try {
      name = decodeURIComponent(request.headers.get('x-file-name') ?? name)
    } catch {
      // nombre mal codificado: se usa el de por defecto
    }
    return json({ id: await saveUpload(user, request.body, name) })
  })
}
