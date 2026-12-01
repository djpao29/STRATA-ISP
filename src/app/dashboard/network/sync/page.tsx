import Link from 'next/link'
import { AlertTriangle, CheckCircle2, Clock, Users } from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { PageHeader } from '@/components/app/page-header'
import { DataTable } from '@/components/app/data-table'
import { StatCard, StatGrid } from '@/components/app/stat-card'
import { PAGE_SIZE, Pagination, param, parsePage } from '@/components/app/list-controls'
import { ActionButton } from '@/components/forms/action-form'
import { Button } from '@/components/ui/button'
import { prisma } from '@/lib/prisma'
import { requireUser } from '@/lib/session'
import { formatDateTime } from '@/lib/format'
import { formatCustomerCode } from '@/lib/zones/billing'
import { blocker, currentState, tenantServices } from '@/lib/mikrotik/sync-service'
import { checkRouterAction } from './actions'
import { SyncTable, type SyncRow } from './sync-table'

export const metadata = { title: 'Sincronización MikroTik' }
export const dynamic = 'force-dynamic'

type Props = { searchParams: Record<string, string | string[] | undefined> }

export default async function SyncPage({ searchParams }: Props) {
  const user = await requireUser('mikrotikSync')
  const tz = user.tenant.timezone
  const q = param(searchParams.q)
  const routerId = param(searchParams.router)
  const state = param(searchParams.state)
  const page = parsePage(searchParams.page)

  const [services, noService, routers, logs] = await Promise.all([
    tenantServices(user.tenantId),
    prisma.customer.findMany({
      where: { tenantId: user.tenantId, status: { not: 'CANCELLED' }, services: { none: { isActive: true } } },
      select: { id: true, firstName: true, lastName: true, code: true },
      orderBy: { code: 'asc' },
    }),
    prisma.router.findMany({ where: { tenantId: user.tenantId, type: 'MIKROTIK' }, orderBy: { name: 'asc' }, select: { id: true, name: true, status: true } }),
    prisma.mikrotikSyncLog.findMany({ where: { tenantId: user.tenantId }, orderBy: { createdAt: 'desc' }, take: 30 }),
  ])

  const all: Array<SyncRow & { routerId: string | null }> = [
    ...services.map((s) => {
      const c = currentState(s)
      return {
        id: s.id,
        customerId: s.customer.id,
        code: formatCustomerCode(s.customer.code),
        name: `${s.customer.firstName} ${s.customer.lastName}`.trim(),
        suspended: s.customer.status === 'SUSPENDED',
        type: s.plan.kind === 'PPPOE' ? ('PPPoE' as const) : ('Simple Queue' as const),
        plan: s.plan.name,
        user: s.pppoeUser,
        ip: s.ipAddress,
        hasPassword: !!s.pppoePasswordEnc,
        routerId: s.routerId,
        router: s.router?.name ?? null,
        state: c.state,
        detail: c.detail,
        notes: c.state === 'PENDING' && !s.sync ? null : s.sync?.notes ?? null,
        checkedAt: s.sync ? formatDateTime(s.sync.checkedAt, tz) : null,
        syncedAt: s.sync?.syncedAt ? formatDateTime(s.sync.syncedAt, tz) : null,
        ready: !blocker(s),
      }
    }),
    ...noService.map((c) => ({
      id: `sin-${c.id}`,
      customerId: c.id,
      code: formatCustomerCode(c.code),
      name: `${c.firstName} ${c.lastName}`.trim(),
      suspended: false,
      type: null,
      plan: null,
      user: null,
      ip: null,
      hasPassword: false,
      routerId: null,
      router: null,
      state: 'PENDING' as const,
      detail: 'Sin servicio activo: agrégale uno en su ficha',
      notes: null,
      checkedAt: null,
      syncedAt: null,
      ready: false,
    })),
  ]
  const n = (st: string) => all.filter((r) => r.state === st).length
  const needle = q?.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  const plain = (v: string | null) => (v ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  const filtered = all.filter(
    (r) =>
      (!state || (state === 'todo' ? r.state !== 'SYNCED' : r.state === state)) &&
      (!routerId || (routerId === 'none' ? !r.routerId : r.routerId === routerId)) &&
      (!needle || [r.name, r.user, r.ip, r.code].some((v) => plain(v).includes(needle)))
  )
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const current = Math.min(page, pages)
  const rows = filtered.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE)

  return (
    <div className="space-y-6">
      <PageHeader title="Sincronización MikroTik" description="Compara cada cliente con su router y crea o corrige lo que falte. Solo se marca sincronizado lo que el MikroTik confirma." />

      <StatGrid>
        <StatCard title="Clientes" value={all.length} icon={Users} />
        <StatCard title="Sincronizados" value={n('SYNCED')} hint="Confirmados por el router" icon={CheckCircle2} />
        <StatCard title="Pendientes" value={n('PENDING')} icon={Clock} />
        <StatCard title="Con error" value={n('ERROR')} icon={AlertTriangle} />
      </StatGrid>

      <Card>
        <CardHeader>
          <CardTitle>Comprobar routers</CardTitle>
          <CardDescription>Lee el MikroTik y actualiza el estado de todos sus clientes. No cambia nada en el router.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          {routers.length === 0 && (
            <p className="text-sm text-muted-foreground">
              No hay ningún MikroTik registrado.{' '}
              <Link href="/dashboard/routers" className="text-blue-700 underline">
                Agregar router
              </Link>
            </p>
          )}
          {routers.map((r) => (
            <ActionButton key={r.id} action={checkRouterAction} fields={{ routerId: r.id }} variant="outline" size="sm">
              Comprobar {r.name}
            </ActionButton>
          ))}
        </CardContent>
      </Card>

      <form className="flex flex-col gap-2 sm:flex-row" role="search">
        <input name="q" defaultValue={q} aria-label="Buscar" placeholder="Nombre, usuario PPPoE, IP o código" className="h-10 rounded-md border border-input bg-background px-3 text-sm sm:flex-1" />
        <select name="router" defaultValue={routerId ?? ''} aria-label="Router" className="h-10 rounded-md border border-input bg-background px-3 text-sm">
          <option value="">Todos los routers</option>
          <option value="none">Sin router</option>
          {routers.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
        <select name="state" defaultValue={state ?? ''} aria-label="Estado" className="h-10 rounded-md border border-input bg-background px-3 text-sm">
          <option value="">Todos los estados</option>
          <option value="todo">Pendientes y con error</option>
          <option value="PENDING">Pendientes</option>
          <option value="ERROR">Con error</option>
          <option value="SYNCED">Sincronizados</option>
        </select>
        <Button type="submit" variant="secondary">
          Filtrar
        </Button>
      </form>

      <SyncTable rows={rows} pendingIds={filtered.filter((r) => r.state !== 'SYNCED' && r.ready).map((r) => r.id)} routers={routers.map((r) => ({ value: r.id, label: r.name }))} total={filtered.length} />
      <Pagination page={current} total={filtered.length} basePath="/dashboard/network/sync" params={{ q, router: routerId, state }} />

      <DataTable title="Historial" headers={['Fecha', 'Operación', 'Cliente', 'Router', 'Resultado', 'Usuario']} rowCount={logs.length} emptyText="Todavía no se ha comprobado ni sincronizado nada.">
        {logs.map((l) => (
          <tr key={l.id}>
            <td className="whitespace-nowrap">{formatDateTime(l.createdAt, tz)}</td>
            <td>{l.action === 'SYNC' ? 'Sincronizar' : 'Comprobar'}</td>
            <td>{l.customer ?? 'Todos'}</td>
            <td>{l.router}</td>
            <td className="!whitespace-normal">
              <span className={l.ok ? 'text-green-700' : 'text-red-700'}>{l.detail}</span>
            </td>
            <td>{l.userName}</td>
          </tr>
        ))}
      </DataTable>
    </div>
  )
}
