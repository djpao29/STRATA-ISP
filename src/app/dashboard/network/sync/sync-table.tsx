'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useRef, useState } from 'react'
import { Loader2, RefreshCw } from 'lucide-react'
import { ActionForm, SubmitButton } from '@/components/forms/action-form'
import { SelectField, TextField } from '@/components/forms/fields'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Modal } from '@/components/ui/modal'
import { cn } from '@/lib/utils'
import { refreshSync, saveSyncData, syncOne } from './actions'

type State = 'SYNCED' | 'PENDING' | 'ERROR'

export type SyncRow = {
  id: string
  customerId: string
  code: string
  name: string
  suspended: boolean
  type: 'PPPoE' | 'Simple Queue' | null
  plan: string | null
  user: string | null
  ip: string | null
  hasPassword: boolean
  routerId: string | null
  router: string | null
  state: State
  detail: string
  notes: string | null
  checkedAt: string | null
  syncedAt: string | null
  /** Tiene todo lo necesario para intentarlo. */
  ready: boolean
}

const BADGE: Record<State, [string, string]> = {
  SYNCED: ['Sincronizado', 'bg-green-100 text-green-800'],
  PENDING: ['Pendiente', 'bg-yellow-100 text-yellow-800'],
  ERROR: ['Error', 'bg-red-100 text-red-800'],
}

function Badge({ state }: { state: State }) {
  return <span className={cn('whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', BADGE[state][1])}>{BADGE[state][0]}</span>
}

type Result = { id: string; name: string; state: State; message: string }

export function SyncTable({ rows, pendingIds, routers, total }: { rows: SyncRow[]; pendingIds: string[]; routers: Array<{ value: string; label: string }>; total: number }) {
  const router = useRouter()
  const [selected, setSelected] = useState<string[]>([])
  const [applyState, setApplyState] = useState(false)
  const [running, setRunning] = useState<{ done: number; total: number } | null>(null)
  const [results, setResults] = useState<Result[]>([])
  const [edit, setEdit] = useState<SyncRow | null>(null)
  const stop = useRef(false)
  const ready = rows.filter((r) => r.ready)
  const names = new Map(rows.map((r) => [r.id, r.name]))

  const run = async (ids: string[], write: boolean) => {
    if (running || ids.length === 0) return
    if (write) {
      const what = ids.length === 1 ? `a ${names.get(ids[0]) ?? 'este cliente'}` : `a ${ids.length} clientes`
      if (!window.confirm(`¿Sincronizar ${what} en el MikroTik? Se creará o corregirá su configuración.${applyState ? ' También se suspenderá o reactivará según su estado en ISP Manager.' : ''}`)) return
    }
    stop.current = false
    setResults([])
    setRunning({ done: 0, total: ids.length })
    for (let i = 0; i < ids.length && !stop.current; i++) {
      const r = await syncOne({ serviceId: ids[i], applyState, write }).catch(() => ({ error: 'Se perdió la conexión con el sistema. Comprueba el cliente antes de repetir.' }))
      const row: Result = 'error' in r ? { id: ids[i], name: names.get(ids[i]) ?? ids[i], state: 'ERROR', message: r.error } : r
      setResults((x) => [row, ...x])
      setRunning({ done: i + 1, total: ids.length })
    }
    setRunning(null)
    setSelected([])
    await refreshSync().catch(() => undefined)
    router.refresh()
  }

  const count = (s: State) => results.filter((r) => r.state === s).length

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="flex flex-wrap items-center gap-3 pt-6">
          <Button type="button" size="sm" disabled={!!running || selected.length === 0} onClick={() => run(selected, true)}>
            <RefreshCw className="mr-1.5 h-4 w-4" /> Sincronizar seleccionados ({selected.length})
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={!!running || pendingIds.length === 0} onClick={() => run(pendingIds, true)}>
            Sincronizar todos los pendientes ({pendingIds.length})
          </Button>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={applyState} disabled={!!running} onChange={(e) => setApplyState(e.target.checked)} className="h-4 w-4 rounded border-input" />
            Aplicar también la suspensión o reactivación
          </label>
          <span className="text-sm text-muted-foreground">{total} clientes con este filtro</span>
          {running && (
            <span className="ml-auto flex items-center gap-2 text-sm" role="status">
              <Loader2 className="h-4 w-4 animate-spin" /> {running.done} de {running.total}
              <Button type="button" size="sm" variant="outline" onClick={() => (stop.current = true)}>
                Detener
              </Button>
            </span>
          )}
        </CardContent>
      </Card>

      {results.length > 0 && (
        <Card>
          <CardContent className="space-y-2 pt-6">
            <p className="text-sm font-medium" role="status">
              Resultado: {count('SYNCED')} sincronizados, {count('PENDING')} pendientes, {count('ERROR')} con error
            </p>
            <ul className="max-h-72 space-y-1 overflow-y-auto text-sm">
              {results.map((r) => (
                <li key={r.id} className="flex flex-wrap items-start gap-2 rounded border border-gray-100 px-3 py-2">
                  <Badge state={r.state} />
                  <strong>{r.name}</strong>
                  <span className="min-w-0 flex-1 text-gray-700">{r.message}</span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardContent className="pt-6">
          {rows.length === 0 ? (
            <p className="py-10 text-center text-sm text-muted-foreground">Ningún cliente coincide con el filtro.</p>
          ) : (
            <div className="table-container">
              <table className="table">
                <thead>
                  <tr>
                    <th>
                      <input
                        type="checkbox"
                        aria-label="Seleccionar todos los de esta página"
                        checked={ready.length > 0 && ready.every((r) => selected.includes(r.id))}
                        onChange={(e) => setSelected(e.target.checked ? ready.map((r) => r.id) : [])}
                        className="h-4 w-4 rounded border-input"
                      />
                    </th>
                    {['Cliente', 'Tipo', 'Usuario / IP', 'Router', 'Estado', ''].map((h) => (
                      <th key={h}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 bg-white">
                  {rows.map((r) => (
                    <tr key={r.id}>
                      <td>
                        {r.ready && (
                          <input
                            type="checkbox"
                            aria-label={`Seleccionar a ${r.name}`}
                            checked={selected.includes(r.id)}
                            onChange={(e) => setSelected((x) => (e.target.checked ? [...x, r.id] : x.filter((i) => i !== r.id)))}
                            className="h-4 w-4 rounded border-input"
                          />
                        )}
                      </td>
                      <td>
                        <Link href={`/dashboard/customers/${r.customerId}?tab=servicios`} className="font-medium text-blue-700 hover:underline">
                          {r.name}
                        </Link>
                        <div className="text-xs text-muted-foreground">
                          {r.code}
                          {r.suspended && <span className="text-red-700"> · Suspendido</span>}
                        </div>
                      </td>
                      <td>
                        {r.type ?? '—'}
                        {r.plan && <div className="text-xs text-muted-foreground">{r.plan}</div>}
                      </td>
                      <td className="font-mono text-xs">{[r.type === 'PPPoE' ? r.user : null, r.ip].filter(Boolean).join(' · ') || '—'}</td>
                      <td>{r.router ?? 'Sin router'}</td>
                      <td className="max-w-md !whitespace-normal">
                        <Badge state={r.state} />
                        <div className="mt-1 text-xs text-gray-700">{r.detail}</div>
                        {r.notes && <div className="mt-0.5 whitespace-pre-line text-xs text-amber-700">{r.notes}</div>}
                        {r.checkedAt && (
                          <div className="mt-0.5 text-xs text-muted-foreground">
                            Comprobado {r.checkedAt}
                            {r.syncedAt && ` · sincronizado ${r.syncedAt}`}
                          </div>
                        )}
                      </td>
                      <td>
                        {r.type && (
                          <div className="flex flex-wrap gap-2">
                            <Button type="button" size="sm" disabled={!!running || !r.ready} onClick={() => run([r.id], true)}>
                              Sincronizar
                            </Button>
                            <Button type="button" size="sm" variant="outline" disabled={!!running || !r.ready} onClick={() => run([r.id], false)}>
                              Comprobar
                            </Button>
                            <Button type="button" size="sm" variant="ghost" disabled={!!running} onClick={() => setEdit(r)}>
                              Datos
                            </Button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <Modal open={!!edit} onClose={() => setEdit(null)} title={`Datos de ${edit?.name ?? ''}`}>
        {edit && (
          <ActionForm action={saveSyncData} onSuccess={() => setEdit(null)}>
            <input type="hidden" name="id" value={edit.id} />
            <SelectField name="routerId" label="Router MikroTik" required options={routers} placeholder="Elegir router…" defaultValue={edit.routerId ?? ''} />
            {edit.type === 'PPPoE' && (
              <>
                <TextField name="pppoeUser" label="Usuario PPPoE" required maxLength={100} defaultValue={edit.user ?? ''} autoComplete="off" />
                <TextField name="pppoePassword" label="Contraseña PPPoE" type="password" maxLength={100} autoComplete="new-password" hint={edit.hasPassword ? 'Déjala vacía para conservar la actual' : 'Necesaria para crear el usuario en el router'} />
              </>
            )}
            <TextField name="ipAddress" label={edit.type === 'PPPoE' ? 'IP remota (opcional)' : 'IP del cliente'} required={edit.type !== 'PPPoE'} defaultValue={edit.ip ?? ''} placeholder="10.10.0.25" />
            <SubmitButton>Guardar datos</SubmitButton>
          </ActionForm>
        )}
      </Modal>
    </div>
  )
}
