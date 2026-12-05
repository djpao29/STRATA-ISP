'use client'

import { createContext, useContext, useEffect, useMemo, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'react-hot-toast'
import { CalendarClock, Loader2, RefreshCw, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'
import { cn } from '@/lib/utils'
import { bulkChangeDates, bulkDeleteInvoices, bulkRegenerateInvoices, previewBulkDates, previewBulkDelete, previewBulkRegenerate } from './bulk-actions'
import type { DatesOptions, InvoiceTarget, RegenerateOptions } from '@/lib/invoice-bulk'

type Ctx = { selected: Set<string>; all: boolean; pageIds: string[]; toggle: (id: string) => void; togglePage: () => void; setAll: (v: boolean) => void; clear: () => void }
const Selection = createContext<Ctx | null>(null)
const useSel = () => {
  const c = useContext(Selection)
  if (!c) throw new Error('Falta InvoiceSelection')
  return c
}

export function InvoiceSelection({ pageIds, children }: { pageIds: string[]; children: React.ReactNode }) {
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [all, setAllState] = useState(false)
  const value = useMemo<Ctx>(
    () => ({
      selected,
      all,
      pageIds,
      toggle: (id) => {
        setAllState(false)
        setSelected((s) => {
          const n = new Set(s)
          if (n.has(id)) n.delete(id)
          else n.add(id)
          return n
        })
      },
      togglePage: () => {
        setAllState(false)
        setSelected((s) => (pageIds.every((id) => s.has(id)) ? new Set() : new Set(pageIds)))
      },
      setAll: (v) => {
        setAllState(v)
        if (v) setSelected(new Set(pageIds))
      },
      clear: () => {
        setAllState(false)
        setSelected(new Set())
      },
    }),
    [selected, all, pageIds]
  )
  return <Selection.Provider value={value}>{children}</Selection.Provider>
}

export function PageCheckbox() {
  const { selected, pageIds, togglePage } = useSel()
  return (
    <input
      type="checkbox"
      className="h-4 w-4 cursor-pointer"
      checked={pageIds.length > 0 && pageIds.every((id) => selected.has(id))}
      onChange={togglePage}
      disabled={!pageIds.length}
      aria-label="Seleccionar todas las facturas de esta página"
    />
  )
}

export function RowCheckbox({ id, label }: { id: string; label: string }) {
  const { selected, toggle } = useSel()
  return <input type="checkbox" className="h-4 w-4 cursor-pointer" checked={selected.has(id)} onChange={() => toggle(id)} aria-label={`Seleccionar la factura ${label}`} />
}

const money = (n: number, currency: string) => new Intl.NumberFormat('es-DO', { style: 'currency', currency }).format(n)

type Result = { tone: 'ok' | 'warn'; title: string; lines: string[] }

/** Barra de la lista de facturas: cuántas hay elegidas, eliminar y volver a generar. */
export function InvoiceBulkBar({ total, filter, monthLabel, currency }: { total: number; filter: string; monthLabel: string | null; currency: string }) {
  const { selected, all, pageIds, setAll, clear } = useSel()
  const [dialog, setDialog] = useState<null | 'delete' | 'regen' | 'dates'>(null)
  const [result, setResult] = useState<Result | null>(null)
  const count = all ? total : selected.size
  const target: InvoiceTarget = all ? { filter } : { ids: [...selected] }
  const pageAll = pageIds.length > 0 && pageIds.every((id) => selected.has(id))

  return (
    <div className="space-y-2 rounded-lg border bg-white p-3 shadow-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className={cn('mr-1 text-sm', count ? 'font-semibold text-gray-900' : 'text-gray-500')}>
          {count ? `${count} factura(s) seleccionada(s)` : 'Marca facturas para eliminarlas o volver a generarlas'}
        </span>
        <Button type="button" size="sm" className="bg-red-600 text-white hover:bg-red-700" disabled={!count} onClick={() => setDialog('delete')}>
          <Trash2 className="mr-1 h-4 w-4" /> Eliminar seleccionadas
        </Button>
        <Button type="button" size="sm" className="bg-sky-600 text-white hover:bg-sky-700" disabled={!count} onClick={() => setDialog('regen')}>
          <RefreshCw className="mr-1 h-4 w-4" /> Volver a generar…
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={!count} onClick={() => setDialog('dates')}>
          <CalendarClock className="mr-1 h-4 w-4" /> Cambiar fechas…
        </Button>
        {count > 0 && (
          <button type="button" onClick={clear} className="text-xs text-gray-500 underline hover:text-gray-800">
            Quitar selección
          </button>
        )}
      </div>
      {pageAll && total > pageIds.length && (
        <p className="rounded-md bg-blue-50 px-3 py-2 text-xs text-blue-900">
          {all ? (
            <>
              Están seleccionadas las <strong>{total}</strong> facturas del filtro{monthLabel ? ` (${monthLabel})` : ''}, de todas las páginas.{' '}
              <button type="button" className="font-semibold underline" onClick={clear}>
                Quitar selección
              </button>
            </>
          ) : (
            <>
              Seleccionaste las {pageIds.length} facturas de esta página.{' '}
              <button type="button" className="font-semibold underline" onClick={() => setAll(true)}>
                Seleccionar las {total} facturas del filtro{monthLabel ? ` (${monthLabel})` : ''}
              </button>
            </>
          )}
        </p>
      )}
      {result && (
        <div className={cn('rounded-md border px-3 py-2 text-sm', result.tone === 'ok' ? 'border-green-200 bg-green-50 text-green-900' : 'border-amber-200 bg-amber-50 text-amber-900')}>
          <div className="flex justify-between gap-2">
            <strong>{result.title}</strong>
            <button type="button" onClick={() => setResult(null)} aria-label="Cerrar" className="text-gray-500">
              ×
            </button>
          </div>
          {result.lines.length > 0 && (
            <ul className="mt-1 list-disc pl-5 text-xs">
              {result.lines.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      <DeleteDialog open={dialog === 'delete'} target={target} currency={currency} onClose={() => setDialog(null)} onDone={(r) => (setResult(r), setDialog(null), clear())} />
      <DatesDialog open={dialog === 'dates'} target={target} onClose={() => setDialog(null)} onDone={(r) => (setResult(r), setDialog(null), clear())} />
      <RegenerateDialog open={dialog === 'regen'} target={target} currency={currency} onClose={() => setDialog(null)} onDone={(r) => (setResult(r), setDialog(null), clear())} />
    </div>
  )
}

type DeletePreview = Extract<Awaited<ReturnType<typeof previewBulkDelete>>, { ok: true }>

function DeleteDialog({ open, target, currency, onClose, onDone }: { open: boolean; target: InvoiceTarget; currency: string; onClose: () => void; onDone: (r: Result) => void }) {
  const router = useRouter()
  const [preview, setPreview] = useState<DeletePreview | null>(null)
  const [error, setError] = useState('')
  const [loading, startLoading] = useTransition()
  const [saving, startSaving] = useTransition()
  const key = JSON.stringify(target)

  useEffect(() => {
    if (!open) return
    setPreview(null)
    setError('')
    startLoading(async () => {
      const r = await previewBulkDelete(JSON.parse(key))
      if ('error' in r) setError(r.error)
      else setPreview(r)
    })
  }, [open, key])

  const run = () =>
    startSaving(async () => {
      const r = await bulkDeleteInvoices(JSON.parse(key))
      if ('error' in r) return void toast.error(r.error)
      toast.success(`${r.deleted} factura(s) eliminada(s)`)
      onDone({
        tone: r.keptWithPayments ? 'warn' : 'ok',
        title: `${r.deleted} factura(s) eliminada(s) de ${r.selected} seleccionada(s).`,
        lines: [
          ...(r.notices ? [`${r.notices} aviso(s) de WhatsApp en cola sobre esas facturas se cancelaron.`] : []),
          ...(r.keptWithPayments ? [`${r.keptWithPayments} no se eliminaron porque tienen pagos: ${r.keptNames.join(', ')}${r.keptWithPayments > r.keptNames.length ? '…' : ''}`] : []),
        ],
      })
      router.refresh()
    })

  return (
    <Modal open={open} onClose={onClose} title="Eliminar facturas seleccionadas">
      <div className="space-y-3 p-5 text-sm">
        {loading && (
          <p className="flex items-center gap-2 text-gray-600">
            <Loader2 className="h-4 w-4 animate-spin" /> Revisando las facturas…
          </p>
        )}
        {error && <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-red-700">{error}</p>}
        {preview && (
          <>
            <p>
              Se eliminarán <strong>{preview.deletable}</strong> de {preview.selected} factura(s), por {money(preview.amount, currency)} en total.
            </p>
            {preview.withPayments > 0 && (
              <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">
                {preview.withPayments} tienen pagos registrados y <strong>no se eliminan</strong>: {preview.withPaymentsNames.join(', ')}
                {preview.withPayments > preview.withPaymentsNames.length ? '…' : ''}. Para pasarlas a otro mes usa «Volver a generar…».
              </p>
            )}
            {preview.queuedNotices > 0 && <p className="text-xs text-gray-600">Se cancelan {preview.queuedNotices} aviso(s) de WhatsApp aún en cola sobre esas facturas.</p>}
            <p className="text-xs text-gray-500">No se tocan clientes, servicios, pagos ni el MikroTik. Queda registrado en la auditoría. No se puede deshacer.</p>
          </>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
            Cancelar
          </Button>
          <Button type="button" className="bg-red-600 text-white hover:bg-red-700" disabled={!preview || !preview.deletable || saving} onClick={run}>
            {saving && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            Eliminar {preview?.deletable ?? ''} factura(s)
          </Button>
        </div>
      </div>
    </Modal>
  )
}

type RegenPreview = Extract<Awaited<ReturnType<typeof previewBulkRegenerate>>, { ok: true }>

function previousMonth() {
  const d = new Date()
  const p = new Date(Date.UTC(d.getFullYear(), d.getMonth() - 1, 1))
  return p.toISOString().slice(0, 7)
}

function RegenerateDialog({ open, target, currency, onClose, onDone }: { open: boolean; target: InvoiceTarget; currency: string; onClose: () => void; onDone: (r: Result) => void }) {
  const router = useRouter()
  const [opts, setOpts] = useState<RegenerateOptions>({
    month: previousMonth(),
    dueDate: '',
    suspendDate: null,
    suspendMode: 'zone',
    amount: 'same',
    deleteSelected: true,
    moveWithPayments: true,
    notify: false,
  })
  const [preview, setPreview] = useState<RegenPreview | null>(null)
  const [error, setError] = useState('')
  const [loading, startLoading] = useTransition()
  const [saving, startSaving] = useTransition()
  const key = JSON.stringify(target)
  const optKey = JSON.stringify(opts)
  const ready = !!opts.month && !!opts.dueDate && (opts.suspendMode !== 'date' || !!opts.suspendDate)
  const set = <K extends keyof RegenerateOptions>(k: K, v: RegenerateOptions[K]) => setOpts((o) => ({ ...o, [k]: v }))

  useEffect(() => {
    if (!open || !ready) {
      setPreview(null)
      return
    }
    setError('')
    const t = setTimeout(
      () =>
        startLoading(async () => {
          const r = await previewBulkRegenerate(JSON.parse(key), JSON.parse(optKey))
          if ('error' in r) {
            setError(r.error)
            setPreview(null)
          } else setPreview(r)
        }),
      250
    )
    return () => clearTimeout(t)
  }, [open, key, optKey, ready])

  const run = () =>
    startSaving(async () => {
      const r = await bulkRegenerateInvoices(JSON.parse(key), opts)
      if ('error' in r) return void toast.error(r.error)
      toast.success(`${r.created} factura(s) de ${r.month} generada(s)`)
      onDone({
        tone: r.skippedCount ? 'warn' : 'ok',
        title: `Listo: ${r.created} factura(s) de ${r.month} generada(s) por ${money(r.createdAmount, currency)}.`,
        lines: [
          ...(r.deleted ? [`${r.deleted} factura(s) elegida(s) sin pagos eliminada(s).`] : []),
          ...(r.moved ? [`${r.moved} factura(s) con pagos pasada(s) a ${r.month}, con su monto y su pago intactos.`] : []),
          ...(r.cancelledNotices ? [`${r.cancelledNotices} aviso(s) de WhatsApp en cola cancelado(s).`] : []),
          ...(r.skippedCount ? [`${r.skippedCount} cliente(s) sin factura nueva:`, ...r.skipped] : []),
        ],
      })
      router.refresh()
    })

  return (
    <Modal open={open} onClose={onClose} title="Volver a generar facturas" className="max-w-xl">
      <div className="space-y-3 p-5 text-sm">
        <p className="text-gray-600">Para los clientes de las facturas seleccionadas. Un cliente que ya tiene factura de ese mes no recibe otra.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="text-gray-700">Mes que se factura</span>
            <input type="month" value={opts.month} onChange={(e) => set('month', e.target.value)} className="mt-1 h-10 w-full rounded-md border px-2" />
          </label>
          <label className="block">
            <span className="text-gray-700">Fecha límite de pago</span>
            <input type="date" value={opts.dueDate} onChange={(e) => set('dueDate', e.target.value)} className="mt-1 h-10 w-full rounded-md border px-2" />
          </label>
        </div>
        <CutChoice
          mode={opts.suspendMode ?? 'zone'}
          date={opts.suspendDate ?? ''}
          onMode={(m) => set('suspendMode', m)}
          onDate={(d) => set('suspendDate', d || null)}
        />
        <fieldset className="space-y-1">
          <legend className="text-gray-700">Monto de cada factura</legend>
          <label className="flex items-center gap-2">
            <input type="radio" checked={opts.amount === 'same'} onChange={() => set('amount', 'same')} /> El mismo de la factura seleccionada
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" checked={opts.amount === 'plan'} onChange={() => set('amount', 'plan')} /> El precio actual de sus planes activos
          </label>
        </fieldset>
        <div className="space-y-1.5 rounded-md border bg-gray-50 p-3">
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5" checked={opts.deleteSelected} onChange={(e) => set('deleteSelected', e.target.checked)} />
            <span>Eliminar primero las seleccionadas que no tienen pagos (las del mes equivocado)</span>
          </label>
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5" checked={opts.moveWithPayments} onChange={(e) => set('moveWithPayments', e.target.checked)} />
            <span>Pasar al nuevo mes las seleccionadas que ya tienen pagos (conservan monto y pago; no se les crea otra)</span>
          </label>
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5" checked={opts.notify} onChange={(e) => set('notify', e.target.checked)} />
            <span>Avisar por WhatsApp de las facturas nuevas («Factura pendiente»)</span>
          </label>
        </div>
        {!ready && <p className="text-xs text-amber-800">Elige el mes y la fecha límite de pago para ver qué se hará.</p>}
        {loading && (
          <p className="flex items-center gap-2 text-gray-600">
            <Loader2 className="h-4 w-4 animate-spin" /> Calculando…
          </p>
        )}
        {error && <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-red-700">{error}</p>}
        {preview && !loading && (
          <div className="rounded-md border border-sky-200 bg-sky-50 px-3 py-2">
            <p className="font-medium text-sky-900">
              {preview.selected} factura(s) de {preview.customers} cliente(s):
            </p>
            <ul className="mt-1 list-disc pl-5 text-sky-900">
              {preview.delete > 0 && <li>Se eliminan {preview.delete} sin pagos.</li>}
              {preview.move > 0 && <li>{preview.move} con pagos pasan a {preview.month} (monto y pago intactos).</li>}
              {preview.withPaymentsKept > 0 && <li>{preview.withPaymentsKept} con pagos se quedan como están.</li>}
              <li>
                Se generan <strong>{preview.create}</strong> factura(s) de {preview.month} por {money(preview.createAmount, currency)}.
              </li>
              {preview.skipped > 0 && <li>{preview.skipped} cliente(s) no reciben factura nueva.</li>}
              {preview.queuedNotices > 0 && <li>Se cancelan {preview.queuedNotices} aviso(s) de WhatsApp en cola de las facturas eliminadas.</li>}
            </ul>
            {preview.skippedSample.length > 0 && (
              <details className="mt-1 text-xs text-sky-900">
                <summary className="cursor-pointer">Ver por qué</summary>
                <ul className="list-disc pl-5">
                  {preview.skippedSample.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}
        <p className="text-xs text-gray-500">No se tocan clientes, servicios, pagos ni el MikroTik. Todo se hace de una vez (si algo falla, no se cambia nada) y queda en la auditoría.</p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
            Cancelar
          </Button>
          <Button type="button" className="bg-sky-600 text-white hover:bg-sky-700" disabled={!preview || loading || saving || (!preview.create && !preview.move && !preview.delete)} onClick={run}>
            {saving && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            Confirmar
          </Button>
        </div>
      </div>
    </Modal>
  )
}

/** Cómo se fija la fecha de corte: según la zona de cada cliente (recomendado), una fecha, o sin corte. */
function CutChoice({ mode, date, onMode, onDate, keep }: { mode: string; date: string; onMode: (m: never) => void; onDate: (d: string) => void; keep?: boolean }) {
  return (
    <fieldset className="space-y-1">
      <legend className="text-gray-700">Fecha de corte</legend>
      {keep && (
        <label className="flex items-center gap-2">
          <input type="radio" checked={mode === 'keep'} onChange={() => onMode('keep' as never)} /> No cambiarla
        </label>
      )}
      <label className="flex items-center gap-2">
        <input type="radio" checked={mode === 'zone'} onChange={() => onMode('zone' as never)} /> Según la zona de cada cliente (su día y hora de corte)
      </label>
      <label className="flex flex-wrap items-center gap-2">
        <input type="radio" checked={mode === 'date'} onChange={() => onMode('date' as never)} /> Esta fecha:
        <input type="date" value={date} onChange={(e) => (onMode('date' as never), onDate(e.target.value))} className="h-8 rounded-md border px-2" aria-label="Fecha de corte" />
        <span className="text-xs text-gray-500">(a la hora de corte de la zona de cada cliente)</span>
      </label>
      <label className="flex items-center gap-2">
        <input type="radio" checked={mode === 'none'} onChange={() => onMode('none' as never)} /> Sin corte (estas facturas nunca cortan el servicio)
      </label>
    </fieldset>
  )
}

type DatesPreview = Extract<Awaited<ReturnType<typeof previewBulkDates>>, { ok: true }>

/** Cambiar la fecha límite de pago y la fecha de corte de las facturas sin pagar elegidas. */
function DatesDialog({ open, target, onClose, onDone }: { open: boolean; target: InvoiceTarget; onClose: () => void; onDone: (r: Result) => void }) {
  const router = useRouter()
  const [opts, setOpts] = useState<DatesOptions>({ dueDate: null, suspend: 'zone', suspendDate: null })
  const [accept, setAccept] = useState(false)
  const [preview, setPreview] = useState<DatesPreview | null>(null)
  const [error, setError] = useState('')
  const [loading, startLoading] = useTransition()
  const [saving, startSaving] = useTransition()
  const key = JSON.stringify(target)
  const optKey = JSON.stringify(opts)
  const ready = (opts.suspend !== 'date' || !!opts.suspendDate) && (opts.suspend !== 'keep' || !!opts.dueDate)

  useEffect(() => {
    setAccept(false)
    if (!open || !ready) {
      setPreview(null)
      return
    }
    setError('')
    const t = setTimeout(
      () =>
        startLoading(async () => {
          const r = await previewBulkDates(JSON.parse(key), JSON.parse(optKey))
          if ('error' in r) {
            setError(r.error)
            setPreview(null)
          } else setPreview(r)
        }),
      250
    )
    return () => clearTimeout(t)
  }, [open, key, optKey, ready])

  const run = () =>
    startSaving(async () => {
      const r = await bulkChangeDates(JSON.parse(key), opts, accept)
      if ('error' in r) return void toast.error(r.error)
      toast.success(`Fechas cambiadas en ${r.changed} factura(s)`)
      onDone({
        tone: r.excluded || r.noZone ? 'warn' : 'ok',
        title: `Fechas cambiadas en ${r.changed} factura(s).`,
        lines: [
          ...(r.immediateCuts ? [`El corte automático cortará en el próximo minuto a ${r.immediateCuts} cliente(s).`] : []),
          ...(r.excluded ? [`${r.excluded} pagada(s) o anulada(s) no se tocaron.`] : []),
          ...(r.noZone ? [`${r.noZone} cliente(s) sin zona quedaron sin fecha de corte.`] : []),
        ],
      })
      router.refresh()
    })

  return (
    <Modal open={open} onClose={onClose} title="Cambiar fechas de las facturas" className="max-w-xl">
      <div className="space-y-3 p-5 text-sm">
        <p className="text-gray-600">Solo se cambian las que están sin pagar. El monto, los pagos y el resto de la factura no cambian.</p>
        <label className="block">
          <span className="text-gray-700">Nueva fecha límite de pago (vacía = no cambiarla)</span>
          <input
            type="date"
            value={opts.dueDate ?? ''}
            onChange={(e) => setOpts((o) => ({ ...o, dueDate: e.target.value || null }))}
            className="mt-1 h-10 w-full rounded-md border px-2"
          />
        </label>
        <CutChoice
          keep
          mode={opts.suspend}
          date={opts.suspendDate ?? ''}
          onMode={(m) => setOpts((o) => ({ ...o, suspend: m }))}
          onDate={(d) => setOpts((o) => ({ ...o, suspendDate: d || null }))}
        />
        {loading && (
          <p className="flex items-center gap-2 text-gray-600">
            <Loader2 className="h-4 w-4 animate-spin" /> Calculando…
          </p>
        )}
        {error && <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-red-700">{error}</p>}
        {preview && !loading && (
          <div className="space-y-2">
            <div className="rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-sky-900">
              <p>
                Se cambian <strong>{preview.change}</strong> de {preview.selected} factura(s){preview.excluded ? ` (${preview.excluded} pagadas o anuladas no se tocan)` : ''}.
              </p>
              <p>
                {preview.withCut} quedan con fecha de corte{preview.firstCut ? ` (la primera, ${preview.firstCut})` : ''}; {preview.withoutCut} sin corte
                {preview.noZone ? `, de ellas ${preview.noZone} porque el cliente no tiene zona` : ''}.
              </p>
            </div>
            {preview.immediateCuts > 0 ? (
              <div className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-red-800">
                <p className="font-semibold">Con estas fechas, el corte automático cortará en el próximo minuto a {preview.immediateCuts} cliente(s).</p>
                <p className="text-xs">
                  {preview.immediateSample.join(', ')}
                  {preview.immediateCuts > preview.immediateSample.length ? '…' : ''}
                </p>
                <label className="mt-2 flex items-start gap-2">
                  <input type="checkbox" className="mt-0.5" checked={accept} onChange={(e) => setAccept(e.target.checked)} />
                  <span>Entiendo que se les cortará el servicio enseguida.</span>
                </label>
              </div>
            ) : (
              <p className="text-xs text-green-800">Con estas fechas no se corta a nadie ahora; el corte llegará en su fecha y hora.</p>
            )}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
            Cancelar
          </Button>
          <Button type="button" className="bg-sky-600 text-white hover:bg-sky-700" disabled={!preview || loading || saving || !preview.change || (preview.immediateCuts > 0 && !accept)} onClick={run}>
            {saving && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            Cambiar fechas
          </Button>
        </div>
      </div>
    </Modal>
  )
}
