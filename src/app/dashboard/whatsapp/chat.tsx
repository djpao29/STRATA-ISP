'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { Check, CheckCheck, Clock, MessageSquare, Search, XCircle } from 'lucide-react'
import { ActionButton, ActionForm, SubmitButton } from '@/components/forms/action-form'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { usePolling } from '@/components/monitoring/use-polling'
import { cn } from '@/lib/utils'
import { addOptOut, markRead, removeOptOut, reply } from './qr-actions'
import { MESSAGE_STATUS } from './labels'
import { useLive } from './live'

type Msg = { id: string; out: boolean; kind: string; status: string; body: string; error: string | null; by: string | null; at: string }
type Data = {
  list: Array<{ id: string; address: string; name: string | null; customer: boolean; unread: number; lastText: string | null; at: string }>
  open: null | { id: string; address: string; name: string | null; customer: { id: string; name: string } | null; optedOut: boolean; canReply: boolean; more: boolean; messages: Msg[] }
}

const phone = (a: string) => (a.startsWith('lid:') ? 'Número oculto' : `+${a}`)

function StatusIcon({ m }: { m: Msg }) {
  const label = MESSAGE_STATUS[m.status]?.[0] ?? m.status
  const Icon = m.status === 'READ' || m.status === 'DELIVERED' ? CheckCheck : m.status === 'SENT' ? Check : m.status === 'QUEUED' || m.status === 'SENDING' ? Clock : XCircle
  const color = m.status === 'READ' ? 'text-blue-600' : ['FAILED', 'CANCELLED', 'EXPIRED'].includes(m.status) ? 'text-red-600' : 'text-gray-500'
  return (
    <span title={label} className={cn('inline-flex', color)}>
      <Icon className="h-3.5 w-3.5" aria-label={label} />
    </span>
  )
}

export function Conversations({ initial, templates }: { initial?: string; templates: Array<{ id: string; name: string; body: string }> }) {
  const { live } = useLive()
  const [q, setQ] = useState('')
  const [query, setQuery] = useState('')
  const [id, setId] = useState(initial ?? '')
  const [limit, setLimit] = useState(100)
  const { data, error, reload } = usePolling<Data>(`/api/whatsapp/conversations?q=${encodeURIComponent(query)}&id=${id}&limit=${limit}`, 3000)
  const box = useRef<HTMLDivElement>(null)
  const text = useRef<HTMLTextAreaElement>(null)
  const open = data?.open && data.open.id === id ? data.open : null
  const unread = data?.list.find((c) => c.id === id)?.unread ?? 0
  const last = open?.messages.at(-1)?.id

  useEffect(() => {
    const t = setTimeout(() => setQuery(q), 300)
    return () => clearTimeout(t)
  }, [q])
  useEffect(() => {
    if (id && unread > 0) void markRead(id).catch(() => undefined)
  }, [id, unread])
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight
  }, [last, id])

  return (
    <Card className="grid overflow-hidden md:h-[calc(100vh-290px)] md:min-h-[460px] md:grid-cols-[320px_1fr]">
      <div className={cn('flex min-h-0 flex-col border-r', id && 'hidden md:flex')}>
        <div className="relative border-b p-3">
          <Search className="absolute left-6 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <input value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar conversación" placeholder="Nombre, teléfono o texto" className="h-10 w-full rounded-md border border-input bg-background pl-10 pr-3 text-sm" />
        </div>
        <ul className="min-h-0 flex-1 overflow-y-auto">
          {error && <li className="p-4 text-sm text-red-700">{error}</li>}
          {data?.list.length === 0 && <li className="p-6 text-center text-sm text-muted-foreground">{query ? 'Nada coincide con la búsqueda.' : 'Todavía no hay conversaciones.'}</li>}
          {data?.list.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                onClick={() => {
                  setId(c.id)
                  setLimit(100)
                }}
                className={cn('flex w-full flex-col gap-0.5 border-b px-4 py-3 text-left hover:bg-gray-50', id === c.id && 'bg-blue-50')}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="truncate text-sm font-medium">{c.name ?? phone(c.address)}</span>
                  {c.unread > 0 && <span className="rounded-full bg-green-600 px-2 py-0.5 text-xs font-semibold text-white">{c.unread}</span>}
                </span>
                <span className="truncate text-xs text-muted-foreground">{c.lastText ?? ''}</span>
                <span className="text-xs text-muted-foreground">
                  {c.at}
                  {!c.customer && ' · no es cliente'}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>

      <div className={cn('flex min-h-[420px] flex-col md:min-h-0', !id && 'hidden md:flex')}>
        {!id ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 text-muted-foreground">
            <MessageSquare className="h-8 w-8" />
            <p className="text-sm">Elige una conversación</p>
          </div>
        ) : !open ? (
          <p className="p-6 text-sm text-muted-foreground">{data && !data.open ? 'La conversación no existe.' : 'Cargando…'}</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
              <div className="min-w-0">
                <button type="button" className="text-xs text-blue-700 md:hidden" onClick={() => setId('')}>
                  ← Conversaciones
                </button>
                <p className="truncate font-medium">{open.customer ? <Link href={`/dashboard/customers/${open.customer.id}`} className="hover:underline">{open.customer.name}</Link> : open.name ?? phone(open.address)}</p>
                <p className="text-xs text-muted-foreground">{phone(open.address)}</p>
              </div>
              {open.optedOut ? (
                <ActionButton key="in" action={removeOptOut} fields={{ conversationId: open.id }} variant="outline" size="sm" confirm="¿Confirmas que el cliente quiere volver a recibir mensajes?">
                  Quitar exclusión
                </ActionButton>
              ) : (
                <ActionButton key="out" action={addOptOut} fields={{ conversationId: open.id }} variant="outline" size="sm" confirm="¿Excluirlo de los envíos? Se cancelan sus mensajes en cola.">
                  Excluir de envíos
                </ActionButton>
              )}
            </div>
            {open.optedOut && <p className="bg-amber-50 px-4 py-2 text-sm text-amber-900">No desea recibir mensajes. Solo puedes contestarle dentro de las 24 horas siguientes a su último mensaje.</p>}
            <div ref={box} className="min-h-0 flex-1 space-y-2 overflow-y-auto bg-gray-50 p-4 max-md:max-h-[50vh]">
              {open.more && limit < 500 && (
                <div className="text-center">
                  <Button type="button" variant="ghost" size="sm" onClick={() => setLimit(limit + 100)}>
                    Ver mensajes anteriores
                  </Button>
                </div>
              )}
              {open.messages.map((m) => (
                <div key={m.id} className={cn('flex', m.out ? 'justify-end' : 'justify-start')}>
                  <div className={cn('max-w-[85%] rounded-lg border px-3 py-2 text-sm', m.out ? 'border-green-200 bg-green-100 text-gray-900' : 'bg-white text-gray-900')}>
                    <p className="whitespace-pre-wrap break-words">{m.body}</p>
                    <p className="mt-1 flex items-center justify-end gap-1.5 text-xs text-gray-600">
                      {m.kind === 'AUTOMATION' ? 'Automático · ' : m.kind === 'PHONE' ? 'Desde el teléfono · ' : m.by ? `${m.by} · ` : ''}
                      {m.at}
                      {m.out && <StatusIcon m={m} />}
                    </p>
                    {m.status === 'QUEUED' && (
                      <p className="mt-1 text-xs text-amber-700">
                        Sin enviar, en cola{m.kind === 'REPLY' ? (live?.status === 'CONNECTED' && !live.paused && !live.emergency ? '' : `: ${live?.block ?? ''}`) : live?.block ? `: ${live.block}` : ''}
                      </p>
                    )}
                    {m.error && <p className="mt-1 text-xs text-red-700">{m.error}</p>}
                  </div>
                </div>
              ))}
            </div>
            {open.canReply ? (
              <ActionForm action={reply} resetOnSuccess onSuccess={reload} className="space-y-2 border-t p-3" key={open.id}>
                <input type="hidden" name="id" value={open.id} />
                {templates.length > 0 && (
                  <select
                    aria-label="Usar plantilla"
                    value=""
                    onChange={(e) => {
                      const t = templates.find((x) => x.id === e.target.value)
                      if (t && text.current) {
                        text.current.value = t.body
                        text.current.focus()
                      }
                    }}
                    className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                  >
                    <option value="">Insertar plantilla…</option>
                    {templates.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                )}
                <div className="flex items-end gap-2">
                  <textarea ref={text} name="body" rows={2} maxLength={4000} aria-label="Respuesta" placeholder="Escribe una respuesta" className="flex-1 rounded-md border border-input bg-background px-3 py-2 text-sm" />
                  <SubmitButton>Enviar</SubmitButton>
                </div>
              </ActionForm>
            ) : (
              <p className="border-t p-4 text-sm text-muted-foreground">Este número no es de un cliente y no ha escrito: no se le puede enviar.</p>
            )}
          </>
        )}
      </div>
    </Card>
  )
}
