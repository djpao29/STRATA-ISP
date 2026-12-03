import Link from 'next/link'
import type { Prisma, WaMessageStatus } from '@prisma/client'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { DataTable } from '@/components/app/data-table'
import { PAGE_SIZE, Pagination } from '@/components/app/list-controls'
import { StatCard, StatGrid } from '@/components/app/stat-card'
import { StatusBadge } from '@/components/app/status-badge'
import { ActionButton } from '@/components/forms/action-form'
import { prisma } from '@/lib/prisma'
import type { CurrentUser } from '@/lib/session'
import { formatDateTime, formatDay } from '@/lib/format'
import { todayIn } from '@/lib/dates'
import type { Audience } from '@/lib/notifications'
import { BUILTIN, KINDS, ONLY_AUTO, VARIABLES } from '@/lib/wa/automations'
import { getSession, getSettings } from '@/lib/wa/state'
import { saveWhatsAppConfig, sendTestMessage } from './actions'
import { TestMessageForm, WhatsAppConfigForm } from './forms'
import { AutomationCard, CustomForm, MaintenanceForm, OptOutForm, SendBulkForm, SendOneForm, SettingsForm, TemplateButton } from './qr-forms'
import { AUDIENCES, MESSAGE_KIND, MESSAGE_STATUS } from './labels'
import { AutoRefresh, ConnectionPanel, LiveNumbers, QueueState } from './live'
import { Conversations } from './chat'
import { cancelMessage, clearQueue, deleteCustom, deleteTemplate, removeOptOut, retryMessage } from './qr-actions'

const variables = Object.entries(VARIABLES).map(([value, label]) => ({ value, label }))
const generalVariables = variables.filter((v) => !ONLY_AUTO.includes(v.value))

const zonesOf = async (tenantId: string) => (await prisma.zone.findMany({ where: { tenantId, isActive: true }, orderBy: { invoiceDay: 'asc' }, select: { id: true, name: true } })).map((z) => ({ value: z.id, label: z.name }))
const templatesOf = (tenantId: string) => prisma.waTemplate.findMany({ where: { tenantId }, orderBy: { name: 'asc' }, select: { id: true, name: true, body: true } })
const customersOf = async (tenantId: string, withPhone: boolean) =>
  (
    await prisma.customer.findMany({
      where: { tenantId, status: { not: 'CANCELLED' }, ...(withPhone ? { OR: [{ phone: { not: '' } }, { phone2: { not: null } }] } : {}) },
      select: { id: true, firstName: true, lastName: true, phone: true, phone2: true },
      orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }],
    })
  ).map((c) => ({ value: c.id, label: `${c.lastName}, ${c.firstName} · ${c.phone || c.phone2 || 'sin teléfono'}` }))

function Badge({ status }: { status: WaMessageStatus }) {
  const [label, cls] = MESSAGE_STATUS[status]
  return <span className={`whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${cls}`}>{label}</span>
}

const who = (m: { conversation: { address: string; name: string | null } }) => m.conversation.name ?? (m.conversation.address.startsWith('lid:') ? 'Número oculto' : `+${m.conversation.address}`)

export async function ConnectionTab({ user }: { user: CurrentUser }) {
  const [s, config] = await Promise.all([
    getSession(user.tenantId),
    prisma.whatsAppConfig.findUnique({ where: { tenantId: user.tenantId }, select: { phoneNumberId: true, displayPhone: true, isActive: true, updatedAt: true } }),
  ])
  return (
    <div className="space-y-6">
      <ConnectionPanel accepted={s.riskAcceptedAt ? `${s.riskAcceptedBy ?? ''} el ${formatDateTime(s.riskAcceptedAt, user.tenant.timezone)}` : null} />
      {/* La API oficial sigue disponible: la usan las campañas con plantillas de Clientes → Notificaciones push. */}
      <details className="rounded-lg border bg-card">
        <summary className="flex cursor-pointer items-center justify-between gap-3 p-6 text-sm font-medium">
          <span>API oficial de Meta (opcional, para las campañas de Notificaciones push)</span>
          <StatusBadge value={config?.isActive ? 'ACTIVE' : 'INACTIVE'} />
        </summary>
        <div className="grid gap-8 px-6 pb-6 lg:grid-cols-2">
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">{config ? `Última modificación: ${formatDateTime(config.updatedAt, user.tenant.timezone)}` : 'Todavía no está configurada.'} Es independiente de la conexión por QR.</p>
            <WhatsAppConfigForm action={saveWhatsAppConfig} config={config} />
          </div>
          {config && (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Los mensajes que inicia la empresa deben usar una plantilla aprobada en Meta. La plantilla &quot;hello_world&quot; viene aprobada en las cuentas nuevas y sirve para comprobar la conexión.
              </p>
              <TestMessageForm action={sendTestMessage} />
            </div>
          )}
        </div>
      </details>
    </div>
  )
}

export async function StatusTab({ user }: { user: CurrentUser }) {
  const [s, cfg, events, autos] = await Promise.all([
    getSession(user.tenantId),
    getSettings(user.tenantId),
    prisma.waEvent.findMany({ where: { tenantId: user.tenantId, type: { in: ['conexion', 'pausa', 'reanudar', 'emergencia'] } }, orderBy: { createdAt: 'desc' }, take: 15 }),
    prisma.waAutomation.count({ where: { tenantId: user.tenantId, enabled: true } }),
  ])
  const dayStart = new Date(Date.now() - 86_400_000)
  const groups = await prisma.waMessage.groupBy({ by: ['status'], where: { tenantId: user.tenantId, createdAt: { gte: dayStart } }, _count: true })
  const n = (...st: WaMessageStatus[]) => groups.filter((g) => st.includes(g.status)).reduce((t, g) => t + g._count, 0)
  return (
    <div className="space-y-6">
      <AutoRefresh />
      <Card>
        <CardHeader>
          <CardTitle>Estado de WhatsApp</CardTitle>
          <CardDescription>
            Horario {String(Math.floor(cfg.startMinute / 60)).padStart(2, '0')}:{String(cfg.startMinute % 60).padStart(2, '0')} a {String(Math.floor(cfg.endMinute / 60)).padStart(2, '0')}:{String(cfg.endMinute % 60).padStart(2, '0')} · {autos}{' '}
            automatizaciones activas · versión de WhatsApp Web {s.waVersion ?? 'sin consultar'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <LiveNumbers />
        </CardContent>
      </Card>
      <StatGrid>
        <StatCard title="Enviados (24 h)" value={n('SENT', 'DELIVERED', 'READ')} />
        <StatCard title="Entregados (24 h)" value={n('DELIVERED', 'READ')} />
        <StatCard title="Recibidos (24 h)" value={n('RECEIVED')} />
        <StatCard title="Fallidos (24 h)" value={n('FAILED')} />
      </StatGrid>
      <Events events={events} tz={user.tenant.timezone} title="Últimos cambios de conexión" />
    </div>
  )
}

function Events({ events, tz, title }: { events: Array<{ id: string; level: string; detail: string; createdAt: Date }>; tz: string; title: string }) {
  return (
    <DataTable title={title} headers={['Fecha', 'Nivel', 'Detalle']} rowCount={events.length} emptyText="Sin registros.">
      {events.map((e) => (
        <tr key={e.id}>
          <td className="whitespace-nowrap">{formatDateTime(e.createdAt, tz)}</td>
          <td>
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${e.level === 'error' ? 'bg-red-100 text-red-800' : e.level === 'warn' ? 'bg-yellow-100 text-yellow-800' : 'bg-gray-100 text-gray-800'}`}>
              {e.level === 'error' ? 'Error' : e.level === 'warn' ? 'Aviso' : 'Información'}
            </span>
          </td>
          <td className="!whitespace-normal">{e.detail}</td>
        </tr>
      ))}
    </DataTable>
  )
}

export async function ConversationsTab({ user, id }: { user: CurrentUser; id?: string }) {
  const templates = await templatesOf(user.tenantId)
  // Al responder no se rellenan variables: solo se ofrecen plantillas con texto fijo.
  return <Conversations initial={id} templates={templates.filter((t) => !/\{[a-z_]+\}/.test(t.body))} />
}

export async function SendTab({ user }: { user: CurrentUser }) {
  const [zones, templates, customers] = await Promise.all([zonesOf(user.tenantId), templatesOf(user.tenantId), customersOf(user.tenantId, true)])
  const usable = templates.filter((t) => !ONLY_AUTO.some((v) => t.body.includes(v)))
  return (
    <div className="grid gap-6 xl:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle>Mensaje a un cliente</CardTitle>
          <CardDescription>Se envía por la cola, respetando el horario y los intervalos.</CardDescription>
        </CardHeader>
        <CardContent>
          <SendOneForm customers={customers} templates={usable} variables={generalVariables} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Mensaje a un grupo de clientes</CardTitle>
          <CardDescription>Cada cliente recibe sus propios datos. Se omite a los excluidos y a los que no tienen teléfono.</CardDescription>
        </CardHeader>
        <CardContent>
          <SendBulkForm zones={zones} templates={usable} variables={generalVariables} />
        </CardContent>
      </Card>
    </div>
  )
}

export async function AutomationsTab({ user }: { user: CurrentUser }) {
  const tz = user.tenant.timezone
  const [autos, templates, zones] = await Promise.all([
    prisma.waAutomation.findMany({ where: { tenantId: user.tenantId }, orderBy: { createdAt: 'asc' } }),
    templatesOf(user.tenantId),
    zonesOf(user.tenantId),
  ])
  const counts = await prisma.waMessage.groupBy({ by: ['automationId'], where: { tenantId: user.tenantId, automationId: { not: null }, createdAt: { gte: new Date(Date.now() - 30 * 86_400_000) } }, _count: true })
  const options = templates.map((t) => ({ value: t.id, label: t.name }))
  const customs = autos.filter((a) => a.kind === 'CUSTOM')
  const system = autos.filter((a) => a.kind !== 'CUSTOM').sort((a, b) => BUILTIN.indexOf(a.kind) - BUILTIN.indexOf(b.kind))
  const view = (a: (typeof autos)[number]) => {
    const k = KINDS[a.kind]
    const aud = a.audience as Audience | null
    const label = aud ? (aud.type === 'zone' ? `Zona ${zones.find((z) => z.value === aud.zoneId)?.label ?? ''}` : AUDIENCES.find((x) => x.value === aud.type)?.label) : ''
    const when = a.onDate ? `el ${a.onDate.toISOString().slice(0, 10)}` : `el día ${a.monthDay} de cada mes`
    const n = counts.find((c) => c.automationId === a.id)?._count ?? 0
    return {
      id: a.id,
      name: a.name,
      kind: a.kind,
      enabled: a.enabled,
      templateId: a.templateId,
      days: a.days,
      rule: k.days ?? null,
      help: a.kind === 'CUSTOM' ? `«${templates.find((t) => t.id === a.templateId)?.name ?? ''}» a ${label}, ${when}.` : k.help,
      custom: a.kind === 'CUSTOM',
      today: `${n} en 30 días${a.enabledAt ? ` · activa desde ${formatDateTime(a.enabledAt, tz)}` : ''}`,
    }
  }
  return (
    <div className="space-y-6">
      <p className="rounded-md border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900">
        Todas vienen apagadas. Actívalas una a una: cada una avisa solo de lo que ocurra a partir de ese momento y vuelve a comprobar los datos justo antes de enviar (por ejemplo, no recuerda una factura ya pagada).
      </p>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {system.map((a) => (
          <AutomationCard key={a.id} a={view(a)} templates={options} />
        ))}
      </div>
      <Card>
        <CardHeader>
          <CardTitle>Enviar aviso de mantenimiento</CardTitle>
          <CardDescription>Usa la plantilla elegida en «Aviso de mantenimiento».</CardDescription>
        </CardHeader>
        <CardContent>
          <MaintenanceForm zones={zones} enabled={system.some((a) => a.kind === 'MAINTENANCE' && a.enabled)} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Mensajes personalizados</CardTitle>
          <CardDescription>Crea tus propios avisos con una plantilla, un grupo de clientes y una fecha.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {customs.length > 0 && (
            <div className="grid gap-4 md:grid-cols-2">
              {customs.map((a) => (
                <AutomationCard key={a.id} a={view(a)} templates={options}>
                  <ActionButton action={deleteCustom} fields={{ id: a.id }} size="sm" variant="ghost" confirm={`¿Eliminar «${a.name}»?`}>
                    Eliminar
                  </ActionButton>
                </AutomationCard>
              ))}
            </div>
          )}
          <CustomForm zones={zones} templates={options} />
        </CardContent>
      </Card>
    </div>
  )
}

export async function TemplatesTab({ user }: { user: CurrentUser }) {
  const templates = await prisma.waTemplate.findMany({ where: { tenantId: user.tenantId }, orderBy: { name: 'asc' }, include: { automations: { select: { name: true } } } })
  return (
    <DataTable title="Plantillas" headers={['Nombre', 'Mensaje', 'La usa', '']} rowCount={templates.length} actions={<TemplateButton variables={variables}>Nueva plantilla</TemplateButton>}>
      {templates.map((t) => (
        <tr key={t.id}>
          <td className="font-medium">{t.name}</td>
          <td className="max-w-xl !whitespace-pre-wrap text-sm">{t.body}</td>
          <td className="!whitespace-normal text-sm text-muted-foreground">{t.automations.map((a) => a.name).join(', ') || '—'}</td>
          <td>
            <div className="flex gap-2">
              <TemplateButton template={{ id: t.id, name: t.name, body: t.body }} variables={variables}>
                Editar
              </TemplateButton>
              {t.automations.length === 0 && (
                <ActionButton action={deleteTemplate} fields={{ id: t.id }} size="sm" variant="ghost" confirm={`¿Eliminar la plantilla «${t.name}»?`}>
                  Eliminar
                </ActionButton>
              )}
            </div>
          </td>
        </tr>
      ))}
    </DataTable>
  )
}

export async function SettingsTab({ user }: { user: CurrentUser }) {
  const [s, outs, customers] = await Promise.all([
    getSettings(user.tenantId),
    prisma.waOptOut.findMany({ where: { tenantId: user.tenantId }, orderBy: { createdAt: 'desc' }, include: { customer: { select: { firstName: true, lastName: true } } } }),
    customersOf(user.tenantId, false),
  ])
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Configuración de intervalos</CardTitle>
          <CardDescription>Los intervalos reducen el riesgo pero no son una garantía contra bloqueos: escribe solo a quien espera tus mensajes.</CardDescription>
        </CardHeader>
        <CardContent>
          <SettingsForm s={s} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Clientes que no desean mensajes</CardTitle>
          <CardDescription>Nunca reciben envíos ni avisos automáticos. Se añaden aquí o solos, cuando escriben una palabra de baja.</CardDescription>
        </CardHeader>
        <CardContent>
          <OptOutForm customers={customers} />
        </CardContent>
      </Card>
      <DataTable title="Excluidos" headers={['Cliente', 'Teléfono', 'Origen', 'Motivo', 'Fecha', '']} rowCount={outs.length} emptyText="Nadie está excluido.">
        {outs.map((o) => (
          <tr key={o.id}>
            <td>{o.customer ? `${o.customer.firstName} ${o.customer.lastName}` : '—'}</td>
            <td>{/^\d/.test(o.address) ? `+${o.address}` : o.address.startsWith('lid:') ? 'Número oculto' : 'Sin teléfono'}</td>
            <td>{o.source === 'KEYWORD' ? 'Lo pidió por WhatsApp' : 'Manual'}</td>
            <td className="!whitespace-normal">{o.reason ?? '—'}</td>
            <td className="whitespace-nowrap">{formatDateTime(o.createdAt, user.tenant.timezone)}</td>
            <td>
              <ActionButton action={removeOptOut} fields={{ id: o.id }} size="sm" variant="outline" confirm="¿Confirmas que quiere volver a recibir mensajes?">
                Quitar
              </ActionButton>
            </td>
          </tr>
        ))}
      </DataTable>
    </div>
  )
}

export async function QueueTab({ user, page }: { user: CurrentUser; page: number }) {
  const where: Prisma.WaMessageWhereInput = { tenantId: user.tenantId, status: { in: ['QUEUED', 'SENDING'] } }
  const [rows, total] = await Promise.all([
    prisma.waMessage.findMany({ where, orderBy: [{ scheduledAt: 'asc' }, { createdAt: 'asc' }], take: PAGE_SIZE, skip: (page - 1) * PAGE_SIZE, include: { conversation: true } }),
    prisma.waMessage.count({ where }),
  ])
  return (
    <div className="space-y-4">
      <AutoRefresh ms={5000} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <QueueState />
        {total > 0 && (
          <ActionButton action={clearQueue} variant="outline" size="sm" confirm={`¿Cancelar los ${total} mensajes en cola?`}>
            Vaciar cola
          </ActionButton>
        )}
      </div>
      <DataTable headers={['Programado', 'Para', 'Mensaje', 'Tipo', 'Estado', '']} rowCount={rows.length} emptyText="La cola está vacía.">
        {rows.map((m) => (
          <tr key={m.id}>
            <td className="whitespace-nowrap">{formatDateTime(m.scheduledAt, user.tenant.timezone)}</td>
            <td>{who(m)}</td>
            <td className="max-w-md truncate" title={m.body}>
              {m.body}
            </td>
            <td>{MESSAGE_KIND[m.kind]}</td>
            <td>
              <Badge status={m.status} />
              {m.channel === 'TELEGRAM' && <div className="mt-1 text-[11px] font-medium text-sky-700">{m.fallback ? 'Por Telegram (alternativo)' : 'Por Telegram'}</div>}
              {m.attempts > 0 && <div className="text-xs text-muted-foreground">Intento {m.attempts}</div>}
              {m.error && <div className="max-w-xs !whitespace-normal text-xs text-red-700">{m.error}</div>}
            </td>
            <td>
              {m.status === 'QUEUED' && (
                <ActionButton action={cancelMessage} fields={{ id: m.id }} variant="outline" size="sm">
                  Cancelar
                </ActionButton>
              )}
            </td>
          </tr>
        ))}
      </DataTable>
      <Pagination page={page} total={total} basePath="/dashboard/whatsapp" params={{ tab: 'cola' }} />
    </div>
  )
}

export async function HistoryTab({ user, page, q, status }: { user: CurrentUser; page: number; q?: string; status?: string }) {
  const st = status && status in MESSAGE_STATUS ? (status as WaMessageStatus) : undefined
  const digits = q?.replace(/\D/g, '')
  const where: Prisma.WaMessageWhereInput = {
    tenantId: user.tenantId,
    status: st ?? { notIn: ['QUEUED', 'SENDING'] },
    ...(q
      ? { OR: [{ body: { contains: q, mode: 'insensitive' } }, { conversation: { name: { contains: q, mode: 'insensitive' } } }, ...(digits ? [{ conversation: { address: { contains: digits } } }] : [])] }
      : {}),
  }
  const [rows, total] = await Promise.all([
    prisma.waMessage.findMany({ where, orderBy: { createdAt: 'desc' }, take: PAGE_SIZE, skip: (page - 1) * PAGE_SIZE, include: { conversation: true, createdBy: { select: { name: true } } } }),
    prisma.waMessage.count({ where }),
  ])
  const tz = user.tenant.timezone
  return (
    <div className="space-y-4">
      <form className="flex flex-col gap-2 sm:flex-row" role="search">
        <input type="hidden" name="tab" value="historial" />
        <input name="q" defaultValue={q} aria-label="Buscar" placeholder="Cliente, teléfono o texto" className="h-10 rounded-md border border-input bg-background px-3 text-sm sm:flex-1" />
        <select name="status" defaultValue={st ?? ''} aria-label="Estado" className="h-10 rounded-md border border-input bg-background px-3 text-sm">
          <option value="">Todos los estados</option>
          {Object.entries(MESSAGE_STATUS)
            .filter(([k]) => k !== 'QUEUED' && k !== 'SENDING')
            .map(([k, [l]]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
        </select>
        <button type="submit" className="h-10 rounded-md bg-secondary px-4 text-sm font-medium text-secondary-foreground hover:bg-secondary/80">
          Filtrar
        </button>
      </form>
      <DataTable headers={['Fecha', 'Contacto', 'Mensaje', 'Tipo', 'Estado', '']} rowCount={rows.length} emptyText="No hay mensajes con ese filtro.">
        {rows.map((m) => (
          <tr key={m.id}>
            <td className="whitespace-nowrap">{formatDateTime(m.sentAt ?? m.createdAt, tz)}</td>
            <td>
              <Link href={`/dashboard/whatsapp?tab=conversaciones&c=${m.conversationId}`} className="font-medium text-blue-700 hover:underline">
                {who(m)}
              </Link>
            </td>
            <td className="max-w-md truncate" title={m.body}>
              {m.body}
            </td>
            <td>
              {MESSAGE_KIND[m.kind]}
              {m.createdBy && <div className="text-xs text-muted-foreground">{m.createdBy.name}</div>}
            </td>
            <td>
              <Badge status={m.status} />
              {m.channel === 'TELEGRAM' && <div className="mt-1 text-[11px] font-medium text-sky-700">{m.fallback ? 'Por Telegram (alternativo)' : 'Por Telegram'}</div>}
              {m.readAt ? <div className="text-xs text-muted-foreground">{formatDateTime(m.readAt, tz)}</div> : m.deliveredAt ? <div className="text-xs text-muted-foreground">{formatDateTime(m.deliveredAt, tz)}</div> : null}
              {m.error && <div className="max-w-xs !whitespace-normal text-xs text-red-700">{m.error}</div>}
            </td>
            <td>
              {(m.status === 'FAILED' || m.status === 'EXPIRED') && m.kind !== 'PHONE' && (
                <ActionButton action={retryMessage} fields={{ id: m.id }} variant="outline" size="sm" confirm="¿Volver a poner este mensaje en cola?">
                  Reintentar
                </ActionButton>
              )}
            </td>
          </tr>
        ))}
      </DataTable>
      <Pagination page={page} total={total} basePath="/dashboard/whatsapp" params={{ tab: 'historial', q, status: st }} />
    </div>
  )
}

export async function StatsTab({ user }: { user: CurrentUser }) {
  const tz = user.tenant.timezone
  const since = new Date(todayIn(tz).getTime() - 29 * 86_400_000)
  const [rows, errors, events] = await Promise.all([
    prisma.waMessage.findMany({ where: { tenantId: user.tenantId, createdAt: { gte: since } }, select: { createdAt: true, sentAt: true, kind: true, status: true, conversationId: true } }),
    prisma.waMessage.groupBy({ by: ['error'], where: { tenantId: user.tenantId, createdAt: { gte: since }, status: { in: ['FAILED', 'EXPIRED', 'CANCELLED'] }, error: { not: null } }, _count: true, orderBy: { _count: { error: 'desc' } }, take: 15 }),
    prisma.waEvent.findMany({ where: { tenantId: user.tenantId }, orderBy: { createdAt: 'desc' }, take: 60 }),
  ])
  const out = rows.filter((r) => r.kind !== 'INBOUND')
  const sent = out.filter((r) => ['SENT', 'DELIVERED', 'READ'].includes(r.status))
  const ours = sent.filter((r) => r.kind !== 'PHONE')
  const delivered = ours.filter((r) => r.status !== 'SENT').length
  const read = ours.filter((r) => r.status === 'READ').length
  const failed = out.filter((r) => r.status === 'FAILED').length
  const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)} %` : '—')
  const byDay = new Map<string, { day: Date; sent: number; received: number; failed: number }>()
  for (const r of rows) {
    const at = r.sentAt ?? r.createdAt
    const key = todayIn(tz, at).toISOString()
    const d = byDay.get(key) ?? { day: at, sent: 0, received: 0, failed: 0 }
    if (r.kind === 'INBOUND') d.received++
    else if (r.status === 'FAILED') d.failed++
    else if (['SENT', 'DELIVERED', 'READ'].includes(r.status)) d.sent++
    byDay.set(key, d)
  }
  const days = [...byDay.entries()].sort((a, b) => b[0].localeCompare(a[0])).slice(0, 14)
  return (
    <div className="space-y-6">
      <StatGrid>
        <StatCard title="Enviados (30 días)" value={sent.length} hint={`${new Set(sent.map((s) => s.conversationId)).size} contactos`} />
        <StatCard title="Entregados" value={pct(delivered, ours.length)} hint={`${delivered} de ${ours.length}`} />
        <StatCard title="Leídos" value={pct(read, ours.length)} hint="Solo quien tiene activada la confirmación de lectura" />
        <StatCard title="Fallidos" value={failed} hint={`${rows.length - out.length} recibidos en el periodo`} />
      </StatGrid>
      <div className="grid gap-6 xl:grid-cols-2">
        <DataTable title="Por día" headers={['Día', 'Enviados', 'Recibidos', 'Fallidos']} rowCount={days.length} emptyText="Todavía no hay mensajes.">
          {days.map(([k, d]) => (
            <tr key={k}>
              <td>{formatDay(d.day, tz)}</td>
              <td>{d.sent}</td>
              <td>{d.received}</td>
              <td className={d.failed ? 'text-red-700' : ''}>{d.failed}</td>
            </tr>
          ))}
        </DataTable>
        <DataTable title="Motivos de los que no salieron" headers={['Motivo', 'Cantidad']} rowCount={errors.length} emptyText="Sin errores.">
          {errors.map((e) => (
            <tr key={e.error}>
              <td className="!whitespace-normal">{e.error}</td>
              <td>{e._count}</td>
            </tr>
          ))}
        </DataTable>
      </div>
      <Events events={events} tz={tz} title="Registro" />
    </div>
  )
}

