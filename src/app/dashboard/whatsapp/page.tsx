import { PageHeader } from '@/components/app/page-header'
import { param, parsePage } from '@/components/app/list-controls'
import { requireUser } from '@/lib/session'
import { ensureDefaults } from '@/lib/wa/automations'
import { TABS, type Tab } from './labels'
import { HeaderControls, LiveAlerts, LiveProvider } from './live'
import { TabNav } from './tab-nav'
import { ChannelsTab, MonitorTab, TelegramTab } from './tg-tabs'
import { AutomationsTab, ConnectionTab, ConversationsTab, HistoryTab, QueueTab, SendTab, SettingsTab, StatsTab, StatusTab, TemplatesTab } from './tabs'

export const metadata = { title: 'Mensajería' }
export const dynamic = 'force-dynamic'

export default async function WhatsAppPage({ searchParams }: { searchParams: Record<string, string | string[] | undefined> }) {
  const user = await requireUser('whatsapp')
  await ensureDefaults(user.tenantId)
  const tab = TABS.find(([k]) => k === param(searchParams.tab))?.[0] ?? ('conexion' as Tab)
  const page = parsePage(searchParams.page)

  return (
    <LiveProvider>
      <div className="space-y-5">
        <PageHeader title="WhatsApp y Telegram" description="Conexión por código QR, Telegram como canal alternativo, conversaciones y avisos automáticos a tus clientes">
          <HeaderControls />
        </PageHeader>
        <LiveAlerts />
        <TabNav active={tab} />
        {tab === 'conexion' && <ConnectionTab user={user} />}
        {tab === 'estado' && <StatusTab user={user} />}
        {tab === 'conversaciones' && <ConversationsTab user={user} id={param(searchParams.c)} />}
        {tab === 'enviar' && <SendTab user={user} />}
        {tab === 'automatizaciones' && <AutomationsTab user={user} />}
        {tab === 'plantillas' && <TemplatesTab user={user} />}
        {tab === 'intervalos' && <SettingsTab user={user} />}
        {tab === 'cola' && <QueueTab user={user} page={page} />}
        {tab === 'historial' && <HistoryTab user={user} page={page} q={param(searchParams.q)} status={param(searchParams.status)} />}
        {tab === 'estadisticas' && <StatsTab user={user} />}
        {tab === 'telegram' && <TelegramTab user={user} />}
        {tab === 'canales' && <ChannelsTab user={user} />}
        {tab === 'monitoreo' && <MonitorTab user={user} page={page} channel={param(searchParams.canal)} />}
      </div>
    </LiveProvider>
  )
}
