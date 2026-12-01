import { createReadStream } from 'fs'
import { stat } from 'fs/promises'
import { Readable } from 'stream'
import { audit } from '@/lib/audit'
import { backupRoute, fail, json } from '@/lib/backup/http'
import { getRecord, recordPath, removeBackup } from '@/lib/backup/service'

export const dynamic = 'force-dynamic'

/** Descarga del respaldo (por partes, sin cargarlo en memoria). */
export async function GET(request: Request, { params }: { params: { id: string } }) {
  return backupRoute(
    request,
    async (user) => {
      const r = await getRecord(user.tenantId, params.id)
      const path = recordPath(r)
      if (!r.portable) return fail('Ponle una contraseña antes de descargarlo.')
      const info = await stat(path).catch(() => null)
      if (!info) return fail('El archivo ya no está en el servidor.', 404)
      await audit({ tenantId: user.tenantId, userId: user.id, action: 'backup.download', entity: 'Backup', entityId: r.id, details: { name: r.name } })
      return new Response(Readable.toWeb(createReadStream(path)) as ReadableStream, {
        headers: {
          'Content-Type': 'application/zip',
          'Content-Length': String(info.size),
          'Content-Disposition': `attachment; filename="${r.name.replace(/[^\w.-]+/g, '_')}"`,
          'Cache-Control': 'no-store',
        },
      })
    },
    { safe: true }
  )
}

export async function DELETE(request: Request, { params }: { params: { id: string } }) {
  return backupRoute(request, async (user) => {
    await removeBackup(user, params.id)
    return json({ ok: true })
  })
}
