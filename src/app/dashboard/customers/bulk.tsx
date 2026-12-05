'use client'

import { createContext, useContext, useMemo, useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { toast } from 'react-hot-toast'
import { ArrowLeftRight, BarChart3, ChevronDown, FileText, KeyRound, LifeBuoy, Loader2, MapPin, MapPinned, Power, PowerOff, Receipt, Trash2, UserCog as UserPen, Ban, Wrench } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { customerHref } from '@/lib/customer-list'
import { cn } from '@/lib/utils'
import { bulkDelete, bulkInvoice, bulkStatus, bulkZone, pingCustomer, type BulkResult, type BulkTarget, type DeleteOptions } from './bulk-actions'

type Ctx = {
  selected: Set<string>
  /** Elegidos todos los clientes del filtro (todas las páginas), no solo los marcados. */
  all: boolean
  toggle: (id: string) => void
  togglePage: () => void
  setAll: (v: boolean) => void
  clear: () => void
  pageIds: string[]
}

const SelectionContext = createContext<Ctx | null>(null)
const useSelection = () => {
  const c = useContext(SelectionContext)
  if (!c) throw new Error('Falta BulkProvider')
  return c
}

export function BulkProvider({ pageIds, children }: { pageIds: string[]; children: React.ReactNode }) {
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
  return <SelectionContext.Provider value={value}>{children}</SelectionContext.Provider>
}

export function SelectPageCheckbox() {
  const { selected, pageIds, togglePage } = useSelection()
  const checked = pageIds.length > 0 && pageIds.every((id) => selected.has(id))
  return <input type="checkbox" checked={checked} onChange={togglePage} disabled={!pageIds.length} aria-label="Seleccionar todos los clientes de esta página" className="h-4 w-4 cursor-pointer" />
}

export function RowCheckbox({ id, name }: { id: string; name: string }) {
  const { selected, toggle } = useSelection()
  return <input type="checkbox" checked={selected.has(id)} onChange={() => toggle(id)} aria-label={`Seleccionar a ${name}`} className="h-4 w-4 cursor-pointer" />
}

export type BulkRow = { id: string; name: string; coordinates: string | null }

type Dialog = null | 'invoice' | 'activate' | 'suspend' | 'cancel' | 'zone' | 'delete'

const square = 'h-9 gap-1.5 px-3 text-xs font-semibold text-white shadow-sm disabled:opacity-40'

/**
 * Barra de acciones de la lista de clientes: acciones para uno o muchos clientes a la vez
 * (factura, activar, desactivar, zona, retirar, eliminar) y acciones de un solo cliente
 * (editar, ticket, tráfico, ping, ubicación, pagos, clave PPPoE).
 */
export function BulkBar({
  rows,
  total,
  filter,
  back,
  zones,
  canWrite,
  canBilling,
  canMonitor,
  canAdmin,
}: {
  rows: BulkRow[]
  total: number
  filter: string
  back: string
  zones: Array<{ id: string; name: string }>
  canWrite: boolean
  canBilling: boolean
  canMonitor: boolean
  canAdmin: boolean
}) {
  const { selected, all, setAll, clear, pageIds } = useSelection()
  const router = useRouter()
  const [dialog, setDialog] = useState<Dialog>(null)
  const [result, setResult] = useState<BulkResult | null>(null)
  const [busy, start] = useTransition()

  const count = all ? total : selected.size
  const target: BulkTarget = all ? { filter } : { ids: [...selected] }
  const one = !all && selected.size === 1 ? rows.find((r) => selected.has(r.id)) ?? null : null
  const pageAll = pageIds.length > 0 && pageIds.every((id) => selected.has(id))
  const oneTitle = one ? undefined : 'Elige un solo cliente'

  const run = (fn: () => Promise<BulkResult>) =>
    start(async () => {
      const r = await fn()
      setResult(r)
      if (r.error) toast.error(r.error)
      else {
        toast[r.ok ? 'success' : 'error'](r.message ?? 'Listo', { duration: 8000 })
        setDialog(null)
        clear()
        router.refresh()
      }
    })

  const ping = () =>
    one &&
    start(async () => {
      const r = await pingCustomer(one.id)
      setResult(r.ok ? { ok: true, message: `Ping a ${one.name}: ${r.message}` } : r)
      if (r.error) toast.error(r.error)
    })

  return (
    <div className="space-y-2 border-b border-gray-100 px-4 py-3 print:hidden">
      <div className="flex flex-wrap items-center gap-2">
        <span className={cn('mr-1 text-sm', count ? 'font-semibold text-gray-900' : 'text-gray-500')}>
          {count ? `${count} seleccionado(s)` : 'Marca clientes para ver las acciones'}
        </span>
        {canBilling && (
          <Button type="button" className={cn(square, 'bg-sky-600 hover:bg-sky-700')} disabled={!count || busy} onClick={() => setDialog('invoice')} title="Generar factura">
            <Receipt className="h-4 w-4" /> Generar factura
          </Button>
        )}
        {canWrite && (
          <>
            <Button type="button" className={cn(square, 'bg-green-600 hover:bg-green-700')} disabled={!count || busy} onClick={() => setDialog('activate')} title="Activar cliente">
              <Power className="h-4 w-4" /> Activar
            </Button>
            <Button type="button" className={cn(square, 'bg-orange-500 hover:bg-orange-600')} disabled={!count || busy} onClick={() => setDialog('suspend')} title="Desactivar cliente">
              <PowerOff className="h-4 w-4" /> Desactivar
            </Button>
          </>
        )}
        {canWrite && (
          <Button asChild={!!one} type="button" className={cn(square, 'bg-emerald-600 hover:bg-emerald-700')} disabled={!one} title={oneTitle ?? 'Editar cliente'}>
            {one ? (
              <Link href={`/dashboard/customers/${one.id}/edit?back=${encodeURIComponent(back)}`}>
                <UserPen className="h-4 w-4" /> Editar
              </Link>
            ) : (
              <span>
                <UserPen className="h-4 w-4" /> Editar
              </span>
            )}
          </Button>
        )}
        <Button asChild={!!one} type="button" className={cn(square, 'bg-teal-600 hover:bg-teal-700')} disabled={!one} title={oneTitle ?? 'Agregar ticket'}>
          {one ? (
            <Link href={`/dashboard/support/new?customerId=${one.id}`}>
              <LifeBuoy className="h-4 w-4" /> Ticket
            </Link>
          ) : (
            <span>
              <LifeBuoy className="h-4 w-4" /> Ticket
            </span>
          )}
        </Button>
        {canMonitor && (
          <>
            <Button asChild={!!one} type="button" className={cn(square, 'bg-blue-600 hover:bg-blue-700')} disabled={!one} title={oneTitle ?? 'Ver tráfico del cliente'}>
              {one ? (
                <Link href={`/dashboard/customers/traffic?q=${encodeURIComponent(one.name)}`}>
                  <BarChart3 className="h-4 w-4" /> Tráfico
                </Link>
              ) : (
                <span>
                  <BarChart3 className="h-4 w-4" /> Tráfico
                </span>
              )}
            </Button>
            <Button type="button" className={cn(square, 'bg-indigo-600 hover:bg-indigo-700')} disabled={!one || busy} onClick={ping} title={oneTitle ?? 'Ping al cliente desde su MikroTik'}>
              {busy && one ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowLeftRight className="h-4 w-4" />} Ping
            </Button>
          </>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" className={cn(square, 'bg-slate-700 hover:bg-slate-800')} disabled={!count || busy}>
              <Wrench className="h-4 w-4" /> Herramientas <ChevronDown className="h-3.5 w-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            <DropdownMenuItem disabled={!one?.coordinates} asChild={!!one?.coordinates}>
              {one?.coordinates ? (
                <a href={`https://www.google.com/maps?q=${encodeURIComponent(one.coordinates)}`} target="_blank" rel="noreferrer" className="flex cursor-pointer gap-2">
                  <MapPin className="h-4 w-4" /> Ver ubicación en Google Maps
                </a>
              ) : (
                <span className="flex gap-2">
                  <MapPin className="h-4 w-4" /> {one ? 'Sin ubicación guardada' : 'Ver ubicación (un solo cliente)'}
                </span>
              )}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!one} asChild={!!one}>
              {one ? (
                <Link href={customerHref(one.id, back, 'facturas')} className="flex cursor-pointer gap-2">
                  <FileText className="h-4 w-4" /> Ver historial de pagos
                </Link>
              ) : (
                <span className="flex gap-2">
                  <FileText className="h-4 w-4" /> Historial de pagos (un solo cliente)
                </span>
              )}
            </DropdownMenuItem>
            {canWrite && (
              <DropdownMenuItem disabled={!one} asChild={!!one}>
                {one ? (
                  <Link href={customerHref(one.id, back, 'servicios')} className="flex cursor-pointer gap-2">
                    <KeyRound className="h-4 w-4" /> Cambiar clave PPPoE o el servicio
                  </Link>
                ) : (
                  <span className="flex gap-2">
                    <KeyRound className="h-4 w-4" /> Cambiar clave PPPoE (un solo cliente)
                  </span>
                )}
              </DropdownMenuItem>
            )}
            {canWrite && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => setDialog('zone')} className="flex cursor-pointer gap-2">
                  <MapPinned className="h-4 w-4" /> Cambiar de zona
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setDialog('cancel')} className="flex cursor-pointer gap-2 text-orange-700">
                  <Ban className="h-4 w-4" /> Retirar cliente(s)
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setDialog('delete')} className="flex cursor-pointer gap-2 text-red-700">
                  <Trash2 className="h-4 w-4" /> Eliminar cliente(s)
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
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
              Están seleccionados los <strong>{total}</strong> clientes del filtro actual, de todas las páginas.{' '}
              <button type="button" className="font-semibold underline" onClick={clear}>
                Quitar selección
              </button>
            </>
          ) : (
            <>
              Seleccionaste los {pageIds.length} clientes de esta página.{' '}
              <button type="button" className="font-semibold underline" onClick={() => setAll(true)}>
                Seleccionar los {total} clientes del filtro
              </button>
            </>
          )}
        </p>
      )}

      {result && (result.message || result.error) && (
        <div className={cn('rounded-md border px-3 py-2 text-xs', result.error || !result.ok ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-green-200 bg-green-50 text-green-900')}>
          <div className="flex justify-between gap-2">
            <span>{result.error ?? result.message}</span>
            <button type="button" className="text-gray-500 hover:text-gray-800" onClick={() => setResult(null)} aria-label="Cerrar">
              ×
            </button>
          </div>
          {!!result.errors?.length && (
            <ul className="mt-1 list-disc pl-4">
              {result.errors.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      <ConfirmDialog
        open={dialog === 'activate'}
        title={`Activar ${count} cliente(s)`}
        text="Los suspendidos o retirados se reconectan en su MikroTik. Los que ya están activos no cambian."
        confirm="Activar"
        color="bg-green-600 hover:bg-green-700"
        busy={busy}
        onClose={() => setDialog(null)}
        onConfirm={() => run(() => bulkStatus(target, 'ACTIVE'))}
      />
      <ConfirmDialog
        open={dialog === 'suspend'}
        title={`Desactivar ${count} cliente(s)`}
        text="Los activos se suspenden y se les corta el servicio en su MikroTik. Los que no están activos no cambian."
        confirm="Desactivar"
        color="bg-orange-500 hover:bg-orange-600"
        busy={busy}
        onClose={() => setDialog(null)}
        onConfirm={() => run(() => bulkStatus(target, 'SUSPENDED'))}
      />
      <ConfirmDialog
        open={dialog === 'cancel'}
        title={`Retirar ${count} cliente(s)`}
        text="Se les corta el servicio en su MikroTik y quedan como retirados. Sus facturas y pagos se conservan."
        confirm="Retirar"
        color="bg-orange-600 hover:bg-orange-700"
        busy={busy}
        onClose={() => setDialog(null)}
        onConfirm={() => run(() => bulkStatus(target, 'CANCELLED'))}
      />
      <DeleteDialog open={dialog === 'delete'} count={count} canAdmin={canAdmin} busy={busy} onClose={() => setDialog(null)} onConfirm={(o) => run(() => bulkDelete(target, o))} />
      <ZoneDialog open={dialog === 'zone'} count={count} zones={zones} busy={busy} onClose={() => setDialog(null)} onConfirm={(z) => run(() => bulkZone(target, z))} />
      <InvoiceDialog open={dialog === 'invoice'} count={count} busy={busy} onClose={() => setDialog(null)} onConfirm={(d) => run(() => bulkInvoice(target, d))} />
    </div>
  )
}

function ConfirmDialog(p: { open: boolean; title: string; text: string; confirm: string; color: string; busy: boolean; onClose: () => void; onConfirm: () => void }) {
  return (
    <Modal open={p.open} onClose={p.onClose} title={p.title}>
      <div className="space-y-4 p-5">
        <p className="text-sm text-gray-700">{p.text}</p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={p.onClose} disabled={p.busy}>
            Cancelar
          </Button>
          <Button type="button" className={cn('text-white', p.color)} onClick={p.onConfirm} disabled={p.busy}>
            {p.busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            {p.confirm}
          </Button>
        </div>
      </div>
    </Modal>
  )
}

function DeleteDialog(p: { open: boolean; count: number; canAdmin: boolean; busy: boolean; onClose: () => void; onConfirm: (o: DeleteOptions) => void }) {
  const [router, setRouter] = useState(false)
  const [withBilling, setWithBilling] = useState(false)
  const [typed, setTyped] = useState('')
  const needsWord = router || withBilling
  return (
    <Modal open={p.open} onClose={p.onClose} title={`Eliminar ${p.count} cliente(s)`}>
      <div className="space-y-4 p-5 text-sm">
        <p className="text-gray-700">No se puede deshacer. ¿De dónde quieres borrarlos?</p>
        <fieldset className="space-y-2">
          <label className="flex items-start gap-2">
            <input type="radio" checked={!router} onChange={() => setRouter(false)} className="mt-1" />
            <span>
              <strong>Solo del panel.</strong> En el MikroTik su usuario PPPoE o su cola siguen como están.
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input type="radio" checked={router} onChange={() => setRouter(true)} className="mt-1" />
            <span>
              <strong>Del panel y del MikroTik.</strong> Se borra su usuario PPPoE (y se cierra su sesión) o su cola simple y su IP de la lista de cortes. Si el
              router no responde o no confirma, ese cliente no se borra del panel.
            </span>
          </label>
        </fieldset>
        {p.canAdmin ? (
          <label className="flex items-start gap-2 rounded-md border border-red-200 bg-red-50 p-3 text-red-900">
            <input type="checkbox" checked={withBilling} onChange={(e) => setWithBilling(e.target.checked)} className="mt-1" />
            <span>
              <strong>Borrar también sus facturas y pagos.</strong> Sin esto, los clientes con facturas o pagos no se eliminan. Sus cobros desaparecen de los
              reportes de caja y de cuentas por cobrar.
            </span>
          </label>
        ) : (
          <p className="text-xs text-gray-500">Los clientes con facturas o pagos no se eliminan; un administrador puede borrarlos con su historial.</p>
        )}
        {needsWord && (
          <label className="block text-xs text-gray-700">
            Escribe <strong>ELIMINAR</strong> para confirmar
            <input value={typed} onChange={(e) => setTyped(e.target.value)} className="mt-1 h-9 w-full rounded-md border px-3 text-sm" autoComplete="off" />
          </label>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={p.onClose} disabled={p.busy}>
            Cancelar
          </Button>
          <Button
            type="button"
            className="bg-red-600 text-white hover:bg-red-700"
            disabled={p.busy || (needsWord && typed.trim().toUpperCase() !== 'ELIMINAR')}
            onClick={() => p.onConfirm({ router, withBilling: p.canAdmin && withBilling })}
          >
            {p.busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            Eliminar
          </Button>
        </div>
      </div>
    </Modal>
  )
}

function ZoneDialog(p: { open: boolean; count: number; zones: Array<{ id: string; name: string }>; busy: boolean; onClose: () => void; onConfirm: (zoneId: string) => void }) {
  const [zoneId, setZoneId] = useState('')
  return (
    <Modal open={p.open} onClose={p.onClose} title={`Cambiar de zona ${p.count} cliente(s)`}>
      <div className="space-y-4 p-5">
        <select value={zoneId} onChange={(e) => setZoneId(e.target.value)} className="h-10 w-full rounded-md border px-3 text-sm" aria-label="Zona nueva">
          <option value="">Elige la zona…</option>
          {p.zones.map((z) => (
            <option key={z.id} value={z.id}>
              {z.name}
            </option>
          ))}
        </select>
        <p className="text-xs text-gray-500">Las facturas ya emitidas no cambian: la nueva zona los factura desde su próximo ciclo.</p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={p.onClose} disabled={p.busy}>
            Cancelar
          </Button>
          <Button type="button" onClick={() => p.onConfirm(zoneId)} disabled={p.busy || !zoneId}>
            {p.busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            Mover
          </Button>
        </div>
      </div>
    </Modal>
  )
}

function InvoiceDialog(p: {
  open: boolean
  count: number
  busy: boolean
  onClose: () => void
  onConfirm: (d: { month: string; description: string; dueDate: string; mode: 'plan' | 'fixed'; amount?: number; suspend: 'zone' | 'date' | 'none'; suspendDate: string | null }) => void
}) {
  // Sin valores por adelantado: el mes y el vencimiento se eligen a propósito (así no se factura el mes equivocado).
  const [month, setMonth] = useState('')
  const [description, setDescription] = useState('')
  const [dueDate, setDueDate] = useState('')
  const pickMonth = (ym: string) => {
    setMonth(ym)
    if (!ym) return
    const [y, m] = ym.split('-').map(Number)
    const label = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('es-DO', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    setDescription(`Servicio de internet ${label}`)
  }
  const [mode, setMode] = useState<'plan' | 'fixed'>('plan')
  const [suspend, setSuspend] = useState<'zone' | 'date' | 'none'>('zone')
  const [cutDate, setCutDate] = useState('')
  const [amount, setAmount] = useState('')
  return (
    <Modal open={p.open} onClose={p.onClose} title={`Generar factura a ${p.count} cliente(s)`}>
      <div className="space-y-3 p-5 text-sm">
        <label className="block">
          <span className="text-gray-700">Mes que se factura</span>
          <input type="month" value={month} onChange={(e) => pickMonth(e.target.value)} className="mt-1 h-10 w-full rounded-md border px-3" />
        </label>
        <label className="block">
          <span className="text-gray-700">Descripción</span>
          <input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={300} className="mt-1 h-10 w-full rounded-md border px-3" />
        </label>
        <label className="block">
          <span className="text-gray-700">Fecha límite de pago</span>
          <input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="mt-1 h-10 w-full rounded-md border px-3" />
        </label>
        <fieldset className="space-y-1">
          <legend className="text-gray-700">Monto</legend>
          <label className="flex items-center gap-2">
            <input type="radio" checked={mode === 'plan'} onChange={() => setMode('plan')} /> El precio de los planes activos de cada cliente
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" checked={mode === 'fixed'} onChange={() => setMode('fixed')} /> El mismo monto para todos
            {mode === 'fixed' && <input type="number" min="0.01" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className="h-8 w-28 rounded-md border px-2" aria-label="Monto" />}
          </label>
        </fieldset>
        <fieldset className="space-y-1">
          <legend className="text-gray-700">Fecha de corte</legend>
          <label className="flex items-center gap-2">
            <input type="radio" checked={suspend === 'zone'} onChange={() => setSuspend('zone')} /> Según la zona de cada cliente (su día y hora de corte)
          </label>
          <label className="flex flex-wrap items-center gap-2">
            <input type="radio" checked={suspend === 'date'} onChange={() => setSuspend('date')} /> Esta fecha:
            <input type="date" value={cutDate} onChange={(e) => (setSuspend('date'), setCutDate(e.target.value))} className="h-8 rounded-md border px-2" aria-label="Fecha de corte" />
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" checked={suspend === 'none'} onChange={() => setSuspend('none')} /> Sin corte (estas facturas nunca cortan el servicio)
          </label>
        </fieldset>
        <p className="text-xs text-gray-500">
          Se crea una factura por cliente. No se crea si ya tiene factura de ese mes, ni si no tiene un plan activo con precio; se te avisa de ambos.
        </p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={p.onClose} disabled={p.busy}>
            Cancelar
          </Button>
          <Button
            type="button"
            className="bg-sky-600 text-white hover:bg-sky-700"
            disabled={p.busy || !month || !description.trim() || !dueDate || (mode === 'fixed' && !(Number(amount) > 0)) || (suspend === 'date' && !cutDate)}
            onClick={() => p.onConfirm({ month, description, dueDate, mode, amount: mode === 'fixed' ? Number(amount) : undefined, suspend, suspendDate: suspend === 'date' ? cutDate : null })}
          >
            {p.busy && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
            Generar facturas
          </Button>
        </div>
      </div>
    </Modal>
  )
}
