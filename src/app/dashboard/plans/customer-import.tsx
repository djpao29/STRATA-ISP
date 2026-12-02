'use client'

import { useMemo, useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { toast } from 'react-hot-toast'
import { Eye, Loader2, UserPlus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { importRouterCustomers, previewRouterCustomers, type ImportKind, type ImportPreview } from './customer-import-actions'

type Option = { value: string; label: string }

/** Tope por importación (igual que en el servidor). */
const MAX_PER_RUN = 500

const selectClass = 'h-9 rounded-md border border-input bg-white px-2 text-sm'

/**
 * "Importar clientes desde MikroTik": lee el router, muestra los clientes que se pueden crear y deja
 * elegir cuáles (uno por uno, todos o los primeros N). Solo crea en el sistema; el router no se toca.
 */
export function RouterCustomerImport({ routers, zones, kind }: { routers: Option[]; zones: Option[]; kind: ImportKind }) {
  const pppoe = kind === 'PPPOE'
  const router = useRouter()
  const [routerId, setRouterId] = useState(routers[0]?.value ?? '')
  const [zoneId, setZoneId] = useState(zones[0]?.value ?? '')
  const [planId, setPlanId] = useState('')
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [errors, setErrors] = useState<string[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState('')
  const [day, setDay] = useState('')
  const [showExisting, setShowExisting] = useState(false)
  const [firstN, setFirstN] = useState('50')
  const [loading, startLoading] = useTransition()
  const [saving, startSaving] = useTransition()

  const data = preview?.ok ? preview : null

  const load = () =>
    startLoading(async () => {
      setErrors([])
      setSelected(new Set())
      const r = await previewRouterCustomers(routerId, kind)
      setPreview(r)
      if (!r.ok) toast.error(r.error)
    })

  const days = useMemo(() => [...new Set((data?.rows ?? []).map((r) => r.day).filter((d): d is number => d !== null))].sort((a, b) => a - b), [data])

  /** Filas visibles con los filtros. */
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (data?.rows ?? []).filter((r) => {
      if (!showExisting && r.existing) return false
      if (day === 'none' ? r.day !== null : day && r.day !== Number(day)) return false
      if (!q) return true
      return `${r.firstName} ${r.lastName} ${r.source} ${r.ip ?? ''}`.toLowerCase().includes(q)
    })
  }, [data, query, day, showExisting])

  const selectable = visible.filter((r) => !r.existing)
  const allVisibleSelected = selectable.length > 0 && selectable.every((r) => selected.has(r.key))
  const picked = (data?.rows ?? []).filter((r) => selected.has(r.key))
  const needPlan = picked.some((r) => r.needsPlan)

  const toggle = (key: string) =>
    setSelected((s) => {
      const n = new Set(s)
      if (n.has(key)) n.delete(key)
      else n.add(key)
      return n
    })
  const toggleAll = () =>
    setSelected((s) => {
      const n = new Set(s)
      if (allVisibleSelected) selectable.forEach((r) => n.delete(r.key))
      else selectable.forEach((r) => n.add(r.key))
      return n
    })
  const pickFirst = () => {
    const n = Math.max(0, Math.min(MAX_PER_RUN, Number(firstN) || 0))
    setSelected(new Set(selectable.slice(0, n).map((r) => r.key)))
  }

  const save = () =>
    startSaving(async () => {
      const r = await importRouterCustomers(routerId, kind, zoneId, [...selected], needPlan ? planId : undefined)
      if (!r.ok) {
        toast.error(r.error)
        return
      }
      toast.success(r.message, { duration: 8000 })
      setErrors(r.errors)
      setSelected(new Set())
      setPreview(await previewRouterCustomers(routerId, kind))
      router.refresh()
    })

  return (
    <div className="rounded-lg border border-sky-200 bg-sky-50 px-5 py-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="font-semibold text-gray-900">Importar clientes desde MikroTik ({pppoe ? 'PPPoE' : 'Simple Queue'})</p>
          <p className="text-xs text-gray-600">
            {pppoe ? (
              <>
                Crea un cliente por cada usuario de <code>/ppp/secret</code> que elijas, con su usuario, clave y el plan de su perfil. No cambia nada en el router.
              </>
            ) : (
              <>
                Crea un cliente por cada cola de <code>/queue/simple</code> que elijas, con su IP y el plan de su velocidad. No cambia nada en el router.
              </>
            )}
          </p>
        </div>
        {routers.length === 0 ? (
          <p className="text-sm text-gray-600">Registra un router MikroTik primero.</p>
        ) : (
          <div className="flex gap-2">
            <select
              value={routerId}
              onChange={(e) => {
                setRouterId(e.target.value)
                setPreview(null)
                setSelected(new Set())
              }}
              className="h-10 rounded-md border border-input bg-white px-3 text-sm"
              aria-label="Router"
            >
              {routers.map((r) => (
                <option key={r.value} value={r.value}>
                  {r.label}
                </option>
              ))}
            </select>
            <Button type="button" onClick={load} disabled={loading || saving} className="bg-sky-600 hover:bg-sky-700">
              {loading ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Eye className="mr-1 h-4 w-4" />}
              Ver clientes
            </Button>
          </div>
        )}
      </div>

      {data && (
        <div className="mt-4 space-y-3">
          <p className="text-sm text-gray-700">
            {data.total} {pppoe ? 'usuario(s) PPPoE' : 'cola(s)'} en {data.router}: <strong>{data.newCount} cliente(s) nuevo(s)</strong>
            {data.rows.length - data.newCount > 0 && `, ${data.rows.length - data.newCount} ya están en el sistema`}
            {data.ignored > 0 &&
              (pppoe
                ? `, ${data.ignored} ignorado(s) (de otro servicio como VPN, o repetidos)`
                : `, ${data.ignored} ignorada(s) (dinámicas de PPPoE, de grupo o sin una sola IP)`)}
            {data.duplicates > 0 && `, ${data.duplicates} con una IP que ya usa otra cola (se toma la primera)`}.
            {data.newPlans > 0 && ` Se crearán hasta ${data.newPlans} plan(es) con precio $0 para ${pppoe ? 'los perfiles' : 'las velocidades'} que no tienen plan.`}
            {pppoe && data.noPassword > 0 && ` ${data.noPassword} usuario(s) llegan sin clave (está vacía o el usuario de la API no tiene el permiso «sensitive»); se importan sin ella.`}
          </p>

          {data.rows.length > 0 && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Buscar nombre, cola o IP…"
                  className="h-9 w-56 rounded-md border border-input bg-white px-3 text-sm"
                />
                {days.length > 0 && (
                  <select value={day} onChange={(e) => setDay(e.target.value)} className={selectClass} aria-label="Día de corte">
                    <option value="">Todos los días de corte</option>
                    {days.map((d) => (
                      <option key={d} value={d}>
                        Día de corte {d}
                      </option>
                    ))}
                    <option value="none">Sin día de corte</option>
                  </select>
                )}
                <label className="flex items-center gap-1 text-gray-700">
                  <input type="checkbox" checked={showExisting} onChange={(e) => setShowExisting(e.target.checked)} className="h-4 w-4" />
                  Ver también los que ya están
                </label>
                <span className="mx-1 h-5 w-px bg-gray-300" />
                <span className="text-gray-700">Seleccionar los primeros</span>
                <input
                  type="number"
                  min={1}
                  max={MAX_PER_RUN}
                  value={firstN}
                  onChange={(e) => setFirstN(e.target.value)}
                  className="h-9 w-20 rounded-md border border-input bg-white px-2 text-sm"
                  aria-label="Cantidad a seleccionar"
                />
                <Button type="button" variant="outline" size="sm" onClick={pickFirst} disabled={selectable.length === 0}>
                  Seleccionar
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setSelected(new Set())} disabled={selected.size === 0}>
                  Quitar selección
                </Button>
              </div>

              <div className="max-h-[28rem] overflow-auto rounded-md border bg-white">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 z-10 bg-gray-50 text-left text-xs uppercase text-gray-500">
                    <tr>
                      <th className="px-3 py-2">
                        <input
                          type="checkbox"
                          checked={allVisibleSelected}
                          onChange={toggleAll}
                          disabled={selectable.length === 0}
                          aria-label="Seleccionar todos los que se ven"
                          className="h-4 w-4"
                        />
                      </th>
                      <th className="px-3 py-2">Nombre / Apellido</th>
                      <th className="px-3 py-2">{pppoe ? 'Usuario PPPoE' : 'IP'}</th>
                      <th className="px-3 py-2">{pppoe ? 'Perfil' : 'Velocidad'}</th>
                      <th className="px-3 py-2">Plan</th>
                      {!pppoe && days.length > 0 && <th className="px-3 py-2">Corte · Monto · Pagó</th>}
                      <th className="px-3 py-2">Estado</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {visible.map((r) => (
                      <tr key={r.key} className={r.existing ? 'text-gray-400' : selected.has(r.key) ? 'bg-sky-50' : undefined}>
                        <td className="px-3 py-2">
                          {!r.existing && <input type="checkbox" checked={selected.has(r.key)} onChange={() => toggle(r.key)} aria-label={`Seleccionar ${r.firstName} ${r.lastName}`} className="h-4 w-4" />}
                        </td>
                        <td className="px-3 py-2">
                          <div>
                            {r.firstName} {r.lastName}
                          </div>
                          {r.disabled && <div className="text-xs text-amber-600">Desactivado en el router</div>}
                        </td>
                        <td className="px-3 py-2 font-mono text-xs">{pppoe ? r.source : r.ip}</td>
                        <td className="px-3 py-2">{r.speed}</td>
                        <td className="px-3 py-2">
                          {r.needsPlan ? (
                            <span className="text-amber-700">El que elijas abajo</span>
                          ) : (
                            r.plan ?? <span className="text-amber-700">Nuevo: {r.speed}</span>
                          )}
                        </td>
                        {!pppoe && days.length > 0 && (
                          <td className="whitespace-nowrap px-3 py-2 text-xs">
                            {r.day ? `día ${r.day}` : '—'} · {r.amount ?? '—'} · {r.lastPaid ?? '—'}
                          </td>
                        )}
                        <td className="px-3 py-2">{r.existing ? `Ya existe (${r.existing})` : <span className="font-medium text-green-700">Nuevo</span>}</td>
                      </tr>
                    ))}
                    {visible.length === 0 && (
                      <tr>
                        <td colSpan={7} className="px-3 py-6 text-center text-gray-500">
                          Ningún cliente con esos filtros.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {data.newCount > 0 &&
            (zones.length === 0 ? (
              <p className="text-sm text-amber-700">Crea una zona primero: cada cliente necesita una zona de facturación.</p>
            ) : (
              <div className="space-y-2 rounded-md border bg-white p-3">
                <p className="text-sm font-medium text-gray-900">
                  {selected.size} cliente(s) seleccionado(s)
                  {selected.size > MAX_PER_RUN && <span className="ml-2 text-red-700">Máximo {MAX_PER_RUN} por importación.</span>}
                </p>
                {needPlan && (
                  <div className="space-y-1">
                    {data.plans.length === 0 ? (
                      <p className="text-sm text-amber-700">
                        Hay seleccionados cuya cola no tiene velocidad (0/0). Crea primero un plan Simple Queue en{' '}
                        <Link href="/dashboard/plans" className="underline">
                          Planes
                        </Link>{' '}
                        y vuelve a pulsar «Ver clientes».
                      </p>
                    ) : (
                      <label className="flex flex-wrap items-center gap-2 text-sm text-gray-700">
                        Plan para los que no tienen velocidad en la cola (0/0)
                        <select value={planId} onChange={(e) => setPlanId(e.target.value)} className={selectClass}>
                          <option value="">Elige un plan…</option>
                          {data.plans.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <p className="text-xs text-amber-800">
                      Al importarlos no se cambia la cola en el MikroTik. No los sincronices en «Sincronización MikroTik» sin revisarlo: eso pondría en su cola la
                      velocidad del plan.
                    </p>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <label className="text-sm text-gray-700" htmlFor={`import-zone-${kind}`}>
                    Zona de los clientes
                  </label>
                  <select id={`import-zone-${kind}`} value={zoneId} onChange={(e) => setZoneId(e.target.value)} className="h-10 rounded-md border border-input bg-white px-3 text-sm">
                    {zones.map((z) => (
                      <option key={z.value} value={z.value}>
                        {z.label}
                      </option>
                    ))}
                  </select>
                  <Button
                    type="button"
                    onClick={save}
                    disabled={saving || loading || selected.size === 0 || selected.size > MAX_PER_RUN || (needPlan && !planId)}
                    className="bg-green-600 hover:bg-green-700"
                  >
                    {saving ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <UserPlus className="mr-1 h-4 w-4" />}
                    Importar {selected.size} seleccionado(s)
                  </Button>
                </div>
                <p className="text-xs text-gray-500">
                  Quedan activos, {pppoe ? 'con su usuario PPPoE' : 'con IP fija'} y sin teléfono ni factura de instalación. El código de cobro de la cola queda en
                  sus notas. Completa sus datos después en Clientes.
                </p>
              </div>
            ))}

          {errors.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-5 text-xs text-red-700">
              {errors.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
