'use client'

import { useState, useTransition } from 'react'
import { toast } from 'react-hot-toast'
import { Copy, Link2, Loader2 } from 'lucide-react'
import type { WaSettings } from '@prisma/client'
import { Button } from '@/components/ui/button'
import { ActionButton, ActionForm, SubmitButton } from '@/components/forms/action-form'
import { CheckboxField, FormGrid, SelectField, TextField } from '@/components/forms/fields'
import { connectTelegram, saveChannelSettings, sendTelegramLink, telegramLinkFor, unlinkTelegram } from './tg-actions'

export function TelegramConnectForm({ hasBot }: { hasBot: boolean }) {
  return (
    <ActionForm action={connectTelegram} resetOnSuccess>
      <TextField
        name="token"
        label={hasBot ? 'Cambiar el token del bot' : 'Token del bot'}
        type="password"
        autoComplete="off"
        placeholder="123456789:AA…"
        hint="Se comprueba con Telegram antes de guardarlo y se guarda cifrado. Nunca se vuelve a mostrar."
      />
      <SubmitButton>{hasBot ? 'Cambiar bot' : 'Conectar bot'}</SubmitButton>
    </ActionForm>
  )
}

const MODES = [
  { value: 'WHATSAPP_FIRST', label: 'WhatsApp principal y Telegram alternativo' },
  { value: 'WHATSAPP_ONLY', label: 'Solo WhatsApp' },
  { value: 'TELEGRAM_ONLY', label: 'Solo Telegram' },
]

export function ChannelSettingsForm({ s }: { s: WaSettings }) {
  return (
    <ActionForm action={saveChannelSettings}>
      <SelectField name="channelMode" label="Canales" options={MODES} defaultValue={s.channelMode} />
      <div className="space-y-2 rounded-md border bg-gray-50 p-3">
        <CheckboxField name="fallbackEnabled" label="Si WhatsApp no puede, enviar por Telegram a quien lo tenga vinculado" defaultChecked={s.fallbackEnabled} />
        <CheckboxField name="autoRetry" label="Reintentar solos los errores pasajeros" defaultChecked={s.autoRetry} />
      </div>
      <FormGrid>
        <TextField
          name="fallbackStuckMin"
          label="Pasar a Telegram si WhatsApp no pudo enviarlo en (min)"
          type="number"
          min={0}
          max={1440}
          defaultValue={s.fallbackStuckMin}
          hint="Cuenta mientras WhatsApp está desconectado o en pausa. 0 = no pasar por esta causa."
        />
        <TextField
          name="fallbackUndeliveredMin"
          label="Enviar también por Telegram si WhatsApp no confirma la entrega en (min)"
          type="number"
          min={0}
          max={1440}
          defaultValue={s.fallbackUndeliveredMin}
          hint="0 = nunca (recomendado). Con otro valor, un cliente con el teléfono apagado puede recibirlo por los dos canales."
        />
        <TextField name="maxAttempts" label="Intentos máximos por WhatsApp" type="number" min={1} max={10} defaultValue={s.maxAttempts} />
        <TextField name="retryDelayMin" label="Espera entre intentos de WhatsApp (min)" type="number" min={1} max={240} defaultValue={s.retryDelayMin} />
        <TextField name="tgMaxAttempts" label="Intentos máximos por Telegram" type="number" min={1} max={10} defaultValue={s.tgMaxAttempts} />
        <TextField name="tgRetryDelayMin" label="Espera entre intentos de Telegram (min)" type="number" min={1} max={240} defaultValue={s.tgRetryDelayMin} />
      </FormGrid>
      <p className="text-xs text-muted-foreground">
        Un mensaje que WhatsApp confirmó (aceptado o entregado) nunca se repite por Telegram, salvo la opción de entrega sin confirmar. Si un envío quedó
        interrumpido y no se sabe si salió, no se repite por ningún canal.
      </p>
      <SubmitButton>Guardar canales</SubmitButton>
    </ActionForm>
  )
}

/** Vincular Telegram de un cliente: muestra su enlace único para copiarlo, o lo envía por WhatsApp. */
export function TelegramLinkControls({ customerId, linked, canSendWhatsApp, canWrite }: { customerId: string; linked: boolean; canSendWhatsApp: boolean; canWrite: boolean }) {
  const [url, setUrl] = useState<string | null>(null)
  const [busy, start] = useTransition()
  const create = () =>
    start(async () => {
      const r = await telegramLinkFor(customerId)
      if (r.error || !r.url) toast.error(r.error ?? 'No se pudo crear el enlace')
      else setUrl(r.url)
    })
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" onClick={create} disabled={busy}>
          {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Link2 className="mr-1 h-4 w-4" />}
          {linked ? 'Enlace para vincular otra cuenta' : 'Crear enlace de vinculación'}
        </Button>
        {canSendWhatsApp && (
          <ActionButton action={sendTelegramLink} fields={{ id: customerId }} size="sm" variant="outline" confirm="¿Enviar al cliente su enlace de Telegram por WhatsApp?">
            Enviar enlace por WhatsApp
          </ActionButton>
        )}
        {linked && canWrite && (
          <ActionButton action={unlinkTelegram} fields={{ id: customerId }} size="sm" variant="ghost" className="text-red-600" confirm="¿Desvincular el Telegram de este cliente? Dejará de recibir avisos por ahí.">
            Desvincular Telegram
          </ActionButton>
        )}
      </div>
      {url && (
        <div className="flex items-center gap-2 rounded-md border bg-gray-50 p-2 text-xs">
          <code className="flex-1 break-all">{url}</code>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => navigator.clipboard.writeText(url).then(() => toast.success('Enlace copiado'))}
            aria-label="Copiar enlace"
          >
            <Copy className="h-4 w-4" />
          </Button>
        </div>
      )}
      {url && <p className="text-xs text-muted-foreground">Vale 7 días y una sola vez. El cliente lo abre, pulsa «Iniciar» en el bot y queda vinculado.</p>}
    </div>
  )
}
