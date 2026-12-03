import Link from 'next/link'
import type { AttemptOutcome } from '@prisma/client'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { DataTable } from '@/components/app/data-table'
import { PAGE_SIZE, Pagination } from '@/components/app/list-controls'
import { StatCard, StatGrid } from '@/components/app/stat-card'
import { ActionButton } from '@/components/forms/action-form'
import { prisma } from '@/lib/prisma'
import type { CurrentUser } from '@/lib/session'
import { formatDateTime } from '@/lib/format'
import { telegramEnabled } from '@/lib/tg/engine'
import { getSettings } from '@/lib/wa/state'
import { ChannelSettingsForm, TelegramAccountForms, TelegramAccountLogout, TelegramConnectForm } from './tg-forms'
import { telegramCommand, unlinkTelegram } from './tg-actions'
import { MESSAGE_STATUS } from './labels'

const OUTCOME: Record<AttemptOutcome, [string, string]> = {
  ACCEPTED: ['Aceptado', 'bg-green-100 text-green-800'],
  RETRY: ['Reintento', 'bg-amber-100 text-amber-900'],
  FAILED: ['Falló', 'bg-red-100 text-red-800'],
  FALLBACK: ['Pasó a Telegram', 'bg-sky-100 text-sky-800'],
  SKIPPED: ['Omitido', 'bg-gray-100 text-gray-700'],
}
const CHANNEL = { WHATSAPP: 'WhatsApp', TELEGRAM: 'Telegram' } as const

export async function TelegramTab({ user }: { user: CurrentUser }) {
  const [account, peers, bot, links] = await Promise.all([
    prisma.telegramAccount.findUnique({ where: { tenantId: user.tenantId } }),
    prisma.telegramPeer.groupBy({ by: ['found'], where: { tenantId: user.tenantId }, _count: true }),
    prisma.telegramBot.findUnique({ where: { tenantId: user.tenantId } }),
    prisma.telegramLink.findMany({ where: { tenantId: user.tenantId }, orderBy: [{ active: 'desc' }, { linkedAt: 'desc' }], include: { customer: { select: { id: true, firstName: true, lastName: true } } } }),
  ])
  const active = links.filter((l) => l.active)
  const tz = user.tenant.timezone
  const state = !bot ? ['Sin configurar', 'bg-gray-100 text-gray-700'] : bot.status === 'CONNECTED' ? ['Conectado', 'bg-green-100 text-green-800'] : bot.status === 'ERROR' ? ['Error', 'bg-red-100 text-red-800'] : ['Desconectado', 'bg-gray-200 text-gray-800']
  const accState = !account
    ? ['Sin configurar', 'bg-gray-100 text-gray-700']
    : ({
        CONNECTED: ['Conectada', 'bg-green-100 text-green-800'],
        WAITING_CODE: ['Esperando el código', 'bg-amber-100 text-amber-900'],
        WAITING_PASSWORD: ['Esperando la contraseña', 'bg-amber-100 text-amber-900'],
        ERROR: ['Error', 'bg-red-100 text-red-800'],
        DISCONNECTED: ['Desconectada', 'bg-gray-200 text-gray-800'],
      } as const)[account.status]
  const found = peers.find((p) => p.found)?._count ?? 0
  const missing = peers.find((p) => !p.found)?._count ?? 0
  const isAdmin = user.role === 'ADMIN'
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            Cuenta de Telegram por número <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${accState[1]}`}>{accState[0]}</span>
          </CardTitle>
          <CardDescription>
            Escribe a los clientes por su número de teléfono, sin que tengan que vincularse. Solo llega a quien tenga Telegram con ese mismo número y permita que lo
            encuentren por él. Inicia sesión con la cuenta de Telegram de la empresa: necesitas su API ID y API hash (my.telegram.org › API development tools).
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
            Telegram limita y puede bloquear las cuentas que escriben en masa a personas que no las tienen como contacto. Usa una cuenta solo para esto, empieza con
            pocos mensajes y ritmo lento (Canales y reintentos). Si Telegram pide esperar, el sistema se detiene solo.
          </p>
          {account && (
            <dl className="grid grid-cols-1 gap-2 rounded-md border bg-gray-50 p-3 text-sm sm:grid-cols-4">
              <div>
                <dt className="text-xs text-muted-foreground">Cuenta</dt>
                <dd>
                  +{account.phone}
                  {account.username ? ` · @${account.username}` : ''}
                  {account.name ? ` · ${account.name}` : ''}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Conectada desde</dt>
                <dd>{account.connectedAt ? formatDateTime(account.connectedAt, tz) : '—'}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Clientes encontrados / sin Telegram</dt>
                <dd>
                  {found} / {missing}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Último envío</dt>
                <dd>{account.lastSentAt ? formatDateTime(account.lastSentAt, tz) : '—'}</dd>
              </div>
              {account.floodUntil && account.floodUntil > new Date() && <div className="text-amber-800 sm:col-span-4">Telegram pidió esperar: no se envía por la cuenta hasta {formatDateTime(account.floodUntil, tz)}.</div>}
              {account.lastError && <div className="text-red-700 sm:col-span-4">Último error: {account.lastError}</div>}
            </dl>
          )}
          {isAdmin ? (
            <div className="space-y-3">
              <TelegramAccountForms status={account?.status ?? null} phone={account?.phone ?? null} />
              {account && account.status !== 'DISCONNECTED' && <TelegramAccountLogout />}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">Solo un administrador puede iniciar o cerrar la sesión de la cuenta.</p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            Bot de Telegram <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${state[1]}`}>{state[0]}</span>
          </CardTitle>
          <CardDescription>
            Canal alternativo para los clientes que vinculen su Telegram. Usa la Bot API oficial: crea el bot con @BotFather (comando /newbot) y pega aquí su token.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {!telegramEnabled() && <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">El motor de Telegram está desactivado en este servidor.</p>}
          {bot && (
            <dl className="grid grid-cols-1 gap-2 rounded-md border bg-gray-50 p-3 text-sm sm:grid-cols-4">
              <div>
                <dt className="text-xs text-muted-foreground">Bot</dt>
                <dd>
                  <a href={`https://t.me/${bot.username}`} target="_blank" rel="noreferrer" className="text-blue-700 underline">
                    @{bot.username}
                  </a>{' '}
                  · {bot.name}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Conectado desde</dt>
                <dd>{formatDateTime(bot.connectedAt, tz)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Última lectura de mensajes</dt>
                <dd>{bot.lastPollAt ? formatDateTime(bot.lastPollAt, tz) : '—'}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Clientes vinculados</dt>
                <dd>{active.length}</dd>
              </div>
              {bot.lastError && <div className="text-red-700 sm:col-span-4">Último error: {bot.lastError}</div>}
            </dl>
          )}
          {bot && (
            <div className="flex flex-wrap gap-2">
              {bot.status === 'CONNECTED' ? (
                <ActionButton action={telegramCommand} fields={{ cmd: 'disconnect' }} variant="outline" size="sm" confirm="¿Desconectar Telegram? No se enviará ni se leerá nada por Telegram hasta reconectarlo.">
                  Desconectar
                </ActionButton>
              ) : (
                <ActionButton action={telegramCommand} fields={{ cmd: 'reconnect' }} size="sm">
                  Reconectar
                </ActionButton>
              )}
              <ActionButton action={telegramCommand} fields={{ cmd: 'remove' }} variant="ghost" size="sm" className="text-red-600" confirm="¿Borrar el bot de este servidor (token incluido)? Los clientes vinculados se conservan.">
                Borrar bot
              </ActionButton>
            </div>
          )}
          <TelegramConnectForm hasBot={!!bot} />
        </CardContent>
      </Card>

      <DataTable title="Clientes con Telegram" headers={['Cliente', 'Telegram', 'Vinculado', 'Estado', '']} rowCount={links.length} emptyText="Ningún cliente ha vinculado su Telegram. Crea su enlace desde la ficha del cliente.">
        {links.map((l) => (
          <tr key={l.id}>
            <td>
              <Link href={`/dashboard/customers/${l.customer.id}`} className="text-blue-700 hover:underline">
                {l.customer.firstName} {l.customer.lastName}
              </Link>
            </td>
            <td>{l.username ? `@${l.username}` : l.name ?? '—'}</td>
            <td className="whitespace-nowrap">{formatDateTime(l.linkedAt, tz)}</td>
            <td className="!whitespace-normal">{l.active ? <span className="text-green-700">Activo</span> : <span className="text-gray-500">Desvinculado: {l.unlinkReason ?? '—'}</span>}</td>
            <td>
              {l.active && (
                <ActionButton action={unlinkTelegram} fields={{ id: l.customer.id }} size="sm" variant="outline" confirm="¿Desvincular el Telegram de este cliente?">
                  Desvincular
                </ActionButton>
              )}
            </td>
          </tr>
        ))}
      </DataTable>
    </div>
  )
}

export async function ChannelsTab({ user }: { user: CurrentUser }) {
  const s = await getSettings(user.tenantId)
  return (
    <Card>
      <CardHeader>
        <CardTitle>Canales y reintentos</CardTitle>
        <CardDescription>Todos los mensajes (manuales, en grupo y automáticos) usan estas reglas y las mismas plantillas.</CardDescription>
      </CardHeader>
      <CardContent>
        <ChannelSettingsForm s={s} />
      </CardContent>
    </Card>
  )
}

export async function MonitorTab({ user, page, channel }: { user: CurrentUser; page: number; channel?: string }) {
  const t = user.tenantId
  const tz = user.tenant.timezone
  const ch = channel === 'WHATSAPP' || channel === 'TELEGRAM' ? channel : undefined
  const sentStatuses = ['SENT', 'DELIVERED', 'READ'] as const
  const [wa, tg, fallback, delivered, pending, failed, attempts, total] = await Promise.all([
    prisma.waMessage.count({ where: { tenantId: t, channel: 'WHATSAPP', status: { in: [...sentStatuses] } } }),
    prisma.waMessage.count({ where: { tenantId: t, channel: 'TELEGRAM', status: { in: [...sentStatuses] } } }),
    prisma.waMessage.count({ where: { tenantId: t, fallback: true } }),
    prisma.waMessage.count({ where: { tenantId: t, channel: 'WHATSAPP', status: { in: ['DELIVERED', 'READ'] } } }),
    prisma.waMessage.count({ where: { tenantId: t, status: { in: ['QUEUED', 'SENDING'] } } }),
    prisma.waMessage.count({ where: { tenantId: t, status: 'FAILED' } }),
    prisma.messageAttempt.findMany({
      where: { tenantId: t, ...(ch ? { channel: ch } : {}) },
      orderBy: { at: 'desc' },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: { message: { select: { kind: true, channel: true, status: true, customer: { select: { id: true, firstName: true, lastName: true } } } } },
    }),
    prisma.messageAttempt.count({ where: { tenantId: t, ...(ch ? { channel: ch } : {}) } }),
  ])
  return (
    <div className="space-y-6">
      <StatGrid>
        <StatCard title="Enviados por WhatsApp" value={String(wa)} hint={`${delivered} con entrega confirmada`} />
        <StatCard title="Enviados por Telegram" value={String(tg)} hint="Aceptados por Telegram (no informa la entrega)" />
        <StatCard title="Por canal alternativo" value={String(fallback)} hint="WhatsApp no pudo y pasaron a Telegram" />
        <StatCard title="Pendientes" value={String(pending)} hint="En cola o enviándose" />
        <StatCard title="Fallidos" value={String(failed)} hint="Sin éxito en ningún canal" />
      </StatGrid>
      <div className="flex gap-2 text-sm">
        {[
          ['', 'Todos los canales'],
          ['WHATSAPP', 'WhatsApp'],
          ['TELEGRAM', 'Telegram'],
        ].map(([v, l]) => (
          <Link key={v} href={`/dashboard/whatsapp?tab=monitoreo${v ? `&canal=${v}` : ''}`} className={`rounded-md border px-3 py-1.5 ${(ch ?? '') === v ? 'border-blue-600 bg-blue-50 text-blue-700' : 'bg-white'}`}>
            {l}
          </Link>
        ))}
      </div>
      <DataTable title="Historial de intentos" headers={['Fecha y hora', 'Cliente', 'Canal', 'Resultado', 'Estado actual', 'Detalle']} rowCount={attempts.length} emptyText="Todavía no hay intentos registrados.">
        {attempts.map((a) => (
          <tr key={a.id}>
            <td className="whitespace-nowrap">{formatDateTime(a.at, tz)}</td>
            <td>
              {a.message.customer ? (
                <Link href={`/dashboard/customers/${a.message.customer.id}`} className="hover:underline">
                  {a.message.customer.firstName} {a.message.customer.lastName}
                </Link>
              ) : (
                '—'
              )}
            </td>
            <td>{CHANNEL[a.channel]}</td>
            <td>
              <span className={`whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${OUTCOME[a.outcome][1]}`}>{OUTCOME[a.outcome][0]}</span>
            </td>
            <td className="whitespace-nowrap text-xs">
              {CHANNEL[a.message.channel]} · {MESSAGE_STATUS[a.message.status]?.[0] ?? a.message.status}
            </td>
            <td className="max-w-md !whitespace-normal text-xs text-gray-700">{a.error ?? '—'}</td>
          </tr>
        ))}
      </DataTable>
      <Pagination page={page} total={total} basePath="/dashboard/whatsapp" params={{ tab: 'monitoreo', canal: ch }} />
    </div>
  )
}
