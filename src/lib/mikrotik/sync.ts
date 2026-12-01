import type { CustomerStatus, Plan } from '@prisma/client'
import { rosGet, rosWrite, RouterOSError, type RouterConnection } from './client'
import { reconnectIp, reconnectPppoe, suspendIp, suspendPppoe, suspendListIsEnforced } from './actions'
import { ensurePppProfile, parseBurst, parseRate, parseRateLimit, queueHostIp, rateLimitFor } from './plans'
import { toBool, type RosRecord } from './parse'

/**
 * Sincronización de un servicio con su MikroTik: qué debe haber en el router, qué hay y cómo igualarlo.
 * Solo toca la entrada del propio cliente (su usuario PPPoE o su cola) y siempre termina leyendo el router:
 * nada se da por sincronizado si RouterOS no lo confirma.
 */

export type SyncService = {
  name: string
  code: string
  mode: 'PPPoE' | 'DHCP' | 'STATIC_IP'
  ipAddress: string | null
  pppoeUser: string | null
  password: string | null
  customerStatus: CustomerStatus
  suspendList: string
  /** El perfil es propio del servicio: debe existir ya en el router (no se crea). */
  customProfile?: boolean
  plan: Pick<Plan, 'name' | 'kind' | 'upload' | 'download' | 'burst' | 'priorityUp' | 'priorityDown' | 'pppProfile'>
}

/** Lo leído del router. Sin contraseñas fuera de aquí: el resultado solo dice si coincide. */
export type Snapshot = { secrets: RosRecord[]; profiles: RosRecord[]; queues: RosRecord[]; list: RosRecord[] }

export type Check = {
  state: 'SYNCED' | 'PENDING' | 'ERROR'
  exists: boolean
  /** Diferencias con ISP Manager (lo que haría la sincronización). */
  diffs: string[]
  /** Diferencia solo de estado: habilitado/suspendido. */
  stateDiff: string | null
  /** Avisos que no impiden que esté sincronizado. */
  notes: string[]
  error: string | null
}

const SECRET_FIELDS = ['.id', 'name', 'password', 'profile', 'service', 'remote-address', 'disabled']
const PROFILE_FIELDS = ['.id', 'name', 'rate-limit']
const QUEUE_FIELDS = ['.id', 'name', 'target', 'dynamic', 'disabled', 'max-limit', 'priority', 'burst-limit', 'burst-threshold', 'burst-time']
const LIST_FIELDS = ['.id', 'list', 'address', 'disabled', 'dynamic']

export const isPpp = (s: Pick<SyncService, 'plan'>) => s.plan.kind === 'PPPOE'
export const profileOf = (p: SyncService['plan']) => p.pppProfile || p.name
const suspended = (s: SyncService) => s.customerStatus === 'SUSPENDED' || s.customerStatus === 'CANCELLED'

/** Datos que faltan en ISP Manager: sin ellos no se puede configurar nada. */
export function configProblem(s: SyncService): string | null {
  if (isPpp(s)) {
    if (s.mode !== 'PPPoE') return 'El plan es PPPoE pero el servicio no: cámbiale el plan o el modo'
    if (!s.pppoeUser) return 'Falta el usuario PPPoE'
    return null
  }
  if (s.mode === 'PPPoE') return 'El plan es Simple Queue pero el servicio es PPPoE: cámbiale el plan o el modo'
  if (!s.ipAddress) return 'Falta la IP del cliente'
  if (s.plan.upload < 1 || s.plan.download < 1) return `El plan «${s.plan.name}» no tiene velocidad`
  return null
}

const bps = (v: string | undefined) => (v ?? '0/0').split('/').map((x) => parseRate(x) ?? 0).join('/')
const secs = (v: string | undefined) =>
  (v ?? '0s/0s')
    .split('/')
    .map((x) => {
      // "1m30s", "90s", "00:01:30" o "90"
      const c = /^(\d+):(\d+):(\d+)$/.exec(x)
      if (c) return Number(c[1]) * 3600 + Number(c[2]) * 60 + Number(c[3])
      if (/^\d+$/.test(x)) return Number(x)
      return [...x.matchAll(/(\d+)([hms])/g)].reduce((t, m) => t + Number(m[1]) * ({ h: 3600, m: 60, s: 1 }[m[2]] ?? 0), 0)
    })
    .join('/')

/** Parámetros de la cola según el plan. */
export function queueParams(p: SyncService['plan']): Record<string, string> {
  const b = parseBurst(p.burst)
  return {
    'max-limit': rateLimitFor(p),
    priority: `${p.priorityUp}/${p.priorityDown}`,
    'burst-limit': b?.burstLimit ?? '0/0',
    'burst-threshold': b?.burstThreshold ?? '0/0',
    'burst-time': b?.burstTime ?? '0s/0s',
  }
}

const QUEUE_LABEL: Record<string, string> = { 'max-limit': 'velocidad', priority: 'prioridad', 'burst-limit': 'ráfaga', 'burst-threshold': 'umbral de ráfaga', 'burst-time': 'tiempo de ráfaga' }

export function queueDiffs(p: SyncService['plan'], row: RosRecord) {
  return Object.entries(queueParams(p)).filter(([k, v]) => {
    const got = row[k]
    if (k === 'priority') return (got ?? '8/8') !== v
    if (k === 'burst-time') return secs(got) !== secs(v)
    return bps(got) !== bps(v)
  })
}

const targets = (r: RosRecord) => (r.target ?? '').split(',').map((t) => t.trim()).filter(Boolean)

/** Compara un servicio con lo que hay en el router. Función pura. */
export function compare(s: SyncService, snap: Snapshot): Check {
  const r: Check = { state: 'PENDING', exists: false, diffs: [], stateDiff: null, notes: [], error: null }
  const fail = (error: string): Check => ({ ...r, state: 'ERROR', error })
  const problem = configProblem(s)
  if (problem) return fail(problem)

  if (isPpp(s)) {
    const user = s.pppoeUser!
    const row = snap.secrets.find((x) => x.name === user)
    const profile = profileOf(s.plan)
    const prof = snap.profiles.find((p) => p.name === profile)
    if (!row) {
      r.diffs.push(`No existe el usuario PPPoE «${user}»`)
      if (!s.password) r.notes.push('Falta la contraseña PPPoE para poder crearlo')
    } else {
      r.exists = true
      if (row.service && !['pppoe', 'any'].includes(row.service)) return fail(`El usuario «${user}» existe en el router para otro servicio (${row.service}): no se modifica`)
      if ((row.profile ?? 'default') !== profile) r.diffs.push(`Perfil «${row.profile ?? 'default'}» en lugar de «${profile}»`)
      if (s.password && row.password !== undefined && row.password !== s.password) r.diffs.push('La contraseña no coincide')
      if (s.password && row.password === undefined) r.notes.push('El router no muestra contraseñas (al usuario de la API le falta la política «sensitive»): no se pudo comparar')
      if (s.ipAddress && row['remote-address'] !== s.ipAddress) r.diffs.push(`IP remota ${row['remote-address'] || 'automática'} en lugar de ${s.ipAddress}`)
      if (toBool(row.disabled) !== suspended(s)) r.stateDiff = suspended(s) ? 'Está habilitado en el router y debería estar suspendido' : 'Está deshabilitado en el router y el cliente está activo'
    }
    if (!prof) r.diffs.push(`No existe el perfil «${profile}»`)
    else if (!s.customProfile && s.plan.upload > 0 && s.plan.download > 0) {
      const { upload, download } = parseRateLimit(prof['rate-limit'])
      if (upload !== s.plan.upload || download !== s.plan.download) {
        // El perfil es compartido: cambiarlo afectaría a otros clientes, así que solo se avisa.
        r.notes.push(`El perfil «${profile}» tiene ${prof['rate-limit'] || 'velocidad sin límite'} y el plan ${s.plan.upload}M/${s.plan.download}M: se ajusta en Planes › Sincronizar, porque lo comparten otros clientes`)
      }
    }
  } else {
    const ip = s.ipAddress!
    const rows = snap.queues.filter((q) => !toBool(q.dynamic) && targets(q).some((t) => t.replace(/\/32$/, '') === ip))
    if (rows.length > 1) return fail(`Hay ${rows.length} colas para la IP ${ip} en el router: deja solo una antes de sincronizar`)
    const row = rows[0]
    if (!row) r.diffs.push(`No existe la cola de ${ip}`)
    else {
      r.exists = true
      if (queueHostIp(row.target) !== ip) return fail(`La cola «${row.name}» es de varias IP: no se modifica para no afectar a otros clientes`)
      for (const [k, v] of queueDiffs(s.plan, row)) r.diffs.push(`${QUEUE_LABEL[k]}: ${row[k] ?? 'sin definir'} en lugar de ${v}`)
      if (toBool(row.disabled)) r.diffs.push('La cola está desactivada: no limita la velocidad')
    }
    const listed = snap.list.some((l) => l.list === s.suspendList && l.address === ip && !toBool(l.disabled))
    if (listed !== suspended(s)) r.stateDiff = suspended(s) ? `La IP no está en la lista «${s.suspendList}» y el cliente está suspendido` : `La IP está en la lista «${s.suspendList}» y el cliente está activo`
  }
  if (r.diffs.length === 0 && !r.stateDiff) r.state = 'SYNCED'
  return r
}

/** Lectura completa del router (solo lectura), para comparar a todos sus clientes de una vez. */
export async function readRouter(conn: RouterConnection, suspendList: string): Promise<Snapshot & { enforced: boolean | null }> {
  const secrets = await rosGet<RosRecord[]>(conn, '/ppp/secret', SECRET_FIELDS)
  const profiles = await rosGet<RosRecord[]>(conn, '/ppp/profile', PROFILE_FIELDS)
  const queues = await rosGet<RosRecord[]>(conn, '/queue/simple', QUEUE_FIELDS)
  const list = await rosGet<RosRecord[]>(conn, '/ip/firewall/address-list', LIST_FIELDS, { list: suspendList })
  const enforced = await suspendListIsEnforced(conn, suspendList).catch(() => null)
  return { secrets, profiles, queues, list, enforced }
}

/** Lectura de lo que concierne a un solo cliente. */
export async function readClient(conn: RouterConnection, s: SyncService): Promise<Snapshot> {
  if (isPpp(s)) {
    return {
      secrets: s.pppoeUser ? await rosGet<RosRecord[]>(conn, '/ppp/secret', SECRET_FIELDS, { name: s.pppoeUser }) : [],
      profiles: await rosGet<RosRecord[]>(conn, '/ppp/profile', PROFILE_FIELDS, { name: profileOf(s.plan) }),
      queues: [],
      list: [],
    }
  }
  return {
    secrets: [],
    profiles: [],
    queues: await rosGet<RosRecord[]>(conn, '/queue/simple', QUEUE_FIELDS),
    list: s.ipAddress ? await rosGet<RosRecord[]>(conn, '/ip/firewall/address-list', LIST_FIELDS, { list: s.suspendList, address: s.ipAddress }) : [],
  }
}

export type SyncResult = Check & { done: string[] }

/**
 * Crea o actualiza al cliente en el router y lo vuelve a leer para confirmarlo.
 * `applyState`: suspender o reactivar si no coincide. A una entrada recién creada se le aplica siempre.
 */
export async function syncClient(conn: RouterConnection, s: SyncService, opts: { applyState: boolean }): Promise<SyncResult> {
  const before = compare(s, await readClient(conn, s))
  if (before.state === 'ERROR' || before.state === 'SYNCED') return { ...before, done: [] }
  const done: string[] = []
  let failure: unknown = null
  try {
    if (isPpp(s)) await writePpp(conn, s, done)
    else await writeQueue(conn, s, done)
    if (before.stateDiff ? opts.applyState || !before.exists : !before.exists) await applyState(conn, s, before.exists, done)
  } catch (e) {
    failure = e // se sigue leyendo: con un corte de red la orden pudo llegar a aplicarse
  }
  let after: Check
  try {
    after = compare(s, await readClient(conn, s))
  } catch (e) {
    throw failure ?? e
  }
  if (failure && after.state !== 'SYNCED') {
    return { ...after, state: 'ERROR', error: failure instanceof Error ? failure.message : 'Error desconocido', done }
  }
  return { ...after, done }
}

async function writePpp(conn: RouterConnection, s: SyncService, done: string[]) {
  const profile = profileOf(s.plan)
  const profiles = await rosGet<RosRecord[]>(conn, '/ppp/profile', ['name'], { name: profile })
  if (!profiles.some((p) => p.name === profile)) {
    if (s.customProfile) throw new RouterOSError(`El perfil «${profile}» no existe en el router: elige uno que exista.`, 'bad_request')
    if (s.plan.upload < 1 || s.plan.download < 1) throw new RouterOSError(`El perfil «${profile}» no existe en el router y el plan no tiene velocidad para crearlo.`, 'bad_request')
    await ensurePppProfile(conn, profile, s.plan)
    done.push(`Perfil «${profile}» creado`)
  }
  const row = (await rosGet<RosRecord[]>(conn, '/ppp/secret', SECRET_FIELDS, { name: s.pppoeUser! })).find((x) => x.name === s.pppoeUser)
  if (!row) {
    if (!s.password) throw new RouterOSError('Falta la contraseña PPPoE: escríbela en «Datos» para poder crear el usuario.', 'bad_request')
    await rosWrite(conn, 'PUT', '/ppp/secret', {
      name: s.pppoeUser!,
      password: s.password,
      profile,
      service: 'pppoe',
      comment: `${s.name} · ${s.code}`.slice(0, 120),
      ...(s.ipAddress ? { 'remote-address': s.ipAddress } : {}),
    })
    done.push(`Usuario PPPoE «${s.pppoeUser}» creado`)
    return
  }
  const changes: Record<string, string> = {}
  if ((row.profile ?? 'default') !== profile) changes.profile = profile
  if (s.password && row.password !== undefined && row.password !== s.password) changes.password = s.password
  if (s.ipAddress && row['remote-address'] !== s.ipAddress) changes['remote-address'] = s.ipAddress
  if (Object.keys(changes).length) {
    await rosWrite(conn, 'PATCH', `/ppp/secret/${row['.id']}`, changes)
    const label: Record<string, string> = { profile: `perfil «${profile}»`, password: 'contraseña', 'remote-address': `IP ${s.ipAddress}` }
    done.push(`Usuario PPPoE «${s.pppoeUser}» actualizado: ${Object.keys(changes).map((k) => label[k]).join(', ')}`)
  }
}

async function writeQueue(conn: RouterConnection, s: SyncService, done: string[]) {
  const ip = s.ipAddress!
  const queues = await rosGet<RosRecord[]>(conn, '/queue/simple', QUEUE_FIELDS)
  const row = queues.find((q) => !toBool(q.dynamic) && queueHostIp(q.target) === ip)
  if (!row) {
    // RouterOS no admite dos colas con el mismo nombre: con homónimos se añade el código del cliente.
    const name = queues.some((q) => q.name === s.name) ? `${s.name} ${s.code}` : s.name
    await rosWrite(conn, 'PUT', '/queue/simple', { name, target: `${ip}/32`, comment: `wispx ${s.code}`, ...queueParams(s.plan) })
    done.push(`Cola «${name}» creada para ${ip}`)
    return
  }
  const diffs = queueDiffs(s.plan, row)
  const off = toBool(row.disabled)
  if (diffs.length || off) {
    await rosWrite(conn, 'PATCH', `/queue/simple/${row['.id']}`, { ...Object.fromEntries(diffs), ...(off ? { disabled: 'no' } : {}) })
    done.push(`Cola «${row.name}» actualizada: ${[...diffs.map(([k]) => QUEUE_LABEL[k]), ...(off ? ['activada'] : [])].join(', ')}`)
  }
}

async function applyState(conn: RouterConnection, s: SyncService, existed: boolean, done: string[]) {
  const off = suspended(s)
  if (!off && !existed && isPpp(s)) return // recién creado: ya está habilitado
  const r = isPpp(s)
    ? off
      ? await suspendPppoe(conn, s.pppoeUser!)
      : await reconnectPppoe(conn, s.pppoeUser!)
    : off
      ? await suspendIp(conn, s.ipAddress!, s.suspendList, s.name)
      : await reconnectIp(conn, s.ipAddress!, s.suspendList)
  done.push(r.detail)
}
