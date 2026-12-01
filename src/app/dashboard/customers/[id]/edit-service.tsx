'use client'

import { useState } from 'react'
import { ActionForm, SubmitButton } from '@/components/forms/action-form'
import { CheckboxField, FormGrid, SelectField, TextField } from '@/components/forms/fields'
import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'
import type { ActionState } from '@/lib/actions'
import { clientModeOptions } from '@/lib/labels'

type Service = {
  planId: string
  routerId: string | null
  mode: string
  pppoeUser: string | null
  hasPassword: boolean
  ipAddress: string | null
  macAddress: string | null
  customUpload: number | null
  customDownload: number | null
  customBurst: string | null
  customPriorityUp: number | null
  customPriorityDown: number | null
  customProfile: string | null
}

type Props = {
  action: (state: ActionState, formData: FormData) => Promise<ActionState>
  service: Service
  plans: Array<{ value: string; label: string; kind: 'SIMPLE_QUEUE' | 'PPPOE' }>
  routers: Array<{ value: string; label: string }>
}

/** Editar un servicio: los cambios se aplican y se confirman en el MikroTik antes de guardarse. */
export function EditServiceButton(props: Props) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
        Editar
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Editar servicio" className="max-w-2xl text-left">
        <EditForm {...props} onDone={() => setOpen(false)} />
      </Modal>
    </>
  )
}

function EditForm({ action, service: s, plans, routers, onDone }: Props & { onDone: () => void }) {
  const [planId, setPlanId] = useState(s.planId)
  const [mode, setMode] = useState(s.mode)
  const [routerId, setRouterId] = useState(s.routerId ?? '')
  const ppp = mode === 'PPPoE'
  const kind = plans.find((p) => p.value === planId)?.kind
  const moved = (s.routerId ?? '') !== routerId
  const num = (v: number | null) => (v === null ? '' : String(v))
  return (
    <ActionForm action={action} onSuccess={onDone}>
      <FormGrid>
        <SelectField
          name="planId"
          label="Plan"
          required
          options={plans}
          value={planId}
          onChange={(e) => {
            setPlanId(e.target.value)
            const k = plans.find((p) => p.value === e.target.value)?.kind
            if (k === 'PPPOE') setMode('PPPoE')
            else if (k && mode === 'PPPoE') setMode('STATIC_IP')
          }}
        />
        <SelectField name="routerId" label="Router MikroTik" options={routers} placeholder="Sin router" value={routerId} onChange={(e) => setRouterId(e.target.value)} />
        <SelectField
          name="mode"
          label="Modo de conexión"
          options={clientModeOptions}
          value={mode}
          onChange={(e) => setMode(e.target.value)}
          hint={kind && (kind === 'PPPOE') !== ppp ? 'No corresponde al tipo del plan: elige un plan acorde' : ppp ? 'Usuario en /ppp/secret' : 'Simple Queue por IP'}
        />
        {ppp && <TextField name="pppoeUser" label="Usuario PPPoE" required maxLength={100} defaultValue={s.pppoeUser ?? ''} autoComplete="off" />}
        {ppp && (
          <TextField name="pppoePassword" label="Contraseña PPPoE" type="password" maxLength={100} autoComplete="new-password" hint={s.hasPassword ? 'Vacía: se conserva la actual' : 'Necesaria si el usuario no existe en el router'} />
        )}
        <TextField name="ipAddress" label={ppp ? 'IP remota (opcional)' : 'Dirección IP'} required={!ppp} defaultValue={s.ipAddress ?? ''} placeholder="10.10.0.25" />
        <TextField name="macAddress" label="MAC" defaultValue={s.macAddress ?? ''} placeholder="AA:BB:CC:DD:EE:FF" />
      </FormGrid>

      <fieldset className="space-y-3 rounded-md border p-4">
        <legend className="px-1 text-sm font-medium">Velocidad y parámetros (vacío = los del plan)</legend>
        {ppp ? (
          <TextField name="customProfile" label="Perfil PPP propio" maxLength={100} defaultValue={s.customProfile ?? ''} hint="La velocidad PPPoE la da el perfil. Debe existir en el router" />
        ) : (
          <FormGrid>
            <TextField name="customDownload" label="Descarga (Mbps)" type="number" min={1} defaultValue={num(s.customDownload)} />
            <TextField name="customUpload" label="Subida (Mbps)" type="number" min={1} defaultValue={num(s.customUpload)} />
            <TextField name="customBurst" label="Ráfaga" maxLength={60} defaultValue={s.customBurst ?? ''} placeholder="20M/5M 15M/4M 10" hint="Subida/bajada: límite, umbral y segundos" />
            <TextField name="customPriorityUp" label="Prioridad de subida (1-8)" type="number" min={1} max={8} defaultValue={num(s.customPriorityUp)} />
            <TextField name="customPriorityDown" label="Prioridad de bajada (1-8)" type="number" min={1} max={8} defaultValue={num(s.customPriorityDown)} />
          </FormGrid>
        )}
      </fieldset>

      {moved && s.routerId && (
        <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          Primero se configura y confirma en el router nuevo; después lo anterior se deshabilita en {routers.find((r) => r.value === s.routerId)?.label ?? 'el router actual'} (no se borra).
        </p>
      )}
      <div className="space-y-2">
        {ppp && <CheckboxField name="reconnect" label="Reiniciar su sesión para aplicar la velocidad ahora (corte de unos segundos)" defaultChecked />}
        <CheckboxField name="adopt" label="Usar la entrada que ya existe en el router (si es de este cliente)" />
        <CheckboxField name="panelOnly" label="Guardar solo en ISP Manager, sin tocar el router (queda pendiente de sincronizar)" />
      </div>
      <div className="flex gap-2">
        <SubmitButton>Guardar cambios</SubmitButton>
        <Button type="button" variant="outline" onClick={onDone}>
          Cancelar
        </Button>
      </div>
    </ActionForm>
  )
}
