'use client'

import { useState } from 'react'
import { ActionForm, SubmitButton } from '@/components/forms/action-form'
import { FormGrid, SelectField, TextField } from '@/components/forms/fields'
import { createEquipmentCharge } from './actions'

type Option = { value: string; label: string }

/** Anotar un cambio de equipo: con el costo, los botones calculan la mitad o el total. */
export function EquipmentChargeForm({ customers, today, customerId }: { customers: Option[]; today: string; customerId?: string }) {
  const [cost, setCost] = useState('')
  const [amount, setAmount] = useState('')
  const value = Number(cost)
  const set = (pct: number) => setAmount((Math.round(value * pct) / 100).toFixed(2))
  return (
    <ActionForm
      action={createEquipmentCharge}
      resetOnSuccess
      onSuccess={() => {
        setCost('')
        setAmount('')
      }}
    >
      <FormGrid>
        <SelectField name="customerId" label="Cliente" required options={customers} placeholder="Elegir cliente…" defaultValue={customerId ?? ''} />
        <TextField name="equipment" label="Equipo cambiado" required maxLength={120} placeholder="Ej: Router WiFi, ONU, fuente…" />
        <TextField name="cost" label="Cuánto cuesta el equipo (opcional)" type="number" min={0.01} step="0.01" value={cost} onChange={(e) => setCost(e.target.value)} />
        <div>
          <TextField name="amount" label="Monto a cobrarle" required type="number" min={0.01} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} />
          {value > 0 && (
            <div className="mt-2 flex gap-2">
              {([[50, 'La mitad'], [100, 'Completo']] as const).map(([pct, label]) => (
                <button key={pct} type="button" onClick={() => set(pct)} className="rounded-md border border-gray-300 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50">
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
        <TextField name="changedAt" label="Día del cambio" required type="date" max={today} defaultValue={today} />
        <TextField name="notes" label="Nota (opcional)" maxLength={500} placeholder="Ej: se quemó con un rayo, paga la mitad" />
      </FormGrid>
      <SubmitButton>Anotar pendiente</SubmitButton>
    </ActionForm>
  )
}
