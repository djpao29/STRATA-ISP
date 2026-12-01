import { cookies } from 'next/headers'
import { requireUser } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { AppShell } from '@/components/dashboard/app-shell'
import Link from 'next/link'
import { pauseInfo } from '@/lib/backup/pause'
import { NoticeBanner } from '@/components/dashboard/notice-banner'

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser()
  const now = new Date()
  // Avisos vigentes para el rol del usuario que no haya ocultado. Un fallo aquí no debe tumbar el panel.
  const notices = await prisma.screenNotice
    .findMany({
      where: {
        tenantId: user.tenantId,
        isActive: true,
        startsAt: { lte: now },
        AND: [
          { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
          { OR: [{ roles: { isEmpty: true } }, { roles: { has: user.role } }] },
        ],
        dismissals: { none: { userId: user.id } },
      },
      orderBy: [{ severity: 'desc' }, { startsAt: 'desc' }],
      take: 5,
      select: { id: true, title: true, message: true, severity: true, dismissible: true },
    })
    .catch((e) => {
      console.error('[avisos]', e)
      return []
    })

  const paused = await pauseInfo(user.tenantId)

  return (
    <AppShell appTheme={cookies().get('theme')?.value === 'dark' ? 'dark' : 'light'} sidebarTheme={cookies().get('sb-theme')?.value === 'light' ? 'light' : 'dark'} user={{ name: user.name, email: user.email, role: user.role, companyName: user.tenant.name }}>
      {paused && (
        <p className="mb-4 rounded-md border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 print:hidden">
          <strong>Tareas automáticas en pausa.</strong> {paused.reason}. No se factura, corta, reconecta ni envía WhatsApp hasta que un administrador las reanude en{' '}
          <Link href="/dashboard/settings/backup" className="underline">
            Configuración › Backup y Restauración
          </Link>
          .
        </p>
      )}
      <NoticeBanner notices={notices} />
      {children}
    </AppShell>
  )
}
