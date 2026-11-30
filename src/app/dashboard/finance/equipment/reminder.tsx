import Link from 'next/link'
import { AlertTriangle } from 'lucide-react'
import { ActionButton } from '@/components/forms/action-form'
import { pendingChargesFor } from '@/lib/equipment-charges'
import { formatCurrency, formatDate } from '@/lib/format'
import { addEquipmentCharge } from './actions'

/**
 * Recordatorio de pendientes por cambio de equipo de un cliente. En una factura (invoiceId) el botón
 * lo suma a esa; en la ficha, ofrece sus facturas sin pagar. No se muestra si no hay nada pendiente.
 */
export async function EquipmentReminder({
  tenantId,
  customerId,
  currency,
  invoiceId,
  canAdd,
}: {
  tenantId: string
  customerId: string
  currency: string
  invoiceId?: string
  canAdd: boolean
}) {
  const { charges, invoices } = await pendingChargesFor(tenantId, customerId)
  if (charges.length === 0) return null
  const targets = invoiceId ? invoices.filter((i) => i.id === invoiceId) : invoices.slice(0, 3)
  return (
    <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 print:hidden">
      <p className="flex items-center gap-2 font-semibold">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        Este cliente tiene algo pendiente por cambio de equipo
      </p>
      <ul className="mt-2 space-y-2">
        {charges.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center justify-between gap-2">
            <span>
              <strong>{formatCurrency(c.amount, currency)}</strong> · {c.equipment} · cambiado el {formatDate(c.changedAt)}
              {c.notes && <span className="block text-xs">{c.notes}</span>}
            </span>
            {canAdd && (
              <span className="flex flex-wrap gap-2">
                {targets.map((i) => (
                  <ActionButton
                    key={i.id}
                    action={addEquipmentCharge}
                    fields={{ id: c.id, invoiceId: i.id }}
                    size="sm"
                    confirm={`¿Sumar ${formatCurrency(c.amount, currency)} por «${c.equipment}» a la factura ${i.number}?`}
                  >
                    Agregar a {i.number}
                  </ActionButton>
                ))}
              </span>
            )}
          </li>
        ))}
      </ul>
      {!invoiceId && invoices.length === 0 && <p className="mt-2 text-xs">Aún no tiene facturas sin pagar: te lo recordará cuando salga la próxima.</p>}
      {canAdd && (
        <Link href="/dashboard/finance/equipment" className="mt-2 inline-block text-xs underline">
          Ver todos los pendientes por equipo
        </Link>
      )}
    </div>
  )
}
