import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { apiUser } from '@/lib/monitoring/api-auth'
import type { BackupUser } from './service'
import { BackupError } from './format'

const noStore = { 'Cache-Control': 'no-store' }

export const fail = (error: string, status = 400) => NextResponse.json({ error }, { status, headers: noStore })
export const json = (data: unknown) => NextResponse.json(data, { headers: noStore })

/**
 * Ruta del módulo de respaldos: solo administradores. Las que cambian algo exigen además una cabecera
 * propia, que otra web no puede enviar con la sesión del usuario (CSRF).
 */
export async function backupRoute(request: Request, run: (user: BackupUser) => Promise<Response>, opts: { safe?: boolean } = {}) {
  if (!opts.safe && request.headers.get('x-wispx-backup') !== '1') return fail('Petición no permitida.', 403)
  const { user, error } = await apiUser('settings')
  if (error) return error
  const { name } = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { name: true } })
  try {
    return await run({ id: user.id, tenantId: user.tenantId, name })
  } catch (e) {
    if (e instanceof BackupError) return fail(e.message)
    console.error('[respaldo]', e)
    return fail('Error inesperado. El detalle quedó en el registro del servidor.', 500)
  }
}

export async function bodyText(request: Request): Promise<Record<string, string>> {
  const b = (await request.json().catch(() => ({}))) as Record<string, unknown>
  return Object.fromEntries(Object.entries(b ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].length <= 500))
}
