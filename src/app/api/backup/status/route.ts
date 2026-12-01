import { fail, json } from '@/lib/backup/http'
import { restoreStatus } from '@/lib/backup/service'

export const dynamic = 'force-dynamic'

/**
 * Estado de una restauración. Se identifica con el pase que recibió quien la inició: al restaurar,
 * los usuarios se reemplazan y su sesión puede dejar de valer justo cuando necesita ver el resultado.
 */
export async function GET(request: Request) {
  const token = request.headers.get('x-restore-token') ?? ''
  const r = token.length === 32 ? await restoreStatus(token) : null
  return r ? json(r) : fail('No encontrado', 404)
}
