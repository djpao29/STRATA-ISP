'use client'

import { createContext, useContext, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { AlertTriangle, Loader2, AlertOctagon, Pause, Play, QrCode, RefreshCw, Smartphone, Unplug } from 'lucide-react'
import { ActionButton, ActionForm, SubmitButton } from '@/components/forms/action-form'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { usePolling } from '@/components/monitoring/use-polling'
import { cn } from '@/lib/utils'
import { connect, disconnect, emergency, liftEmergency, pause, relink, resume, unlink } from './qr-actions'

export type Live = {
  status: 'DISCONNECTED' | 'WAITING_SCAN' | 'CONNECTED' | 'RECONNECTING' | 'ERROR'
  wanted: boolean
  linked: boolean
  phone: string | null
  name: string | null
  qr: string | null
  error: string | null
  connectedAt: string | null
  disconnectedAt: string | null
  paused: boolean
  pausedReason: string | null
  emergency: boolean
  consecutiveErrors: number
  queued: number
  unread: number
  block: string | null
  nextSendAt: string | null
  engine: boolean
  stale: boolean
}

const STATUS: Record<Live['status'], [string, string, string]> = {
  CONNECTED: ['Conectado', 'bg-green-100 text-green-800', 'bg-green-500'],
  DISCONNECTED: ['Desconectado', 'bg-gray-100 text-gray-800', 'bg-gray-400'],
  WAITING_SCAN: ['Esperando escaneo', 'bg-blue-100 text-blue-800', 'bg-blue-500'],
  RECONNECTING: ['Reconectando', 'bg-yellow-100 text-yellow-800', 'bg-yellow-500'],
  ERROR: ['Error', 'bg-red-100 text-red-800', 'bg-red-500'],
}

const Ctx = createContext<{ live: Live | null; error: string | null; reload: () => void }>({ live: null, error: null, reload: () => undefined })
export const useLive = () => useContext(Ctx)

/** Consulta el estado cada pocos segundos para toda la pantalla (más seguido mientras se vincula). */
export function LiveProvider({ children }: { children: React.ReactNode }) {
  const [fast, setFast] = useState(true)
  const { data, error, reload } = usePolling<Live>('/api/whatsapp/status', fast ? 2000 : 5000)
  const router = useRouter()
  const status = data?.status
  const settling = !!data && (data.status === 'WAITING_SCAN' || data.status === 'RECONNECTING' || (data.wanted && data.status !== 'CONNECTED'))
  useEffect(() => setFast(!data || settling), [data, settling])
  // Al conectar o desconectar se refrescan también los datos de la pestaña abierta.
  useEffect(() => {
    if (status) router.refresh()
  }, [status, router])
  return <Ctx.Provider value={{ live: data, error, reload }}>{children}</Ctx.Provider>
}

export function StatusPill({ className }: { className?: string }) {
  const { live, error } = useLive()
  if (!live) return <span className={cn('inline-flex items-center gap-2 rounded-full bg-gray-100 px-3 py-1 text-xs font-semibold text-gray-800', className)}>{error ?? 'Consultando…'}</span>
  const [label, cls, dot] = STATUS[live.status]
  return (
    <span role="status" className={cn('inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-semibold', cls, className)}>
      <span className={cn('h-2 w-2 rounded-full', dot, live.status !== 'CONNECTED' && live.status !== 'DISCONNECTED' && 'animate-pulse')} />
      {label}
      {live.status === 'CONNECTED' && live.phone && <span className="font-normal">+{live.phone}</span>}
    </span>
  )
}

/** Controles siempre a la vista: estado, pausa y parada de emergencia. */
export function HeaderControls() {
  const { live } = useLive()
  return (
    <>
      <StatusPill />
      {live?.emergency ? (
        <ActionButton action={liftEmergency} variant="outline" size="sm" confirm="¿Levantar la parada de emergencia? Se podrán volver a enviar mensajes. Los cancelados no se recuperan.">
          <Play className="mr-1.5 h-4 w-4" /> Levantar parada
        </ActionButton>
      ) : (
        <>
          {live?.paused ? (
            <ActionButton action={resume} variant="outline" size="sm">
              <Play className="mr-1.5 h-4 w-4" /> Reanudar
            </ActionButton>
          ) : (
            <ActionButton action={pause} variant="outline" size="sm" disabled={!live}>
              <Pause className="mr-1.5 h-4 w-4" /> Pausar
            </ActionButton>
          )}
          <ActionButton action={emergency} variant="destructive" size="sm" confirm="PARADA DE EMERGENCIA: se cancelan todos los mensajes en cola y no se envía nada más hasta que la levantes. ¿Continuar?">
            <AlertOctagon className="mr-1.5 h-4 w-4" /> Emergencia
          </ActionButton>
        </>
      )}
    </>
  )
}

/** Avisos que importan en cualquier pestaña. */
export function LiveAlerts() {
  const { live } = useLive()
  if (!live) return null
  const box = 'flex items-start gap-2 rounded-md border px-4 py-3 text-sm'
  return (
    <>
      {live.emergency && (
        <p role="alert" className={cn(box, 'border-red-300 bg-red-50 text-red-900')}>
          <AlertOctagon className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            <strong>Parada de emergencia activada.</strong> No se envía ningún mensaje, ni siquiera respuestas.
          </span>
        </p>
      )}
      {live.paused && !live.emergency && (
        <p role="alert" className={cn(box, 'border-amber-300 bg-amber-50 text-amber-900')}>
          <Pause className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            <strong>Envíos en pausa.</strong> {live.pausedReason}
          </span>
        </p>
      )}
      {!live.engine && (
        <p className={cn(box, 'border-amber-300 bg-amber-50 text-amber-900')}>
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          El motor de WhatsApp está desactivado en este servidor (WHATSAPP_ENABLED o JOBS_ENABLED).
        </p>
      )}
      {live.engine && live.stale && (
        <p className={cn(box, 'border-amber-300 bg-amber-50 text-amber-900')}>
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          El motor todavía no atiende la conexión. Si acabas de reiniciar el servidor, espera unos segundos.
        </p>
      )}
    </>
  )
}

function Warning() {
  return (
    <div className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
      <p className="flex items-center gap-2 font-semibold">
        <AlertTriangle className="h-4 w-4" /> Antes de vincular, lee esto
      </p>
      <ul className="ml-5 list-disc space-y-1">
        <li>La conexión por QR funciona como WhatsApp Web pero con una librería no oficial. WhatsApp puede restringir o bloquear el número, temporal o definitivamente.</li>
        <li>Los intervalos, pausas y límites reducen el riesgo, pero no garantizan nada. Empieza con pocos mensajes al día.</li>
        <li>Escribe solo a tus clientes y respeta a quien pida no recibir mensajes. Los envíos masivos no solicitados son la causa más común de bloqueo.</li>
        <li>Usa el número del negocio y, si puedes, no el personal. El teléfono debe conectarse a internet al menos una vez cada 14 días.</li>
        <li>Vincula el número en un solo servidor: si tienes otra copia del sistema, activa las automatizaciones solo en una para no repetir los avisos.</li>
      </ul>
    </div>
  )
}

export function ConnectionPanel({ accepted }: { accepted: string | null }) {
  const { live } = useLive()
  if (!live) return <p className="py-10 text-center text-sm text-muted-foreground">Consultando el estado…</p>
  const insecure = typeof window !== 'undefined' && !window.isSecureContext
  const idle = !live.wanted && (live.status === 'DISCONNECTED' || live.status === 'ERROR')

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle>Conexión</CardTitle>
          <CardDescription>Vincula un número de WhatsApp escaneando un código QR. La sesión queda guardada y cifrada en este servidor.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <StatusPill />
            {live.name && <span className="text-sm text-muted-foreground">{live.name}</span>}
          </div>
          <dl className="grid grid-cols-2 gap-4 text-sm">
            <div>
              <dt className="text-muted-foreground">Número vinculado</dt>
              <dd className="font-medium">{live.phone ? `+${live.phone}` : 'Ninguno'}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{live.status === 'CONNECTED' ? 'Conectado desde' : 'Última conexión'}</dt>
              <dd className="font-medium">{live.connectedAt ? new Date(live.connectedAt).toLocaleString('es') : '—'}</dd>
            </div>
          </dl>
          {insecure && live.status !== 'CONNECTED' && (
            <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              Esta página no usa HTTPS: el código QR viaja sin cifrar hasta tu navegador. Vincula desde una red de confianza (no un Wi-Fi público).
            </p>
          )}
          {live.error && live.status !== 'CONNECTED' && <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">{live.error}</p>}

          {idle && !accepted && (
            <>
              <Warning />
              <ActionForm action={connect}>
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" name="accept" value="on" className="mt-0.5 h-4 w-4 rounded border-input" />
                  Entiendo el riesgo y solo escribiré a mis propios clientes.
                </label>
                <SubmitButton>
                  <QrCode className="mr-2 h-4 w-4" /> Generar código QR
                </SubmitButton>
              </ActionForm>
            </>
          )}

          <div className="flex flex-wrap gap-2">
            {idle && accepted && (
              <ActionButton action={connect}>
                {live.linked ? (
                  <>
                    <Smartphone className="mr-2 h-4 w-4" /> Conectar
                  </>
                ) : (
                  <>
                    <QrCode className="mr-2 h-4 w-4" /> Generar código QR
                  </>
                )}
              </ActionButton>
            )}
            {live.wanted && (
              <ActionButton action={disconnect} variant="outline" confirm={live.linked ? '¿Desconectar? La vinculación se conserva y podrás reconectar sin escanear.' : undefined}>
                <Unplug className="mr-2 h-4 w-4" /> {live.linked ? 'Desconectar' : 'Cancelar'}
              </ActionButton>
            )}
            {live.linked && (
              <>
                <ActionButton action={relink} variant="outline" confirm="Se cierra la sesión actual y se genera un QR nuevo para vincular este u otro número. ¿Continuar?">
                  <RefreshCw className="mr-2 h-4 w-4" /> Volver a vincular
                </ActionButton>
                <ActionButton action={unlink} variant="outline" confirm="Se cierra la sesión en WhatsApp y se borra de este servidor. ¿Continuar?">
                  Desvincular
                </ActionButton>
              </>
            )}
          </div>
          {accepted && (
            <details className="text-sm">
              <summary className="cursor-pointer text-muted-foreground">Advertencia aceptada: {accepted}</summary>
              <div className="mt-2">
                <Warning />
              </div>
            </details>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Código QR</CardTitle>
          <CardDescription>En el teléfono: WhatsApp → Ajustes → Dispositivos vinculados → Vincular un dispositivo.</CardDescription>
        </CardHeader>
        <CardContent className="flex min-h-[340px] flex-col items-center justify-center gap-3 text-center">
          {live.status === 'WAITING_SCAN' && live.qr ? (
            <>
              {/* El QR necesita fondo blanco también en modo oscuro. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={live.qr} alt="Código QR para vincular WhatsApp" width={300} height={300} className="rounded-lg border" style={{ backgroundColor: '#ffffff' }} />
              <p className="text-sm text-muted-foreground">Se renueva solo cada pocos segundos. Caduca si no se escanea en unos 3 minutos.</p>
            </>
          ) : live.status === 'CONNECTED' ? (
            <>
              <Smartphone className="h-12 w-12 text-green-600" />
              <p className="font-medium">Vinculado con +{live.phone}</p>
            </>
          ) : live.wanted ? (
            <>
              <Loader2 className="h-10 w-10 animate-spin text-blue-600" />
              <p className="text-sm text-muted-foreground">{live.linked ? 'Reconectando con la sesión guardada…' : 'Pidiendo el código a WhatsApp…'}</p>
            </>
          ) : (
            <>
              <QrCode className="h-12 w-12 text-gray-400" />
              <p className="text-sm text-muted-foreground">{live.linked ? 'La sesión está guardada: pulsa «Conectar».' : 'Aquí aparecerá el código QR.'}</p>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

export function LiveNumbers() {
  const { live } = useLive()
  const items: Array<[string, string]> = live
    ? [
        ['Número', live.phone ? `+${live.phone}` : 'Sin vincular'],
        ['En cola', String(live.queued)],
        ['Sin leer', String(live.unread)],
        ['Errores seguidos', String(live.consecutiveErrors)],
        ['Cola', live.block ?? 'Lista para enviar'],
        ['Siguiente envío', live.nextSendAt && new Date(live.nextSendAt) > new Date() ? new Date(live.nextSendAt).toLocaleTimeString('es') : 'Sin espera'],
      ]
    : []
  return (
    <dl className="grid grid-cols-2 gap-4 md:grid-cols-3">
      {items.map(([k, v]) => (
        <div key={k} className="rounded-lg border bg-gray-50 p-3">
          <dt className="text-xs text-muted-foreground">{k}</dt>
          <dd className="mt-1 text-base font-semibold">{v}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Motivo por el que la cola no avanza, en vivo. */
export function QueueState() {
  const { live } = useLive()
  if (!live) return null
  return (
    <p className={live.queued > 0 && live.block ? 'rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900' : 'text-sm text-muted-foreground'}>
      {live.queued} en cola · {live.block ? `No están saliendo: ${live.block}` : 'Lista para enviar'}
    </p>
  )
}

/** Refresca los datos del servidor de la pestaña mientras está visible. */
export function AutoRefresh({ ms = 10_000 }: { ms?: number }) {
  const router = useRouter()
  useEffect(() => {
    const t = setInterval(() => document.visibilityState === 'visible' && router.refresh(), ms)
    return () => clearInterval(t)
  }, [router, ms])
  return null
}
