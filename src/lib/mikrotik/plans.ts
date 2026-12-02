import { rosGet, rosGetOptional, rosWrite, RouterOSError, type RouterConnection } from './client'
import type { RosRecord } from './parse'

/**
 * Planes en RouterOS:
 * - PPPoE: el plan es un perfil en /ppp/profile cuyo rate-limit fija la velocidad; cada cliente
 *   (usuario en /ppp/secret) usa ese perfil.
 * - Simple Queue: cada cliente tiene una cola en /queue/simple con target = su IP.
 * En MikroTik los pares van en orden subida/bajada del cliente (rx/tx del router).
 */

const UNITS: Record<string, number> = { '': 1, k: 1e3, K: 1e3, m: 1e6, M: 1e6, g: 1e9, G: 1e9 }

/** "10M", "512k", "1G", "2000000" → bits por segundo. null si no se entiende. */
export function parseRate(value: string | undefined): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([kKmMgG]?)\s*$/.exec(value ?? '')
  if (!m) return null
  return Math.round(Number(m[1]) * UNITS[m[2]])
}

/** rate-limit de un perfil PPP ("10M/20M 15M/25M ...") → Mbps de subida y bajada (enteros). */
export function parseRateLimit(value: string | undefined): { upload: number; download: number } {
  const first = (value ?? '').trim().split(/\s+/)[0] ?? ''
  const [up, down] = first.split('/')
  const toMbps = (v: string | undefined) => {
    const bps = parseRate(v)
    return bps == null ? 0 : Math.max(0, Math.round(bps / 1e6))
  }
  const upload = toMbps(up)
  return { upload, download: down === undefined ? upload : toMbps(down) }
}

const PAIR = String.raw`\d+(?:\.\d+)?[kKmMgG]?\/\d+(?:\.\d+)?[kKmMgG]?`

/** Burst de cola simple: "límite umbral tiempo", cada par subida/bajada; tiempo en segundos (uno o par). */
export function parseBurst(value: string | null | undefined) {
  const v = (value ?? '').trim()
  if (!v) return null
  const m = new RegExp(`^(${PAIR})\\s+(${PAIR})\\s+(\\d{1,4})(?:s)?(?:\\/(\\d{1,4})s?)?$`).exec(v)
  if (!m) return null
  const t1 = m[3]
  const t2 = m[4] ?? m[3]
  return { burstLimit: m[1], burstThreshold: m[2], burstTime: `${t1}s/${t2}s` }
}

export const BURST_FORMAT_HINT = 'Formato MikroTik subida/bajada: límite umbral tiempo. Ej. 20M/5M 15M/4M 10'

export type PlanSpeed = { name: string; upload: number; download: number; burst?: string | null; priorityUp?: number; priorityDown?: number }

export function rateLimitFor(p: Pick<PlanSpeed, 'upload' | 'download'>) {
  return `${p.upload}M/${p.download}M`
}

export async function getPppProfiles(conn: RouterConnection) {
  const rows = await rosGetOptional<RosRecord[]>(conn, '/ppp/profile', ['.id', 'name', 'rate-limit', 'default'])
  if (rows === null) throw new RouterOSError('Este router no tiene el menú /ppp/profile (¿falta el paquete PPP?).', 'not_found')
  return rows.map((r) => ({ id: r['.id'] ?? '', name: r.name ?? '', rateLimit: r['rate-limit'] || null, isDefault: r.default === 'true' }))
}

/** bps → forma corta de MikroTik ("20M", "512k"). */
function shortRate(value: string): string {
  const bps = parseRate(value)
  if (bps == null) return value
  if (bps === 0) return '0'
  if (bps % 1e6 === 0) return `${bps / 1e6}M`
  if (bps % 1e3 === 0) return `${bps / 1e3}k`
  return String(bps)
}
const shortPair = (v: string | undefined) => (v ?? '').split('/').map(shortRate).join('/')

export type QueueRow = {
  name?: string
  target?: string
  parent?: string
  dynamic?: string
  disabled?: string
  comment?: string
  'max-limit'?: string
  'burst-limit'?: string
  'burst-threshold'?: string
  'burst-time'?: string
  priority?: string
}

export type QueueSpeed = { upload: number; download: number; burst: string | null; priorityUp: number; priorityDown: number; queues: number }

export type SpeedKey = Omit<QueueSpeed, 'queues'>

/** Clave estable de una velocidad (para comparar colas con planes). */
export const speedKey = (s: SpeedKey) => JSON.stringify([s.upload, s.download, s.burst ?? null, s.priorityUp, s.priorityDown])

/** Velocidad de una cola, o null si no es de un cliente (dinámica, padre, sin límite o < 1 Mbps). */
function queueSpeed(r: QueueRow, parents: Set<string>): SpeedKey | null {
  if (r.dynamic === 'true' || (r.name && parents.has(r.name))) return null
  const { upload, download } = parseRateLimit(r['max-limit'])
  if (upload < 1 || download < 1) return null
  const limit = shortPair(r['burst-limit'])
  const hasBurst = /[1-9]/.test(limit)
  const time = (r['burst-time'] ?? '0s/0s').replace(/s/g, '')
  const candidate = hasBurst ? `${limit} ${shortPair(r['burst-threshold'])} ${time}` : null
  const burst = candidate && parseBurst(candidate) ? candidate : null
  const [pu, pd] = (r.priority ?? '8/8').split('/').map((n) => Math.min(8, Math.max(1, Number(n) || 8)))
  return { upload, download, burst, priorityUp: pu, priorityDown: pd ?? pu }
}

const parentsOf = (rows: QueueRow[]) => new Set(rows.map((r) => r.parent).filter((p): p is string => Boolean(p) && p !== 'none'))

/** IP del cliente si la cola apunta a un solo equipo ("10.0.0.5" o "10.0.0.5/32"); null si es una red o varias. */
export function queueHostIp(target: string | undefined): string | null {
  const parts = (target ?? '').split(',').map((t) => t.trim()).filter(Boolean)
  if (parts.length !== 1) return null
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})(?:\/32)?$/.exec(parts[0])
  if (!m || m[1].split('.').some((o) => Number(o) > 255)) return null
  return m[1]
}

/** speed null: la cola no limita la velocidad (max-limit 0/0); el plan lo elige el usuario al importar. */
export type QueueClient = { queue: string; ip: string; comment: string | null; disabled: boolean; speed: SpeedKey | null; maxLimit: string }

/**
 * Muchos ISP guardan datos de cobro al final del nombre de la cola, por ejemplo
 * «Juan Pérez [+15+:/1000 ://15-YA PAGO-SEPTIEMBRE-…]»: día de corte, monto y último pago.
 * Separa el nombre del cliente de ese código.
 */
export function parseQueueTag(raw: string) {
  const m = /^(.*?)\s+(-?\[.*)$/.exec(raw.trim())
  const name = (m ? m[1] : raw).replace(/[\s_-]+$/, '').trim() || raw.trim()
  const tag = m ? m[2].trim() : null
  const day = tag ? /\[\+(\d{1,2})\+/.exec(tag)?.[1] ?? /\/(\d{1,2}):\//.exec(tag)?.[1] ?? null : null
  const amount = tag ? /:\/(\d{2,7})\s*:\/\//.exec(tag)?.[1] ?? null : null
  const paid = tag ? /YA PAGO-(?:\d{1,2}-)?([A-Za-zÁÉÍÓÚáéíóú]+)/i.exec(tag)?.[1] ?? null : null
  const dayNum = day ? Number(day) : null
  return {
    name,
    tag,
    day: dayNum && dayNum >= 1 && dayNum <= 31 ? dayNum : null,
    amount: amount ? Number(amount) : null,
    lastPaid: paid ? paid.toLowerCase() : null,
  }
}

/** Clientes de las colas simples: colas de un solo equipo (IP /32) con velocidad. */
export function queueClients(rows: QueueRow[]) {
  const parents = parentsOf(rows)
  const clients: QueueClient[] = []
  let ignored = 0
  for (const r of rows) {
    const ip = queueHostIp(r.target)
    // Dinámicas (PPPoE/hotspot), colas de grupo y colas de una red o varias IPs no son de un cliente.
    if (!ip || r.dynamic === 'true' || (r.name && parents.has(r.name))) {
      ignored++
      continue
    }
    // Sin límite (0/0) también es un cliente: se importa con el plan que elija el usuario.
    const speed = queueSpeed(r, parents)
    clients.push({ queue: r.name || ip, ip, comment: r.comment || null, disabled: r.disabled === 'true', speed, maxLimit: shortPair(r['max-limit'] || '0/0') })
  }
  return { clients, ignored }
}

export type SecretRow = { name?: string; password?: string; profile?: string; service?: string; 'remote-address'?: string; disabled?: string; comment?: string }

export type PppClient = { user: string; password: string | null; profile: string; ip: string | null; comment: string | null; disabled: boolean }

/** Clientes PPPoE de /ppp/secret: usuarios con servicio pppoe o any (los de VPN quedan fuera). */
export function pppClients(rows: SecretRow[]) {
  const clients: PppClient[] = []
  const seen = new Set<string>()
  let ignored = 0
  for (const r of rows) {
    const user = (r.name ?? '').trim()
    const service = r.service || 'any'
    if (!user || !['pppoe', 'any'].includes(service) || seen.has(user.toLowerCase())) {
      ignored++
      continue
    }
    seen.add(user.toLowerCase())
    clients.push({
      user,
      password: r.password || null,
      profile: r.profile || 'default',
      ip: queueHostIp(r['remote-address']),
      comment: r.comment?.trim() || null,
      disabled: r.disabled === 'true',
    })
  }
  return { clients, ignored }
}

/** Nombre del cliente PPPoE: el comentario si parece un nombre (así lo usan muchos ISP); si no, el usuario. */
export function pppClientName(c: Pick<PppClient, 'user' | 'comment'>) {
  const c2 = c.comment ?? ''
  return /\p{L}/u.test(c2) && c2.length <= 60 && !/[0-9]{5,}/.test(c2) ? c2 : c.user
}

/** Lee /ppp/secret (solo lectura). La clave viene solo si el usuario de la API tiene permiso "sensitive". */
export async function getPppSecrets(conn: RouterConnection) {
  const rows = await rosGetOptional<SecretRow[]>(conn, '/ppp/secret', ['name', 'password', 'profile', 'service', 'remote-address', 'disabled', 'comment'])
  if (rows === null) throw new RouterOSError('Este router no tiene el menú /ppp/secret (¿falta el paquete PPP?).', 'not_found')
  return rows
}

/** "Juan Pérez Gómez" → nombre "Juan", apellido "Pérez Gómez". Quita símbolos de RouterOS como <pppoe-…>. */
export function splitQueueName(name: string) {
  const clean = name.replace(/[<>]/g, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim()
  const [first, ...rest] = clean.split(' ')
  return { firstName: (first || 'Cliente').slice(0, 60), lastName: rest.join(' ').slice(0, 80) }
}

/**
 * Agrupa las colas simples de clientes por velocidad: cada combinación distinta de max-limit,
 * ráfaga y prioridad es un plan. Deja fuera las colas dinámicas (PPPoE/hotspot), las que son
 * padre de otras (colas de grupo), las que no tienen límite y las de menos de 1 Mbps.
 */
export function groupQueueSpeeds(rows: QueueRow[]) {
  const parents = parentsOf(rows)
  const groups = new Map<string, QueueSpeed>()
  let ignored = 0
  for (const r of rows) {
    const speed = queueSpeed(r, parents)
    if (!speed) {
      ignored++
      continue
    }
    const key = speedKey(speed)
    const g = groups.get(key)
    if (g) g.queues++
    else groups.set(key, { ...speed, queues: 1 })
  }
  return { speeds: [...groups.values()].sort((a, b) => a.download - b.download || a.upload - b.upload), ignored }
}

/** Nombre del plan a partir de su velocidad: "20 Mbps" o "20/5 Mbps" (bajada/subida). */
export function speedPlanName(s: Pick<QueueSpeed, 'upload' | 'download'>) {
  return s.download === s.upload ? `${s.download} Mbps` : `${s.download}/${s.upload} Mbps`
}

/** Lee /queue/simple (solo lectura). */
export async function getSimpleQueues(conn: RouterConnection) {
  const rows = await rosGetOptional<QueueRow[]>(conn, '/queue/simple', [
    'name',
    'target',
    'parent',
    'dynamic',
    'disabled',
    'comment',
    'max-limit',
    'burst-limit',
    'burst-threshold',
    'burst-time',
    'priority',
  ])
  if (rows === null) throw new RouterOSError('No se pudo leer /queue/simple en este router.', 'not_found')
  return rows
}

/** Lee /queue/simple (solo lectura) y devuelve las velocidades distintas que usan los clientes. */
export async function getSimpleQueueSpeeds(conn: RouterConnection) {
  const rows = await getSimpleQueues(conn)
  return { total: rows.length, ...groupQueueSpeeds(rows) }
}

/** Crea el perfil PPP si no existe o ajusta su rate-limit. Devuelve qué hizo. */
export async function ensurePppProfile(conn: RouterConnection, profile: string, plan: Pick<PlanSpeed, 'upload' | 'download'>) {
  const rateLimit = rateLimitFor(plan)
  const rows = await rosGet<RosRecord[]>(conn, '/ppp/profile', ['.id', 'name', 'rate-limit'], { name: profile })
  const current = rows.find((r) => r.name === profile)
  if (!current) {
    await rosWrite(conn, 'PUT', '/ppp/profile', { name: profile, 'rate-limit': rateLimit, comment: 'wispx' })
    return 'created' as const
  }
  if (current['rate-limit'] !== rateLimit && current['.id']) {
    await rosWrite(conn, 'PATCH', `/ppp/profile/${current['.id']}`, { 'rate-limit': rateLimit })
    return 'updated' as const
  }
  return 'unchanged' as const
}

/** Asigna el perfil al usuario PPPoE del cliente (la velocidad nueva aplica al reconectar). */
export async function setSecretProfile(conn: RouterConnection, user: string, profile: string) {
  const rows = await rosGet<RosRecord[]>(conn, '/ppp/secret', ['.id', 'name', 'profile'], { name: user })
  const secret = rows.find((r) => r.name === user)
  if (!secret?.['.id']) return 'missing' as const
  if (secret.profile === profile) return 'unchanged' as const
  await rosWrite(conn, 'PATCH', `/ppp/secret/${secret['.id']}`, { profile })
  return 'updated' as const
}

/** Crea o ajusta la cola simple del cliente (target = su IP). */
export async function ensureClientQueue(conn: RouterConnection, client: { name: string; ip: string }, plan: PlanSpeed) {
  const burst = parseBurst(plan.burst)
  const desired: Record<string, string> = {
    'max-limit': rateLimitFor(plan),
    priority: `${plan.priorityUp ?? 8}/${plan.priorityDown ?? 8}`,
    'burst-limit': burst?.burstLimit ?? '0/0',
    'burst-threshold': burst?.burstThreshold ?? '0/0',
    'burst-time': burst?.burstTime ?? '0s/0s',
  }
  const rows = await rosGet<RosRecord[]>(conn, '/queue/simple', ['.id', 'name', 'target', 'dynamic', ...Object.keys(desired)])
  const queue = rows.find(
    (r) => r.dynamic !== 'true' && (r.target ?? '').split(',').some((t) => t.trim().replace(/\/32$/, '') === client.ip)
  )
  if (!queue) {
    await rosWrite(conn, 'PUT', '/queue/simple', { name: client.name, target: `${client.ip}/32`, comment: 'wispx', ...desired })
    return 'created' as const
  }
  const norm = (k: string, v: string | undefined) => (k === 'burst-time' ? (v ?? '').replace(/s/g, '') : v ?? '')
  const changes = Object.fromEntries(Object.entries(desired).filter(([k, v]) => norm(k, queue[k]) !== norm(k, v)))
  if (Object.keys(changes).length && queue['.id']) {
    await rosWrite(conn, 'PATCH', `/queue/simple/${queue['.id']}`, changes)
    return 'updated' as const
  }
  return 'unchanged' as const
}

/** Crea el usuario PPPoE del cliente (o, si ya existe, le asigna el perfil). Nunca cambia la clave de uno existente. */
export async function ensurePppSecret(
  conn: RouterConnection,
  secret: { name: string; password: string | null; profile: string; remoteAddress?: string | null; comment: string }
) {
  const rows = await rosGet<RosRecord[]>(conn, '/ppp/secret', ['.id', 'name', 'profile'], { name: secret.name })
  const current = rows.find((r) => r.name === secret.name)
  if (current) {
    if (current.profile !== secret.profile && current['.id']) {
      await rosWrite(conn, 'PATCH', `/ppp/secret/${current['.id']}`, { profile: secret.profile })
      return 'updated' as const
    }
    return 'unchanged' as const
  }
  if (!secret.password) throw new RouterOSError(`El usuario PPPoE "${secret.name}" no existe en el router y no se indicó clave para crearlo.`, 'bad_request')
  await rosWrite(conn, 'PUT', '/ppp/secret', {
    name: secret.name,
    password: secret.password,
    profile: secret.profile,
    service: 'pppoe',
    comment: secret.comment.slice(0, 120),
    ...(secret.remoteAddress ? { 'remote-address': secret.remoteAddress } : {}),
  })
  return 'created' as const
}

/** Leases del servidor DHCP (solo lectura). */
export async function getDhcpLeases(conn: RouterConnection) {
  const rows = await rosGetOptional<RosRecord[]>(conn, '/ip/dhcp-server/lease', ['address', 'mac-address', 'host-name', 'status', 'dynamic', 'comment', 'server'])
  return (rows ?? [])
    .filter((r) => r.address)
    .map((r) => ({
      address: r.address ?? '',
      mac: r['mac-address'] || null,
      hostName: r['host-name'] || null,
      status: r.status || null,
      dynamic: r.dynamic === 'true',
      comment: r.comment || null,
      server: r.server || null,
    }))
}
