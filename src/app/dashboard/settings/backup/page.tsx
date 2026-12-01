import { PageHeader } from '@/components/app/page-header'
import { prisma } from '@/lib/prisma'
import { requireUser } from '@/lib/session'
import { formatDateTime } from '@/lib/format'
import { pauseInfo } from '@/lib/backup/pause'
import { BackToSettings } from '../settings-ui'
import { BackupManager } from './backup-manager'

export const metadata = { title: 'Backup y Restauración' }

export default async function BackupPage() {
  const me = await requireUser('settings')
  const [records, paused] = await Promise.all([
    prisma.backupRecord.findMany({ where: { tenantId: me.tenantId }, orderBy: { createdAt: 'desc' }, take: 100 }),
    pauseInfo(me.tenantId),
  ])
  return (
    <div className="space-y-6">
      <BackToSettings />
      <PageHeader
        title="Backup y Restauración"
        description="Guarda todos los datos del sistema en un archivo ZIP protegido con contraseña y recupéralos en este u otro servidor."
      />
      <BackupManager
        paused={!!paused}
        records={records.map((r) => ({
          id: r.id,
          kind: r.kind,
          status: r.status,
          name: r.name,
          size: Number(r.size),
          rows: r.rows,
          hasFile: !!r.file,
          portable: r.portable,
          detail: r.detail,
          user: r.userName,
          sha256: r.sha256,
          date: formatDateTime(r.createdAt, me.tenant.timezone),
        }))}
      />
    </div>
  )
}
