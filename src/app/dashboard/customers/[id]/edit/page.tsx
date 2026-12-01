import { notFound } from 'next/navigation'
import { Card, CardContent } from '@/components/ui/card'
import { PageHeader } from '@/components/app/page-header'
import { prisma } from '@/lib/prisma'
import { readBack } from '@/lib/customer-list'
import { requireUser } from '@/lib/session'
import { updateCustomer } from '../../actions'
import { CustomerForm } from '../../customer-form'

export const metadata = { title: 'Editar cliente' }

export default async function EditCustomerPage({ params, searchParams }: { params: { id: string }; searchParams: { back?: string | string[] } }) {
  const user = await requireUser('customersWrite')
  const customer = await prisma.customer.findFirst({ where: { id: params.id, tenantId: user.tenantId } })
  if (!customer) notFound()
  const back = searchParams.back === undefined ? null : readBack(searchParams.back)
  const zones = (await prisma.zone.findMany({ where: { tenantId: user.tenantId, isActive: true }, orderBy: { invoiceDay: 'asc' } })).map((z) => ({
    value: z.id,
    label: `${z.name} (factura día ${z.invoiceDay}, corte día ${z.suspendDay})`,
  }))

  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title={`Editar: ${customer.firstName} ${customer.lastName}`} />
      <Card>
        <CardContent className="pt-6">
          <CustomerForm action={updateCustomer.bind(null, customer.id, back)} customer={customer} zones={zones} submitLabel="Guardar cambios" />
        </CardContent>
      </Card>
    </div>
  )
}
