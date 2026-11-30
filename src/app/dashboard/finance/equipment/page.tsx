import Link from 'next/link'
import type { EquipmentChargeStatus, Prisma } from '@prisma/client'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { PageHeader } from '@/components/app/page-header'
import { DataTable } from '@/components/app/data-table'
import { ActionButton } from '@/components/forms/action-form'
import { PAGE_SIZE, Pagination, SearchBar, param, parsePage } from '@/components/app/list-controls'
import { prisma } from '@/lib/prisma'
import { requireUser } from '@/lib/session'
import { formatCurrency, formatDate, toDateInput } from '@/lib/format'
import { todayIn } from '@/lib/dates'
import { formatCustomerCode } from '@/lib/zones/billing'
import { cn } from '@/lib/utils'
import { addEquipmentCharge, cancelEquipmentCharge, removeEquipmentCharge } from './actions'
import { EquipmentChargeForm } from './charge-form'

export const metadata = { title: 'Pendientes por cambio de equipo' }

const STATUS: Record<EquipmentChargeStatus, [string, string]> = {
  PENDING: ['Pendiente', 'bg-amber-100 text-amber-800'],
  INVOICED: ['En factura', 'bg-blue-100 text-blue-800'],
  CANCELLED: ['Cancelado', 'bg-gray-100 text-gray-700'],
}

type Props = { searchParams: Record<string, string | string[] | undefined> }

export default async function EquipmentChargesPage({ searchParams }: Props) {
  const user = await requireUser('finance')
  const { tenantId } = user
  const currency = user.tenant.currency
  const q = param(searchParams.q)
  const raw = param(searchParams.status)
  const status = raw && Object.keys(STATUS).includes(raw) ? (raw as EquipmentChargeStatus) : undefined
  const page = parsePage(searchParams.page)
  const where: Prisma.EquipmentChargeWhereInput = {
    tenantId,
    ...(status ? { status } : {}),
    ...(q
      ? {
          OR: [
            { equipment: { contains: q, mode: 'insensitive' } },
            { customer: { firstName: { contains: q, mode: 'insensitive' } } },
            { customer: { lastName: { contains: q, mode: 'insensitive' } } },
          ],
        }
      : {}),
  }
  const [charges, total, pending, customers] = await Promise.all([
    prisma.equipmentCharge.findMany({
      where,
      orderBy: [{ status: 'asc' }, { changedAt: 'desc' }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: {
        customer: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            code: true,
            invoices: { where: { status: { in: ['PENDING', 'OVERDUE'] } }, orderBy: { issueDate: 'desc' }, take: 3, select: { id: true, number: true } },
          },
        },
        invoice: { select: { id: true, number: true, status: true } },
        createdBy: { select: { name: true } },
      },
    }),
    prisma.equipmentCharge.count({ where }),
    prisma.equipmentCharge.aggregate({ where: { tenantId, status: 'PENDING' }, _sum: { amount: true }, _count: true }),
    prisma.customer.findMany({
      where: { tenantId, status: { not: 'CANCELLED' } },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
      select: { id: true, firstName: true, lastName: true, code: true },
    }),
  ])

  return (
    <div className="space-y-6">
      <PageHeader
        title="Pendientes por cambio de equipo"
        description="Anota lo que el cliente debe por un equipo cambiado. Te lo recuerda en su ficha y en su factura para que lo agregues."
      />
      <p className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
        {pending._count} pendiente(s) sin agregar a una factura · <strong>{formatCurrency(pending._sum.amount, currency)}</strong>
      </p>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Anotar cambio de equipo</CardTitle>
        </CardHeader>
        <CardContent>
          <EquipmentChargeForm
            today={toDateInput(todayIn(user.tenant.timezone))}
            customers={customers.map((c) => ({ value: c.id, label: `${c.firstName} ${c.lastName} · ${formatCustomerCode(c.code)}` }))}
          />
        </CardContent>
      </Card>

      <SearchBar q={q} status={status} placeholder="Buscar por cliente o equipo" statusOptions={Object.entries(STATUS).map(([value, [label]]) => ({ value, label }))} />

      <DataTable
        headers={['Cliente', 'Equipo', 'Cambio', 'Costo', 'A cobrar', 'Estado', 'Anotado por', 'Acciones']}
        rowCount={charges.length}
        emptyText={q || status ? 'Ningún pendiente coincide con el filtro.' : 'No hay pendientes por cambio de equipo.'}
      >
        {charges.map((c) => {
          const paid = c.invoice?.status === 'PAID'
          const [label, color] = paid ? ['Cobrado', 'bg-green-100 text-green-800'] : STATUS[c.status]
          return (
            <tr key={c.id}>
              <td>
                <Link href={`/dashboard/customers/${c.customer.id}`} className="font-medium text-blue-700 hover:underline">
                  {c.customer.firstName} {c.customer.lastName}
                </Link>
                <div className="text-xs text-muted-foreground">{formatCustomerCode(c.customer.code)}</div>
              </td>
              <td className="max-w-xs whitespace-normal">
                {c.equipment}
                {c.notes && <div className="text-xs text-muted-foreground">{c.notes}</div>}
              </td>
              <td>{formatDate(c.changedAt)}</td>
              <td>{c.cost ? formatCurrency(c.cost, currency) : '—'}</td>
              <td className="font-semibold">{formatCurrency(c.amount, currency)}</td>
              <td>
                <span className={cn('rounded-full px-2.5 py-0.5 text-xs font-semibold', color)}>{label}</span>
                {c.invoice && (
                  <Link href={`/dashboard/billing/${c.invoice.id}`} className="mt-1 block text-xs text-blue-700 hover:underline">
                    {c.invoice.number}
                  </Link>
                )}
              </td>
              <td className="text-xs">{c.createdBy?.name ?? '—'}</td>
              <td className="space-x-1 text-right">
                {c.status === 'PENDING' && (
                  <>
                    {c.customer.invoices.map((i) => (
                      <ActionButton
                        key={i.id}
                        action={addEquipmentCharge}
                        fields={{ id: c.id, invoiceId: i.id }}
                        size="sm"
                        confirm={`¿Sumar ${formatCurrency(c.amount, currency)} a la factura ${i.number}?`}
                      >
                        Agregar a {i.number}
                      </ActionButton>
                    ))}
                    {c.customer.invoices.length === 0 && <span className="text-xs text-muted-foreground">Espera la próxima factura</span>}
                    <ActionButton
                      action={cancelEquipmentCharge}
                      fields={{ id: c.id }}
                      variant="ghost"
                      size="sm"
                      className="text-red-600"
                      confirm="¿Cancelar este pendiente? Ya no se recordará ni se cobrará."
                    >
                      Cancelar
                    </ActionButton>
                  </>
                )}
                {c.status === 'INVOICED' && !paid && (
                  <ActionButton
                    action={removeEquipmentCharge}
                    fields={{ id: c.id }}
                    variant="outline"
                    size="sm"
                    confirm="¿Quitar este cargo de la factura? Volverá a quedar pendiente."
                  >
                    Quitar de la factura
                  </ActionButton>
                )}
              </td>
            </tr>
          )
        })}
      </DataTable>

      <Pagination page={page} total={total} basePath="/dashboard/finance/equipment" params={{ q, status }} />
    </div>
  )
}
