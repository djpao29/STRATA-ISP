import type { Prisma } from '@prisma/client'

export type Tx = Prisma.TransactionClient

/**
 * Tablas propias del servidor: no son datos de la empresa y deben sobrevivir a una restauración.
 * La sesión de WhatsApp (whatsapp_sessions y whatsapp_keys) no se exporta: el ZIP no lleva contraseña y quien lo
 * tuviera podría usar el número; además, la misma sesión abierta en dos servidores rompe la vinculación. En otro
 * servidor se vuelve a escanear el QR; conversaciones, plantillas, automatizaciones y ajustes sí se respaldan.
 */
export const EXCLUDED = ['_prisma_migrations', 'job_locks', 'backup_records', 'backup_states', 'whatsapp_sessions', 'whatsapp_keys', 'telegram_bots', 'telegram_accounts']

export type Table = {
  name: string
  columns: string[]
  /** Columnas sin valor por defecto que no admiten null (un respaldo debe traerlas). */
  required: string[]
  /** Columnas cifradas con la ENCRYPTION_KEY del servidor (terminan en "Enc"). */
  secrets: string[]
  hasFiles: boolean
  /** Filtro SQL de la empresa, con $1 = tenantId. */
  scope: string
}

export const q = (id: string) => `"${id.replace(/"/g, '""')}"`

/**
 * Catálogo de las tablas de la empresa, leído del esquema real: una tabla nueva se respalda sola.
 * Si alguna no se puede ligar a una empresa, se detiene (mejor que dejar datos fuera en silencio).
 * El orden respeta las llaves foráneas: primero las tablas de las que otras dependen.
 */
export async function loadCatalog(tx: Tx): Promise<Table[]> {
  const cols = await tx.$queryRawUnsafe<Array<{ t: string; c: string; udt: string; nullable: boolean; def: boolean }>>(
    `SELECT c.table_name::text t, c.column_name::text c, c.udt_name::text udt, c.is_nullable = 'YES' nullable, c.column_default IS NOT NULL def
     FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
     WHERE c.table_schema = current_schema() AND t.table_type = 'BASE TABLE' AND c.is_generated = 'NEVER' ORDER BY c.table_name, c.ordinal_position`
  )
  const fks = await tx.$queryRawUnsafe<Array<{ child: string; col: string; parent: string; pcol: string }>>(
    `SELECT ch.relname::text child, a.attname::text col, pa.relname::text parent, b.attname::text pcol
     FROM pg_constraint k
     JOIN pg_class ch ON ch.oid = k.conrelid JOIN pg_class pa ON pa.oid = k.confrelid
     JOIN pg_attribute a ON a.attrelid = ch.oid AND a.attnum = k.conkey[1]
     JOIN pg_attribute b ON b.attrelid = pa.oid AND b.attnum = k.confkey[1]
     WHERE k.contype = 'f' AND ch.relnamespace = current_schema()::regnamespace`
  )
  const names = [...new Set(cols.map((c) => c.t))].filter((n) => !EXCLUDED.includes(n))
  const of = (t: string) => cols.filter((c) => c.t === t)

  const scope = (t: string, seen: string[] = []): string | null => {
    if (t === 'tenants') return `"id" = $1`
    if (of(t).some((c) => c.c === 'tenantId')) return `"tenantId" = $1`
    if (seen.includes(t)) return null
    for (const fk of fks.filter((f) => f.child === t && of(t).some((c) => c.c === f.col && !c.nullable))) {
      const parent = scope(fk.parent, [...seen, t])
      if (parent) return `${q(fk.col)} IN (SELECT ${q(fk.pcol)} FROM ${q(fk.parent)} WHERE ${parent})`
    }
    return null
  }

  const tables = names.map((name) => {
    const s = scope(name)
    if (!s) throw new Error(`La tabla "${name}" no está ligada a ninguna empresa: no se puede respaldar.`)
    const c = of(name)
    return {
      name,
      columns: c.map((x) => x.c),
      required: c.filter((x) => !x.nullable && !x.def).map((x) => x.c),
      secrets: c.filter((x) => x.c.endsWith('Enc') && x.udt === 'text').map((x) => x.c),
      hasFiles: c.some((x) => x.udt === 'bytea'),
      scope: s,
    }
  })

  const sorted: Table[] = []
  const placed = new Set<string>()
  while (sorted.length < tables.length) {
    const ready = tables.filter((t) => !placed.has(t.name) && fks.every((f) => f.child !== t.name || f.parent === t.name || placed.has(f.parent)))
    if (ready.length === 0) throw new Error('Hay tablas con referencias circulares: no se puede ordenar la restauración.')
    for (const t of ready) {
      sorted.push(t)
      placed.add(t.name)
    }
  }
  return sorted
}

/** Módulo del sistema al que pertenece cada tabla (solo para mostrar el contenido). */
const MODULES: Record<string, string[]> = {
  Clientes: ['customers', 'services', 'installations', 'customer_devices', 'screen_notices', 'notice_dismissals'],
  Planes: ['plans'],
  Zonas: ['zones'],
  Finanzas: ['invoices', 'payments', 'payment_accounts', 'payment_promises', 'equipment_charges', 'proformas', 'proforma_items', 'expenses', 'expense_categories'],
  Red: ['network_actions', 'job_runs', 'service_syncs', 'mikrotik_sync_logs'],
  Monitoreo: ['router_metrics', 'router_interfaces', 'interface_samples', 'monitor_alerts', 'monitoring_settings'],
  Routers: ['routers', 'wireguard_servers'],
  OLT: ['olts', 'onus', 'onu_models', 'olt_speed_plans', 'nap_boxes', 'onu_discoveries', 'pon_events', 'olt_settings'],
  Soporte: ['tickets', 'ticket_comments'],
  WhatsApp: ['whatsapp_configs', 'notification_campaigns', 'notification_recipients', 'whatsapp_settings', 'whatsapp_templates', 'whatsapp_automations', 'whatsapp_conversations', 'whatsapp_messages', 'whatsapp_opt_outs', 'whatsapp_events'],
  Configuración: ['tenants', 'users', 'audit_logs'],
}

export function moduleOf(table: string) {
  return Object.entries(MODULES).find(([, t]) => t.includes(table))?.[0] ?? 'Otros'
}

export function modulesSummary(tables: Array<{ name: string; rows: number }>) {
  const names = [...Object.keys(MODULES), 'Otros']
  return names
    .map((module) => ({ module, rows: tables.filter((t) => moduleOf(t.name) === module).reduce((s, t) => s + t.rows, 0) }))
    .filter((m) => m.module !== 'Otros' || m.rows > 0)
}
