'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { useFormState } from 'react-dom'
import { AlertTriangle, CheckCircle2, ShieldCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { FieldErrorsProvider, SubmitButton } from '@/components/forms/action-form'
import { CheckboxField, FormGrid, TextField } from '@/components/forms/fields'
import { readQr, registerQr, type QrPreview, type RegisterState } from '../../qr-actions'
import { QrScanner, useScanKey } from '../../qr-scanner'

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[9rem_1fr] gap-2 border-b py-1.5 last:border-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="break-all font-mono text-xs">{children}</dd>
    </div>
  )
}

export function QrRegister() {
  const [scanKey, rescan] = useScanKey()
  const [config, setConfig] = useState<string | null>(null)
  const [preview, setPreview] = useState<QrPreview | null>(null)
  const [readError, setReadError] = useState('')
  const [validating, start] = useTransition()
  const [state, action] = useFormState<RegisterState, FormData>(registerQr, {})

  const reset = () => {
    setConfig(null)
    setPreview(null)
    setReadError('')
    rescan()
  }

  const onText = (text: string) =>
    start(async () => {
      setReadError('')
      const r = await readQr(text)
      if (r.error || !r.preview) {
        setReadError(r.error ?? 'No se pudo validar el QR.')
        rescan()
        return
      }
      setConfig(text)
      setPreview(r.preview)
    })

  // Resultado del registro: se muestra tal cual quedó (conectado o con lo que falta).
  if (state.routerId) {
    const ok = state.status === 'UP' && state.apiOk
    return (
      <div className="space-y-4">
        <div className={`flex gap-3 rounded-md border p-4 text-sm ${ok ? 'border-green-200 bg-green-50 text-green-800' : 'border-amber-200 bg-amber-50 text-amber-900'}`}>
          {ok ? <CheckCircle2 className="h-5 w-5 shrink-0" /> : <AlertTriangle className="h-5 w-5 shrink-0" />}
          <div className="space-y-1">
            <p className="font-medium">{ok ? 'Router registrado y conectado' : state.status === 'UP' ? 'Router registrado: el túnel está arriba, falta la API' : 'Router registrado, pero falta completar el aprovisionamiento'}</p>
            <p>{state.message ?? state.error}</p>
            {!ok && <p>Cuando lo corrijas, pulsa «Comprobar» en la lista de routers.</p>}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button asChild>
            <Link href="/dashboard/routers#tuneles">Ver en la lista de routers</Link>
          </Button>
          <Button variant="outline" onClick={() => window.location.reload()}>
            Registrar otro
          </Button>
        </div>
      </div>
    )
  }

  if (!preview || !config) {
    return (
      <div className="space-y-3">
        {readError && (
          <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {readError}
          </div>
        )}
        <QrScanner key={scanKey} onText={onText} busy={validating} onCancel={() => (window.location.href = '/dashboard/routers')} />
      </div>
    )
  }

  const wide = preview.allowedIPs.some((a) => a === '0.0.0.0/0' || a === '::/0')
  return (
    <div className="space-y-5">
      <div className="flex items-center gap-2 text-sm font-medium text-green-700">
        <ShieldCheck className="h-5 w-5" /> Configuración WireGuard válida
      </div>
      <dl className="rounded-md border bg-gray-50 px-3 py-1">
        <Row label="Endpoint">{preview.endpointHost}</Row>
        <Row label="Puerto (UDP)">{preview.endpointPort}</Row>
        <Row label="Dirección (Address)">{preview.addresses.join(', ')}</Row>
        <Row label="DNS">{preview.dns.join(', ') || '—'}</Row>
        <Row label="AllowedIPs">{preview.allowedIPs.join(', ') || '—'}</Row>
        <Row label="PersistentKeepalive">{preview.keepalive ?? '—'}</Row>
        <Row label="ListenPort">{preview.listenPort ?? '—'}</Row>
        <Row label="PresharedKey">{preview.hasPresharedKey ? 'sí (se guarda cifrada)' : 'no'}</Row>
        <Row label="Clave pública del router">{preview.peerPublicKey}</Row>
        <Row label="Clave pública del cliente">{preview.publicKey}</Row>
        <Row label="Clave privada">{preview.privateKey} (se guarda cifrada, no se vuelve a mostrar)</Row>
      </dl>

      {preview.duplicate && (
        <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {preview.duplicate}
        </div>
      )}
      {!preview.agent.ok && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          {preview.agent.problem} Puedes guardarlo igual: quedará pendiente de aprovisionamiento y no se dará por conectado.
        </div>
      )}
      {wide && (
        <p className="rounded-md border bg-blue-50 px-3 py-2 text-xs text-blue-900">
          El QR trae AllowedIPs {preview.allowedIPs.join(', ')} (todo el tráfico). El servidor no lo usa así: por el túnel solo pasa lo que va a la IP del router.
        </p>
      )}
      <p className="text-xs text-amber-800">
        Usa un peer exclusivo para el panel: si el mismo QR está en un teléfono u otro equipo, los dos se quitarán la conexión.
      </p>

      {!preview.duplicate && (
        <form action={action} className="space-y-4" noValidate>
          <input type="hidden" name="config" value={config} />
          {state.error && !state.routerId && (
            <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {state.error}
            </div>
          )}
          <FieldErrorsProvider errors={state.fieldErrors}>
            <FormGrid>
              <TextField name="name" label="Nombre del router" required maxLength={100} placeholder="Ej. Torre norte" />
              <TextField
                name="routerAddress"
                label="IP del router en el túnel"
                required
                defaultValue={preview.routerAddress ?? ''}
                hint={preview.routerAddress ? 'Deducida del QR (DNS). Cámbiala si la API del router está en otra IP del túnel.' : 'Es la IP de la interfaz WireGuard del MikroTik.'}
              />
              <TextField name="username" label="Usuario de la API" required autoComplete="off" />
              <TextField name="password" label="Contraseña de la API" type="password" required autoComplete="new-password" hint="Se guarda cifrada" />
              <TextField name="port" label="Puerto API REST" type="number" min={1} max={65535} defaultValue={80} hint="80 (servicio www) o 443 (www-ssl). El túnel ya va cifrado." />
            </FormGrid>
          </FieldErrorsProvider>
          <div className="space-y-2 rounded-md border bg-gray-50 p-3">
            <CheckboxField name="useHttps" label="Usar HTTPS (actívalo si usas el puerto 443)" />
            <CheckboxField name="verifyTls" label="Validar el certificado TLS" />
            <CheckboxField name="monitoringEnabled" label="Incluir en el monitoreo automático" defaultChecked />
          </div>
          <div className="flex flex-wrap gap-2">
            <SubmitButton>Registrar y conectar</SubmitButton>
            <Button type="button" variant="outline" onClick={reset}>
              Escanear otro QR
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">Al registrar se abre el túnel desde este servidor, se espera el handshake y se prueba la API (hasta 30 s).</p>
        </form>
      )}
      {preview.duplicate && (
        <Button type="button" variant="outline" onClick={reset}>
          Escanear otro QR
        </Button>
      )}
    </div>
  )
}
