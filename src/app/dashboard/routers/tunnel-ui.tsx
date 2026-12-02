'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { ChevronDown, Keyboard, Plus, QrCode } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ActionForm, SubmitButton } from '@/components/forms/action-form'
import { CheckboxField } from '@/components/forms/fields'
import { readQr, replaceQrAction, revokeTunnelAction } from './qr-actions'
import { QrScanner, useScanKey } from './qr-scanner'

/** «+ Agregar router»: registro manual o por QR de WireGuard. */
export function AddRouterMenu({ canQr }: { canQr: boolean }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button>
          <Plus className="mr-2 h-4 w-4" />
          Agregar router
          <ChevronDown className="ml-2 h-4 w-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuItem asChild>
          <Link href="/dashboard/routers/new" className="flex cursor-pointer items-start gap-3">
            <Keyboard className="mt-0.5 h-4 w-4" />
            <span>
              <span className="block font-medium">Registro manual</span>
              <span className="block text-xs text-muted-foreground">IP, puerto, usuario y contraseña de la API</span>
            </span>
          </Link>
        </DropdownMenuItem>
        {canQr ? (
          <DropdownMenuItem asChild>
            <Link href="/dashboard/routers/new/qr" className="flex cursor-pointer items-start gap-3">
              <QrCode className="mt-0.5 h-4 w-4" />
              <span>
                <span className="block font-medium">Escanear código QR de WireGuard</span>
                <span className="block text-xs text-muted-foreground">Conecta por el túnel del MikroTik, sin escribir claves</span>
              </span>
            </Link>
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem disabled className="items-start gap-3">
            <QrCode className="mt-0.5 h-4 w-4" />
            <span>
              <span className="block font-medium">Escanear código QR de WireGuard</span>
              <span className="block text-xs">Solo administradores</span>
            </span>
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Cambia el túnel por el QR de otro peer del mismo MikroTik (claves nuevas, Back To Home, etc.). */
export function ReplaceQrButton({ routerId, routerName }: { routerId: string; routerName: string }) {
  const [open, setOpen] = useState(false)
  const [scanKey, rescan] = useScanKey()
  const [config, setConfig] = useState<string | null>(null)
  const [info, setInfo] = useState('')
  const [error, setError] = useState('')
  const [busy, start] = useTransition()
  const close = () => {
    setOpen(false)
    setConfig(null)
    setInfo('')
    setError('')
  }
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        Reemplazar QR
      </Button>
      <Modal open={open} onClose={close} title={`Reemplazar QR de ${routerName}`}>
        {!config ? (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">Escanea el QR de otro peer del mismo MikroTik. Si no conecta, se mantiene el actual.</p>
            {error && <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
            <QrScanner
              key={scanKey}
              busy={busy}
              onCancel={close}
              onText={(text) =>
                start(async () => {
                  const r = await readQr(text)
                  if (r.error || !r.preview) {
                    setError(r.error ?? 'QR inválido')
                    rescan()
                  } else {
                    setError('')
                    setInfo(`${r.preview.endpoint} · ${r.preview.addresses.join(', ')} · clave pública ${r.preview.publicKey}`)
                    setConfig(text)
                  }
                })
              }
            />
          </div>
        ) : (
          <ActionForm action={replaceQrAction} onSuccess={close}>
            <input type="hidden" name="id" value={routerId} />
            <input type="hidden" name="config" value={config} />
            <p className="break-all rounded-md border bg-gray-50 p-3 font-mono text-xs">{info}</p>
            <div className="flex gap-2">
              <SubmitButton>Probar y reemplazar</SubmitButton>
              <Button type="button" variant="outline" onClick={() => (setConfig(null), rescan())}>
                Escanear otro
              </Button>
            </div>
          </ActionForm>
        )}
      </Modal>
    </>
  )
}

/**
 * Se queda montado aunque el túnel ya esté revocado (sin botón): si desapareciera al refrescarse la lista,
 * su formulario se desmontaría antes de mostrar el resultado.
 */
export function RevokeButton({ routerId, routerName, apiOnline, revoked }: { routerId: string; routerName: string; apiOnline: boolean; revoked: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      {!revoked && (
        <Button variant="ghost" size="sm" className="text-red-600" onClick={() => setOpen(true)}>
          Revocar
        </Button>
      )}
      <Modal open={open} onClose={() => setOpen(false)} title={`Revocar el túnel de ${routerName}`}>
        <ActionForm action={revokeTunnelAction} onSuccess={() => setOpen(false)}>
          <input type="hidden" name="id" value={routerId} />
          <p className="text-sm">
            Se cierra el túnel en este servidor y se borra la clave privada guardada. El router y sus clientes siguen registrados, pero el panel ya no podrá
            entrar a él hasta que escanees un QR nuevo.
          </p>
          <CheckboxField name="disableOnRouter" label="Deshabilitar también el peer en el MikroTik (por la API, antes de cerrar el túnel)" defaultChecked={apiOnline} />
          <SubmitButton variant="destructive">Revocar túnel</SubmitButton>
        </ActionForm>
      </Modal>
    </>
  )
}
