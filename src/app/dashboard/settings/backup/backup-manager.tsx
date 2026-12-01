'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'react-hot-toast'
import { AlertTriangle, DatabaseBackup, Download, Loader2, PlayCircle, RotateCcw, ShieldCheck, Trash2, Upload } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { DataTable } from '@/components/app/data-table'
import { cn } from '@/lib/utils'

type RecordRow = {
  id: string
  kind: 'MANUAL' | 'PRE_RESTORE' | 'UPLOADED' | 'RESTORE'
  status: 'RUNNING' | 'READY' | 'FAILED'
  name: string
  size: number
  rows: number
  hasFile: boolean
  portable: boolean
  detail: string | null
  user: string | null
  sha256: string | null
  date: string
}

type Preview = {
  tenant: string
  createdAt: string
  rows: number
  unreadable: number
  users: number
  sameTenant: boolean
  modules: Array<{ module: string; rows: number }>
}

const KIND = { MANUAL: 'Exportado', PRE_RESTORE: 'Automático (antes de restaurar)', UPLOADED: 'Importado', RESTORE: 'Restauración' }
const STATUS = {
  RUNNING: ['En curso', 'bg-blue-100 text-blue-800'],
  READY: ['Completado', 'bg-green-100 text-green-800'],
  FAILED: ['Fallido', 'bg-red-100 text-red-800'],
} as const

const size = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

async function call<T = { ok: boolean }>(path: string, body: unknown, method = 'POST'): Promise<T> {
  const r = await fetch(`/api/backup/${path}`, {
    method,
    headers: { 'x-wispx-backup': '1', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(data.error ?? 'No se pudo completar la operación.')
  return data as T
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Error desconocido')

function Field({ label, ...props }: { label: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="block text-sm">
      <span className="mb-1 block font-medium text-gray-700">{label}</span>
      <input {...props} className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm" />
    </label>
  )
}

export function BackupManager({ records, paused }: { records: RecordRow[]; paused: boolean }) {
  const router = useRouter()
  const [selected, setSelected] = useState<RecordRow | { id: string; name: string; portable: boolean } | null>(null)
  const running = records.some((r) => r.status === 'RUNNING')

  useEffect(() => {
    if (!running) return
    const t = setInterval(() => router.refresh(), 3000)
    return () => clearInterval(t)
  }, [running, router])

  const refresh = useCallback(() => router.refresh(), [router])

  return (
    <div className="space-y-6">
      {paused && <Resume onDone={refresh} />}
      <div className="grid gap-6 lg:grid-cols-2">
        <ExportCard disabled={running} onDone={refresh} />
        <ImportCard
          onUploaded={(r) => {
            setSelected(r)
            refresh()
          }}
        />
      </div>
      {selected && <RestorePanel key={selected.id} record={selected} onClose={() => setSelected(null)} />}
      <History records={records} onRestore={setSelected} onDone={refresh} />
    </div>
  )
}

function Resume({ onDone }: { onDone: () => void }) {
  const [busy, setBusy] = useState(false)
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <span>
        <strong>Revisa los datos restaurados</strong> y, cuando estén bien, reanuda facturación, cortes, WhatsApp y OLT. No lo hagas si otro servidor ya está atendiendo a estos mismos clientes.
      </span>
      <Button
        size="sm"
        disabled={busy}
        onClick={async () => {
          if (!window.confirm('¿Reanudar las tareas automáticas? Se facturará y cortará según los datos actuales.')) return
          setBusy(true)
          try {
            await call('resume', {})
            toast.success('Tareas automáticas reanudadas')
            onDone()
          } catch (e) {
            toast.error(errorText(e))
          }
          setBusy(false)
        }}
      >
        <PlayCircle className="mr-1 h-4 w-4" />
        Reanudar tareas
      </Button>
    </div>
  )
}

function ExportCard({ disabled, onDone }: { disabled: boolean; onDone: () => void }) {
  const [password, setPassword] = useState('')
  const [repeat, setRepeat] = useState('')
  const [account, setAccount] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <DatabaseBackup className="h-5 w-5 text-indigo-600" />
          Exportar
        </CardTitle>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-3"
          onSubmit={async (e) => {
            e.preventDefault()
            if (password !== repeat) return void toast.error('Las contraseñas del respaldo no coinciden.')
            setBusy(true)
            try {
              await call('export', { password, account })
              toast.success('Respaldo en curso. Lo verás en el historial.')
              setPassword('')
              setRepeat('')
              setAccount('')
              onDone()
            } catch (err) {
              toast.error(errorText(err))
            }
            setBusy(false)
          }}
        >
          <p className="text-sm text-muted-foreground">
            Incluye todos los módulos, comprobantes y credenciales de equipos, cifrados con la contraseña que elijas. <strong>Guárdala:</strong> sin ella no se puede abrir en otro servidor.
          </p>
          <Field label="Contraseña del respaldo (mínimo 10 caracteres)" type="password" autoComplete="new-password" required minLength={10} maxLength={200} value={password} onChange={(e) => setPassword(e.target.value)} />
          <Field label="Repite la contraseña del respaldo" type="password" autoComplete="new-password" required value={repeat} onChange={(e) => setRepeat(e.target.value)} />
          <Field label="Contraseña de tu cuenta" type="password" autoComplete="current-password" required value={account} onChange={(e) => setAccount(e.target.value)} />
          <Button type="submit" disabled={busy || disabled}>
            {busy || disabled ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <DatabaseBackup className="mr-2 h-4 w-4" />}
            {disabled ? 'Operación en curso…' : 'Crear respaldo'}
          </Button>
        </form>
      </CardContent>
    </Card>
  )
}

function ImportCard({ onUploaded }: { onUploaded: (r: { id: string; name: string; portable: boolean }) => void }) {
  const input = useRef<HTMLInputElement>(null)
  const [progress, setProgress] = useState<number | null>(null)
  const upload = (file: File) => {
    // XMLHttpRequest: es la forma de mostrar el avance de la subida.
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/backup/upload')
    xhr.setRequestHeader('x-wispx-backup', '1')
    xhr.setRequestHeader('Content-Type', 'application/zip')
    xhr.setRequestHeader('x-file-name', encodeURIComponent(file.name))
    xhr.upload.onprogress = (e) => e.lengthComputable && setProgress(Math.round((e.loaded / e.total) * 100))
    const end = (error?: string) => {
      setProgress(null)
      if (input.current) input.current.value = ''
      if (error) toast.error(error)
    }
    xhr.onerror = () => end('Se cortó la subida. Inténtalo de nuevo.')
    xhr.onload = () => {
      let data: { id?: string; error?: string } = {}
      try {
        data = JSON.parse(xhr.responseText)
      } catch {
        // respuesta de un proxy intermedio
      }
      if (xhr.status === 200 && data.id) {
        end()
        toast.success('Archivo recibido')
        onUploaded({ id: data.id, name: file.name, portable: true })
      } else end(data.error ?? (xhr.status === 413 ? 'El proxy del servidor no admite un archivo tan grande.' : 'No se pudo subir el archivo.'))
    }
    setProgress(0)
    xhr.send(file)
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Upload className="h-5 w-5 text-indigo-600" />
          Importar
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">
          Sube un ZIP creado con este sistema, de este o de otro servidor. Subirlo no cambia nada: primero se valida y te muestra qué contiene.
        </p>
        <input ref={input} type="file" accept=".zip,application/zip" className="hidden" onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
        <Button type="button" variant="outline" disabled={progress !== null} onClick={() => input.current?.click()}>
          {progress !== null ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}
          {progress === null ? 'Elegir archivo ZIP' : progress < 100 ? `Subiendo ${progress}%` : 'Validando…'}
        </Button>
      </CardContent>
    </Card>
  )
}

function RestorePanel({ record, onClose }: { record: { id: string; name: string; portable: boolean }; onClose: () => void }) {
  const router = useRouter()
  const ref = useRef<HTMLDivElement>(null)
  const [password, setPassword] = useState('')
  const [account, setAccount] = useState('')
  const [confirm, setConfirm] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [busy, setBusy] = useState(false)
  const [phase, setPhase] = useState<'idle' | 'running' | 'done'>('idle')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => ref.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }), [])

  const check = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      setPreview(await call<Preview>('inspect', { id: record.id, password }))
    } catch (err) {
      setError(errorText(err))
    }
    setBusy(false)
  }

  const restore = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const { token } = await call<{ token: string }>('restore', { id: record.id, password, account, confirm })
      setPhase('running')
      let lost = 0
      for (;;) {
        await new Promise((r) => setTimeout(r, 2000))
        const res = await fetch('/api/backup/status', { headers: { 'x-restore-token': token }, cache: 'no-store' }).catch(() => null)
        if (!res?.ok) {
          // Un corte breve de red no es un fallo; si persiste, el servidor se reinició.
          if (++lost > 15) throw new Error('Se perdió el contacto con el servidor. Revisa el historial para ver el resultado.')
          continue
        }
        lost = 0
        const s = (await res.json()) as { status: RecordRow['status']; detail: string | null }
        if (s.status === 'READY') return setPhase('done')
        if (s.status === 'FAILED') throw new Error(s.detail ?? 'La restauración falló. No se cambió nada.')
      }
    } catch (err) {
      setPhase('idle')
      setError(errorText(err))
      router.refresh()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div ref={ref}>
      <Card className="border-indigo-300">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <RotateCcw className="h-5 w-5 text-indigo-600" />
            Restaurar: {record.name}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {error && <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

          {phase === 'done' ? (
            <div className="space-y-3 text-sm">
              <p className="flex items-center gap-2 font-semibold text-green-700">
                <ShieldCheck className="h-5 w-5" />
                Restauración completada: todos los registros se recuperaron y se comprobaron.
              </p>
              <p>Ahora valen los usuarios y contraseñas del respaldo. Si la página te pide iniciar sesión, usa esos.</p>
              <Button onClick={() => window.location.assign('/dashboard/settings/backup')}>Continuar</Button>
            </div>
          ) : phase === 'running' ? (
            <p className="flex items-center gap-2 text-sm">
              <Loader2 className="h-5 w-5 animate-spin" />
              Restaurando. Primero se guarda un respaldo del estado actual. No cierres el servidor.
            </p>
          ) : !preview ? (
            <form onSubmit={check} className="space-y-3 sm:max-w-md">
              <Field
                label={record.portable ? 'Contraseña del respaldo (no hace falta si se creó en este servidor)' : 'Este respaldo no tiene contraseña: solo se abre en este servidor'}
                type="password"
                autoComplete="off"
                disabled={!record.portable}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <div className="flex gap-2">
                <Button type="submit" disabled={busy}>
                  {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Validar y ver contenido
                </Button>
                <Button type="button" variant="ghost" onClick={onClose}>Cerrar</Button>
              </div>
            </form>
          ) : (
            <form onSubmit={restore} className="space-y-4">
              <p className="flex items-center gap-2 text-sm text-green-700">
                <ShieldCheck className="h-4 w-4" />
                Archivo íntegro · {preview.tenant} · {new Date(preview.createdAt).toLocaleString('es-DO')} · {preview.rows.toLocaleString('es-DO')} registros
              </p>
              <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-3 lg:grid-cols-6">
                {preview.modules.map((m) => (
                  <div key={m.module} className="rounded-md border border-gray-200 px-3 py-2">
                    <div className="text-xs text-muted-foreground">{m.module}</div>
                    <div className="font-semibold">{m.rows.toLocaleString('es-DO')}</div>
                  </div>
                ))}
              </div>
              <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
                <p className="flex items-center gap-2 font-semibold">
                  <AlertTriangle className="h-4 w-4" />
                  Se reemplazarán todos los datos actuales de la empresa por los del respaldo.
                </p>
                <ul className="mt-1 list-disc pl-5">
                  <li>Antes se guarda automáticamente un respaldo del estado actual.</li>
                  <li>Los usuarios y contraseñas pasan a ser los del respaldo ({preview.users}).</li>
                  <li>Facturación, cortes, WhatsApp y OLT quedan en pausa hasta que los reanudes.</li>
                  {!preview.sameTenant && <li>El respaldo es de otra instalación: también trae su configuración de VPN WireGuard.</li>}
                  {preview.unreadable > 0 && <li>{preview.unreadable} credencial(es) ya eran ilegibles en el servidor de origen y habrá que volver a escribirlas.</li>}
                </ul>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Contraseña de tu cuenta actual" type="password" autoComplete="current-password" required value={account} onChange={(e) => setAccount(e.target.value)} />
                <Field label="Escribe RESTAURAR para confirmar" required autoComplete="off" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
              </div>
              <div className="flex gap-2">
                <Button type="submit" variant="destructive" disabled={busy || confirm !== 'RESTAURAR'}>
                  {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Restaurar ahora
                </Button>
                <Button type="button" variant="ghost" onClick={onClose}>Cancelar</Button>
              </div>
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

function History({ records, onRestore, onDone }: { records: RecordRow[]; onRestore: (r: RecordRow) => void; onDone: () => void }) {
  const [protecting, setProtecting] = useState<RecordRow | null>(null)
  const remove = async (r: RecordRow) => {
    if (!window.confirm(`¿Eliminar «${r.name}» del servidor? No se puede deshacer.`)) return
    try {
      await call(`file/${r.id}`, undefined, 'DELETE')
      toast.success('Respaldo eliminado')
      onDone()
    } catch (e) {
      toast.error(errorText(e))
    }
  }
  return (
    <div className="space-y-4">
      {protecting && <ProtectForm key={protecting.id} record={protecting} onClose={() => setProtecting(null)} onDone={onDone} />}
      <DataTable title="Historial" headers={['Fecha', 'Tipo', 'Archivo', 'Tamaño', 'Registros', 'Estado', 'Usuario', 'Acciones']} rowCount={records.length} emptyText="Todavía no hay respaldos. Crea el primero.">
        {records.map((r) => {
          const ready = r.status === 'READY' && r.hasFile
          return (
            <tr key={r.id}>
              <td>{r.date}</td>
              <td>{KIND[r.kind]}</td>
              <td className="max-w-xs whitespace-normal">
                {r.name}
                {r.sha256 && <div className="font-mono text-[10px] text-muted-foreground" title={r.sha256}>SHA-256 {r.sha256.slice(0, 16)}…</div>}
              </td>
              <td>{r.size ? size(r.size) : '—'}</td>
              <td>{r.rows ? r.rows.toLocaleString('es-DO') : '—'}</td>
              <td className="max-w-xs whitespace-normal">
                <span className={cn('rounded-full px-2.5 py-0.5 text-xs font-semibold', STATUS[r.status][1])}>{STATUS[r.status][0]}</span>
                {r.detail && <div className={cn('mt-1 text-xs', r.status === 'FAILED' ? 'text-red-600' : 'text-muted-foreground')}>{r.detail}</div>}
              </td>
              <td>{r.user ?? '—'}</td>
              <td className="space-x-1 text-right">
                {ready && r.portable && (
                  <Button asChild size="sm" variant="outline">
                    <a href={`/api/backup/file/${r.id}`} download>
                      <Download className="mr-1 h-4 w-4" />
                      Descargar
                    </a>
                  </Button>
                )}
                {ready && !r.portable && (
                  <Button size="sm" variant="outline" onClick={() => setProtecting(r)}>
                    <Download className="mr-1 h-4 w-4" />
                    Descargar…
                  </Button>
                )}
                {ready && (
                  <Button size="sm" variant="outline" onClick={() => onRestore(r)}>
                    <RotateCcw className="mr-1 h-4 w-4" />
                    Restaurar
                  </Button>
                )}
                {r.status !== 'RUNNING' && (
                  <Button size="sm" variant="ghost" className="text-red-600" onClick={() => remove(r)} aria-label={`Eliminar ${r.name}`}>
                    <Trash2 className="h-4 w-4" />
                  </Button>
                )}
              </td>
            </tr>
          )
        })}
      </DataTable>
    </div>
  )
}

function ProtectForm({ record, onClose, onDone }: { record: RecordRow; onClose: () => void; onDone: () => void }) {
  const [password, setPassword] = useState('')
  const [account, setAccount] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <Card>
      <CardContent className="pt-6">
        <form
          className="space-y-3 sm:max-w-md"
          onSubmit={async (e) => {
            e.preventDefault()
            setBusy(true)
            try {
              await call('protect', { id: record.id, password, account })
              onDone()
              onClose()
              window.location.assign(`/api/backup/file/${record.id}`)
            } catch (err) {
              toast.error(errorText(err))
              setBusy(false)
            }
          }}
        >
          <p className="text-sm">Ponle una contraseña a «{record.name}» para descargarlo y poder abrirlo en otro servidor.</p>
          <Field label="Contraseña del respaldo (mínimo 10 caracteres)" type="password" autoComplete="new-password" required minLength={10} value={password} onChange={(e) => setPassword(e.target.value)} />
          <Field label="Contraseña de tu cuenta" type="password" autoComplete="current-password" required value={account} onChange={(e) => setAccount(e.target.value)} />
          <div className="flex gap-2">
            <Button type="submit" disabled={busy}>Proteger y descargar</Button>
            <Button type="button" variant="ghost" onClick={onClose}>Cancelar</Button>
          </div>
        </form>
      </CardContent>
    </Card>
  )
}
