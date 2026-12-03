import Link from 'next/link'
import { AlertTriangle, CheckCircle2, Clock, Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { PageHeader } from '@/components/app/page-header'
import { DataTable } from '@/components/app/data-table'
import { StatusBadge } from '@/components/app/status-badge'
import { StatCard, StatGrid } from '@/components/app/stat-card'
import { PAGE_SIZE, Pagination, parsePage } from '@/components/app/list-controls'
import { Search } from 'lucide-react'
import { prisma } from '@/lib/prisma'
import { requireUser } from '@/lib/session'
import { markOverdueInvoices } from '@/lib/billing'
import { monthStartIn } from '@/lib/dates'
import { formatCurrency, formatDate } from '@/lib/format'
import { invoiceStatusOptions } from '@/lib/labels'
import { generateInvoices } from './actions'
import { GenerateInvoicesForm } from './forms'
import { billingWhere, invoiceMonths, monthRange, readBillingFilters } from '@/lib/invoice-bulk'
import { InvoiceBulkBar, InvoiceSelection, PageCheckbox, RowCheckbox } from './billing-bulk'

export const metadata = { title: 'Facturación' }

type Props = { searchParams: Record<string, string | string[] | undefined> }

export default async function BillingPage({ searchParams }: Props) {
  const user = await requireUser('billing')
  await markOverdueInvoices(user.tenantId)

  const f = readBillingFilters(searchParams)
  const { q, status, month } = f
  const page = parsePage(searchParams.page)
  const currency = user.tenant.currency
  const tenant = { id: user.tenantId, timezone: user.tenant.timezone }
  const where = billingWhere(user.tenantId, f, tenant.timezone)
  const months = await invoiceMonths(tenant)
  const filter = new URLSearchParams(Object.entries({ q, status, month }).filter((e): e is [string, string] => !!e[1])).toString()

  const monthStart = monthStartIn(user.tenant.timezone)

  const [invoices, total, pending, overdue, collected, equipment] = await Promise.all([
    prisma.invoice.findMany({
      where,
      orderBy: [{ issueDate: 'desc' }, { number: 'desc' }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: { customer: { select: { firstName: true, lastName: true, _count: { select: { equipmentCharges: { where: { status: 'PENDING' } } } } } } },
    }),
    prisma.invoice.count({ where }),
    prisma.invoice.aggregate({ where: { tenantId: user.tenantId, status: 'PENDING' }, _sum: { amount: true }, _count: true }),
    prisma.invoice.aggregate({ where: { tenantId: user.tenantId, status: 'OVERDUE' }, _sum: { amount: true }, _count: true }),
    prisma.payment.aggregate({
      where: { tenantId: user.tenantId, status: 'APPROVED', paidDate: { gte: monthStart } },
      _sum: { amount: true },
    }),
    prisma.equipmentCharge.aggregate({ where: { tenantId: user.tenantId, status: 'PENDING' }, _sum: { amount: true }, _count: true }),
  ])


  return (
    <div className="space-y-6">
      <PageHeader title="Facturación" description="Facturas emitidas a los clientes">
        <Button asChild>
          <Link href="/dashboard/billing/new">
            <Plus className="mr-2 h-4 w-4" />
            Nueva factura
          </Link>
        </Button>
      </PageHeader>

      {equipment._count > 0 && (
        <Link href="/dashboard/finance/equipment?status=PENDING" className="flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>
            Recuerda: hay {equipment._count} pendiente(s) por cambio de equipo sin agregar a una factura ·{' '}
            <strong>{formatCurrency(equipment._sum.amount, currency)}</strong>
          </span>
        </Link>
      )}

      <StatGrid>
        <StatCard title="Por cobrar" value={formatCurrency(pending._sum.amount, currency)} hint={`${pending._count} facturas pendientes`} icon={Clock} />
        <StatCard title="Vencido" value={formatCurrency(overdue._sum.amount, currency)} hint={`${overdue._count} facturas vencidas`} icon={AlertTriangle} />
        <StatCard title="Cobrado este mes" value={formatCurrency(collected._sum.amount, currency)} hint="Pagos aprobados" icon={CheckCircle2} />
      </StatGrid>

      <Card>
        <CardHeader>
          <CardTitle>Facturación por zonas</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            Las facturas mensuales se generan solas en el servidor, el día y la hora de cada{' '}
            <Link href="/dashboard/zones" className="text-blue-700 underline">zona</Link>, con el precio actual del plan. Un periodo ya
            facturado nunca se duplica. Si necesitas adelantarlo, puedes facturar el ciclo vigente ahora.
          </p>
          <GenerateInvoicesForm action={generateInvoices} />
        </CardContent>
      </Card>

      <form className="flex flex-col gap-2 sm:flex-row" role="search">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <input
            name="q"
            defaultValue={q}
            placeholder="Buscar por número, cliente o cédula"
            className="flex h-10 w-full rounded-md border border-input bg-background pl-10 pr-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </div>
        <select name="month" defaultValue={month ?? ''} aria-label="Mes facturado" className="h-10 rounded-md border border-input bg-background px-3 text-sm">
          <option value="">Todos los meses</option>
          {months.map((m) => (
            <option key={m.ym} value={m.ym}>
              {m.label} ({m.count})
            </option>
          ))}
        </select>
        <select name="status" defaultValue={status ?? ''} aria-label="Estado" className="h-10 rounded-md border border-input bg-background px-3 text-sm">
          <option value="">Todos los estados</option>
          {invoiceStatusOptions.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <Button type="submit" variant="secondary">
          Filtrar
        </Button>
      </form>

      <InvoiceSelection pageIds={invoices.map((i) => i.id)}>
      <InvoiceBulkBar total={total} filter={filter} monthLabel={month ? monthRange(month).label : null} currency={currency} />
      <DataTable
        headers={[<PageCheckbox key="sel" />, 'Número', 'Cliente', 'Concepto', 'Emisión', 'Vence', 'Monto', 'Estado']}
        rowCount={invoices.length}
        emptyText={q || status ? 'Ninguna factura coincide con el filtro.' : 'Todavía no hay facturas.'}
      >
        {invoices.map((i) => (
          <tr key={i.id}>
            <td className="w-8">
              <RowCheckbox id={i.id} label={i.number} />
            </td>
            <td>
              <Link href={`/dashboard/billing/${i.id}`} className="font-medium text-blue-700 hover:underline">
                {i.number}
              </Link>
            </td>
            <td>
              <Link href={`/dashboard/customers/${i.customerId}`} className="hover:underline">
                {i.customer.firstName} {i.customer.lastName}
              </Link>
              {(i.status === 'PENDING' || i.status === 'OVERDUE') && i.customer._count.equipmentCharges > 0 && (
                <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-800">Equipo pendiente</span>
              )}
            </td>
            <td className="max-w-xs truncate">{i.description}</td>
            <td>{formatDate(i.issueDate)}</td>
            <td>{formatDate(i.dueDate)}</td>
            <td>{formatCurrency(i.amount, currency)}</td>
            <td>
              <StatusBadge value={i.status} />
            </td>
          </tr>
        ))}
      </DataTable>
      </InvoiceSelection>

      <Pagination page={page} total={total} basePath="/dashboard/billing" params={{ q, status, month }} />
    </div>
  )
}
