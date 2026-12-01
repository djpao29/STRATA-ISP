'use client'

import { useRef, useState, useTransition } from 'react'
import { ActionButton, ActionForm, SubmitButton, useFieldError } from '@/components/forms/action-form'
import { CheckboxField, FormGrid, SelectField, TextAreaField, TextField } from '@/components/forms/fields'
import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'
import { AUDIENCES } from './labels'
import { addOptOut, previewAutomation, previewMessage, saveAutomation, saveCustom, saveSettings, saveTemplate, sendBulk, sendMaintenance, sendOne, toggleAutomation } from './qr-actions'

export type Option = { value: string; label: string }
export type Template = { id: string; name: string; body: string }

/** Inserta texto en un área de texto no controlada, en la posición del cursor. */
function insertInto(el: HTMLTextAreaElement | null, v: string) {
  if (!el) return
  const { selectionStart: a, selectionEnd: b, value } = el
  el.value = value.slice(0, a) + v + value.slice(b)
  el.focus()
  el.selectionStart = el.selectionEnd = a + v.length
}

function MessageBody({ variables, templates, defaultValue, rows = 5 }: { variables: Option[]; templates?: Template[]; defaultValue?: string; rows?: number }) {
  const root = useRef<HTMLDivElement>(null)
  const area = () => root.current?.querySelector('textarea') ?? null
  return (
    <div ref={root} className="space-y-2">
      {templates && templates.length > 0 && (
        <select
          aria-label="Usar plantilla"
          value=""
          onChange={(e) => {
            const t = templates.find((x) => x.id === e.target.value)
            const el = area()
            if (t && el) {
              el.value = t.body
              el.focus()
            }
          }}
          className="h-9 rounded-md border border-input bg-background px-2 text-sm"
        >
          <option value="">Usar plantilla…</option>
          {templates.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      )}
      <TextAreaField name="body" label="Mensaje" required rows={rows} maxLength={4000} defaultValue={defaultValue} />
      <div className="flex flex-wrap gap-1">
        {variables.map((v) => (
          <button key={v.value} type="button" title={v.label} onClick={() => insertInto(area(), v.value)} className="rounded border bg-gray-50 px-2 py-0.5 font-mono text-xs text-gray-700 hover:bg-gray-100">
            {v.value}
          </button>
        ))}
      </div>
    </div>
  )
}

function AudienceFields({ zones }: { zones: Option[] }) {
  const [audience, setAudience] = useState('debtors')
  return (
    <>
      <SelectField name="audience" label="Enviar a" required options={AUDIENCES} value={audience} onChange={(e) => setAudience(e.target.value)} />
      {audience === 'zone' && <SelectField name="zoneId" label="Zona" required options={zones} placeholder="Elegir zona…" />}
    </>
  )
}

type Preview = Awaited<ReturnType<typeof previewMessage>>

function usePreview(audience?: 'customer') {
  const root = useRef<HTMLDivElement>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [pending, start] = useTransition()
  const get = (n: string) => (root.current?.querySelector(`[name="${n}"]`) as HTMLInputElement | null)?.value ?? ''
  const run = () => start(async () => setPreview(await previewMessage({ audience: audience ?? get('audience'), zoneId: get('zoneId'), customerId: get('customerId'), body: get('body') })))
  const view = preview && (
    <div className="rounded-md border bg-gray-50 p-3 text-sm" role="status">
      {'error' in preview ? (
        <p className="text-red-700">{preview.error}</p>
      ) : (
        <>
          <p>
            <strong>{preview.ready}</strong> de {preview.total} clientes lo recibirían
            {preview.noPhone > 0 && ` · ${preview.noPhone} sin teléfono válido`}
            {preview.excluded > 0 && ` · ${preview.excluded} excluidos`}.
          </p>
          {preview.sample && (
            <div className="mt-2">
              <p className="text-muted-foreground">
                Ejemplo: {preview.sample.name} ({preview.sample.phone})
              </p>
              <p className="mt-1 whitespace-pre-wrap rounded border bg-white p-2">{preview.sample.text}</p>
            </div>
          )}
        </>
      )}
    </div>
  )
  const button = (
    <Button type="button" variant="outline" onClick={run} disabled={pending}>
      {pending ? 'Calculando…' : 'Vista previa'}
    </Button>
  )
  return { root, view, button }
}

export function SendOneForm({ customers, templates, variables }: { customers: Option[]; templates: Template[]; variables: Option[] }) {
  const p = usePreview('customer')
  return (
    <div ref={p.root}>
      <ActionForm action={sendOne} resetOnSuccess>
        <FormGrid>
          <SelectField name="customerId" label="Cliente" required options={customers} placeholder="Elegir cliente…" hint="Solo clientes con teléfono registrado" />
          <TextField name="scheduledAt" label="Programar para" type="datetime-local" hint="Vacío: en cuanto toque en la cola" />
        </FormGrid>
        <MessageBody variables={variables} templates={templates} />
        {p.view}
        <div className="flex flex-wrap gap-2">
          {p.button}
          <SubmitButton>Poner en cola</SubmitButton>
        </div>
      </ActionForm>
    </div>
  )
}

export function SendBulkForm({ zones, templates, variables }: { zones: Option[]; templates: Template[]; variables: Option[] }) {
  const p = usePreview()
  return (
    <div ref={p.root}>
      <ActionForm action={sendBulk}>
        <FormGrid>
          <AudienceFields zones={zones} />
          <TextField name="scheduledAt" label="Programar para" type="datetime-local" hint="Vacío: en cuanto toque en la cola" />
        </FormGrid>
        <MessageBody variables={variables} templates={templates} />
        {p.view}
        <CheckboxField name="confirm" label="Son mis clientes y aceptan recibir este mensaje." />
        <div className="flex flex-wrap gap-2">
          {p.button}
          <SubmitButton>Poner en cola para el grupo</SubmitButton>
        </div>
      </ActionForm>
    </div>
  )
}

export type AutomationView = { id: string; name: string; kind: string; enabled: boolean; templateId: string; days: number; rule: { label: string; min: number; max: number } | null; help: string; custom: boolean; today: string }

export function AutomationCard({ a, templates, children }: { a: AutomationView; templates: Option[]; children?: React.ReactNode }) {
  const [info, setInfo] = useState<string | null>(null)
  const [pending, start] = useTransition()
  return (
    <div className="space-y-4 rounded-lg border bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-semibold text-gray-900">{a.name}</h3>
          <p className="text-sm text-muted-foreground">{a.help}</p>
        </div>
        <span className={a.enabled ? 'shrink-0 rounded-full bg-green-100 px-2.5 py-0.5 text-xs font-semibold text-green-800' : 'shrink-0 rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-semibold text-gray-800'}>{a.enabled ? 'Activa' : 'Apagada'}</span>
      </div>
      {!a.custom && (
        <ActionForm action={saveAutomation} className="space-y-3">
          <input type="hidden" name="id" value={a.id} />
          <SelectField name="templateId" label="Plantilla" options={templates} defaultValue={a.templateId} key={a.templateId} />
          {a.rule && <TextField name="days" label={a.rule.label} type="number" min={a.rule.min} max={a.rule.max} defaultValue={a.days} />}
          <SubmitButton variant="outline" size="sm">
            Guardar
          </SubmitButton>
        </ActionForm>
      )}
      <div className="flex flex-wrap items-center gap-2 border-t pt-3">
        <ActionButton
          action={toggleAutomation}
          fields={{ id: a.id }}
          size="sm"
          variant={a.enabled ? 'outline' : 'default'}
          confirm={a.enabled ? `¿Desactivar «${a.name}»? Se cancelan sus mensajes en cola.` : `¿Activar «${a.name}»? Enviará mensajes reales a tus clientes.`}
        >
          {a.enabled ? 'Desactivar' : 'Activar'}
        </ActionButton>
        {!a.enabled && a.kind !== 'MAINTENANCE' && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={pending}
            onClick={() =>
              start(async () => {
                const r = await previewAutomation(a.id)
                setInfo('error' in r ? r.error ?? 'Error' : r.count === 0 ? 'Si la activas ahora, hoy no saldría ningún mensaje.' : `Si la activas ahora, hoy saldrían hasta ${r.count} mensajes.`)
              })
            }
          >
            ¿Cuántos saldrían?
          </Button>
        )}
        {children}
        <span className="text-xs text-muted-foreground">{a.today}</span>
      </div>
      {info && (
        <p role="status" className="rounded-md bg-blue-50 px-3 py-2 text-sm text-blue-900">
          {info}
        </p>
      )}
    </div>
  )
}

export function MaintenanceForm({ zones, enabled }: { zones: Option[]; enabled: boolean }) {
  if (!enabled) return <p className="text-sm text-muted-foreground">Activa «Aviso de mantenimiento» para poder enviarlo.</p>
  return (
    <ActionForm action={sendMaintenance} resetOnSuccess>
      <FormGrid>
        <TextField name="start" label="Inicio" type="datetime-local" required />
        <TextField name="end" label="Fin" type="datetime-local" required />
        <AudienceFields zones={zones} />
        <TextField name="scheduledAt" label="Enviar el" type="datetime-local" hint="Vacío: en cuanto toque en la cola" />
      </FormGrid>
      <TextAreaField name="detail" label="Detalle" maxLength={500} rows={2} placeholder="Trabajos en la fibra principal." />
      <SubmitButton>Poner avisos en cola</SubmitButton>
    </ActionForm>
  )
}

export function CustomForm({ zones, templates }: { zones: Option[]; templates: Option[] }) {
  const [when, setWhen] = useState('month')
  return (
    <ActionForm action={saveCustom} resetOnSuccess>
      <FormGrid>
        <TextField name="name" label="Nombre" required maxLength={80} />
        <SelectField name="templateId" label="Plantilla" required options={templates} placeholder="Elegir plantilla…" />
        <AudienceFields zones={zones} />
        <SelectField
          name="when"
          label="Cuándo"
          value={when}
          onChange={(e) => setWhen(e.target.value)}
          options={[
            { value: 'month', label: 'Un día de cada mes' },
            { value: 'date', label: 'Una sola fecha' },
          ]}
        />
        {when === 'month' ? <TextField name="monthDay" label="Día del mes" type="number" min={1} max={31} required hint="En los meses cortos, el último día" /> : <TextField name="onDate" label="Fecha" type="date" required />}
      </FormGrid>
      <SubmitButton variant="outline">Crear (queda apagada)</SubmitButton>
    </ActionForm>
  )
}

export function TemplateButton({ template, variables, children }: { template?: Template; variables: Option[]; children: React.ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button type="button" size="sm" variant={template ? 'outline' : 'default'} onClick={() => setOpen(true)}>
        {children}
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title={template ? 'Editar plantilla' : 'Nueva plantilla'} className="max-w-2xl">
        <ActionForm action={saveTemplate} onSuccess={() => setOpen(false)}>
          {template && <input type="hidden" name="id" value={template.id} />}
          <TextField name="name" label="Nombre" required maxLength={80} defaultValue={template?.name} />
          <MessageBody variables={variables} defaultValue={template?.body} rows={7} />
          <SubmitButton>Guardar plantilla</SubmitButton>
        </ActionForm>
      </Modal>
    </>
  )
}

export type SettingsView = {
  minDelaySec: number
  maxDelaySec: number
  randomDelay: boolean
  batchSize: number
  batchPauseMin: number
  startMinute: number
  endMinute: number
  days: number[]
  maxPerHour: number
  maxPerDay: number
  replyDelaySec: number
  maxAttempts: number
  retryDelayMin: number
  autoPauseErrors: number
  duplicateHours: number
  expireHours: number
  optOutKeywords: string
  storeUnknown: boolean
}

const hhmm = (m: number) => `${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

function Days({ value }: { value: number[] }) {
  const error = useFieldError('days')
  return (
    <fieldset className="space-y-1.5">
      <legend className="text-sm font-medium">Días permitidos</legend>
      <div className="flex flex-wrap gap-4">
        {['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'].map((d, i) => (
          <label key={d} className="flex items-center gap-1.5 text-sm">
            <input type="checkbox" name="days" value={i} defaultChecked={value.includes(i)} className="h-4 w-4 rounded border-input" />
            {d}
          </label>
        ))}
      </div>
      {error && <p className="text-xs text-red-600">{error}</p>}
    </fieldset>
  )
}

export function SettingsForm({ s }: { s: SettingsView }) {
  const n = (name: keyof SettingsView, label: string, min: number, max: number, hint?: string) => <TextField name={name} label={label} type="number" min={min} max={max} required defaultValue={String(s[name])} hint={hint} />
  return (
    <ActionForm action={saveSettings} className="space-y-6">
      <section className="space-y-4">
        <h4 className="font-semibold text-gray-900">Intervalo entre mensajes</h4>
        <FormGrid>
          {n('minDelaySec', 'Tiempo mínimo (segundos)', 5, 3600)}
          {n('maxDelaySec', 'Tiempo máximo (segundos)', 5, 7200)}
        </FormGrid>
        <CheckboxField name="randomDelay" label="Intervalo aleatorio entre el mínimo y el máximo (si no, siempre el mínimo)" defaultChecked={s.randomDelay} />
      </section>
      <section className="space-y-4">
        <h4 className="font-semibold text-gray-900">Pausas y velocidad</h4>
        <FormGrid>
          {n('batchSize', 'Mensajes antes de una pausa', 1, 500)}
          {n('batchPauseMin', 'Duración de la pausa (minutos)', 0, 1440, '0 = sin pausas')}
          {n('maxPerHour', 'Máximo por hora', 1, 1000)}
          {n('maxPerDay', 'Máximo por día', 1, 5000)}
          {n('replyDelaySec', 'Espera entre respuestas (segundos)', 1, 60, 'Las respuestas en conversaciones no esperan el horario ni las pausas')}
        </FormGrid>
      </section>
      <section className="space-y-4">
        <h4 className="font-semibold text-gray-900">Horario</h4>
        <FormGrid>
          <TextField name="start" label="Desde" type="time" required defaultValue={hhmm(s.startMinute)} />
          <TextField name="end" label="Hasta" type="time" required defaultValue={hhmm(s.endMinute)} hint="00:00 = medianoche. Hora de la empresa" />
        </FormGrid>
        <Days value={s.days} />
      </section>
      <section className="space-y-4">
        <h4 className="font-semibold text-gray-900">Protección del número</h4>
        <FormGrid>
          {n('maxAttempts', 'Intentos por mensaje', 1, 5)}
          {n('retryDelayMin', 'Espera para reintentar (minutos)', 1, 240, 'Se multiplica por el número de intento')}
          {n('autoPauseErrors', 'Errores seguidos para pausar todo', 1, 50)}
          {n('duplicateHours', 'Bloquear el mismo texto al mismo cliente (horas)', 0, 720, '0 = no comprobar')}
          {n('expireHours', 'Caducidad en cola (horas)', 1, 336)}
          <TextField name="optOutKeywords" label="Palabras de baja" required maxLength={300} defaultValue={s.optOutKeywords} hint="Separadas por comas. Quien escriba solo una de ellas queda excluido" />
        </FormGrid>
        <CheckboxField name="storeUnknown" label="Guardar también las conversaciones con números que no son clientes" defaultChecked={s.storeUnknown} />
      </section>
      <SubmitButton>Guardar configuración</SubmitButton>
    </ActionForm>
  )
}

export function OptOutForm({ customers }: { customers: Option[] }) {
  return (
    <ActionForm action={addOptOut} resetOnSuccess>
      <FormGrid>
        <SelectField name="customerId" label="Cliente" options={customers} placeholder="Elegir cliente…" />
        <TextField name="phone" label="O un teléfono" placeholder="+1 809 000 0000" />
      </FormGrid>
      <TextField name="reason" label="Motivo" maxLength={200} />
      <SubmitButton variant="outline">Excluir de los envíos</SubmitButton>
    </ActionForm>
  )
}
