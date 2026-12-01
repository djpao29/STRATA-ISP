import { createHash, randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { audit } from '@/lib/audit'
import { decrypt } from '@/lib/crypto'
import { pauseInfo } from '@/lib/backup/pause'
import { getMonitoringSettings } from '@/lib/monitoring/settings'
import { formatCustomerCode } from '@/lib/zones/billing'
import { RouterOSError } from './client'
import { connectionFor } from './connection'
import { compare, configProblem, isPpp, readClient, readRouter, syncClient, type Check, type SyncService } from './sync'

/** Estado que se muestra de cada cliente. NONE = sin servicio o cancelado: no hay nada que sincronizar. */
export type SyncState = 'SYNCED' | 'PENDING' | 'ERROR'

export const include = {
  customer: { select: { id: true, firstName: true, lastName: true, code: true, status: true, phone: true } },
  plan: true,
  router: true,
  sync: true,
} satisfies Prisma.ServiceInclude

export type FullService = Prisma.ServiceGetPayload<{ include: typeof include }>

/** Nombre apto para RouterOS. */
export function rosName(c: { firstName: string; lastName: string; code: number | null }) {
  return `${c.firstName} ${c.lastName}`.replace(/[^\p{L}\p{N} ._-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 50) || `cliente-${c.code}`
}

/** Plan con los parámetros propios del servicio, si los tiene. */
export function effectivePlan<P extends FullService['plan']>(s: Pick<FullService, 'customUpload' | 'customDownload' | 'customBurst' | 'customPriorityUp' | 'customPriorityDown' | 'customProfile'> & { plan: P }): P {
  const p = s.plan
  if (p.kind === 'PPPOE') return { ...p, pppProfile: s.customProfile ?? p.pppProfile }
  return { ...p, upload: s.customUpload ?? p.upload, download: s.customDownload ?? p.download, burst: s.customBurst ?? p.burst, priorityUp: s.customPriorityUp ?? p.priorityUp, priorityDown: s.customPriorityDown ?? p.priorityDown }
}

export function toSync(s: FullService): SyncService {
  let password: string | null = null
  try {
    password = s.pppoePasswordEnc ? decrypt(s.pppoePasswordEnc) : null
  } catch {
    /* cifrada con otra clave: se trata como si faltara */
  }
  return {
    name: rosName(s.customer),
    code: formatCustomerCode(s.customer.code),
    mode: s.mode,
    ipAddress: s.ipAddress,
    pppoeUser: s.pppoeUser,
    password,
    customerStatus: s.customer.status,
    suspendList: s.router?.suspendList ?? 'morosos',
    customProfile: !!s.customProfile && s.plan.kind === 'PPPOE',
    plan: effectivePlan(s),
  }
}

/** Huella de los datos que se comparan: si cambian en ISP Manager, la última comprobación deja de valer. */
export function fingerprint(s: FullService) {
  const p = effectivePlan(s)
  const data = [s.routerId, s.mode, s.ipAddress, s.pppoeUser, s.pppoePasswordEnc, s.customer.status === 'SUSPENDED', s.router?.suspendList, p.name, p.kind, p.upload, p.download, p.burst, p.priorityUp, p.priorityDown, p.pppProfile]
  return createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 32)
}

/** Motivo por el que no se puede ni intentar. */
export function blocker(s: FullService): string | null {
  if (!s.router) return 'Sin router asignado'
  if (s.router.type !== 'MIKROTIK') return `«${s.router.name}» no es MikroTik`
  return configProblem(toSync(s))
}

/** Estado vigente de un servicio: solo es «Sincronizado» lo que el router confirmó con los datos actuales. */
export function currentState(s: FullService): { state: SyncState; detail: string } {
  const b = blocker(s)
  if (b) return { state: 'PENDING', detail: b }
  if (!s.sync) return { state: 'PENDING', detail: 'Todavía no se ha comprobado en el router' }
  if (s.sync.fingerprint !== fingerprint(s)) return { state: 'PENDING', detail: 'Los datos cambiaron desde la última comprobación' }
  return { state: s.sync.state, detail: s.sync.detail }
}

export const describe = (c: Check) => c.error ?? ([...c.diffs, ...(c.stateDiff ? [c.stateDiff] : [])].join(' · ') || 'Coincide con el router')

export const errorText = (e: unknown, secret?: string | null) => {
  if (!(e instanceof RouterOSError)) console.error('[sincronización]', e instanceof Error ? e.message : e)
  const text = e instanceof RouterOSError ? e.message : 'Error inesperado. El detalle quedó en el registro del servidor.'
  // Por si el router repitiera en su respuesta lo que se le envió.
  return (secret && secret.length > 2 ? text.split(secret).join('••••') : text).slice(0, 400)
}

export function tenantServices(tenantId: string, where: Prisma.ServiceWhereInput = {}) {
  return prisma.service.findMany({ where: { tenantId, isActive: true, customer: { status: { not: 'CANCELLED' } }, ...where }, include, orderBy: [{ customer: { code: 'asc' } }] })
}

export type User = { id: string; name: string; tenantId: string }

export async function save(s: FullService, r: { state: SyncState; detail: string; notes: string[] }, opts: { synced?: boolean } = {}) {
  const now = new Date()
  const data = { tenantId: s.tenantId, state: r.state, detail: r.detail.slice(0, 1000), notes: r.notes.join('\n').slice(0, 1000) || null, fingerprint: fingerprint(s), checkedAt: now, ...(opts.synced ? { syncedAt: now } : {}) }
  await prisma.serviceSync.upsert({ where: { serviceId: s.id }, update: data, create: { serviceId: s.id, ...data } })
}

/** Compara a todos los clientes de un router con lo que hay en él. Solo lectura. */
export async function checkRouter(user: User, routerId: string) {
  const router = await prisma.router.findFirst({ where: { id: routerId, tenantId: user.tenantId, type: 'MIKROTIK' } })
  if (!router) throw new Error('El router no existe.')
  const settings = await getMonitoringSettings(user.tenantId)
  let snap: Awaited<ReturnType<typeof readRouter>>
  try {
    // Con cientos de clientes la lectura tarda más que una consulta de monitoreo.
    snap = await readRouter(connectionFor(router, Math.max(30, settings.requestTimeoutSec)), router.suspendList)
  } catch (e) {
    const error = errorText(e)
    await log(user, { router: router.name, action: 'CHECK', ok: false, detail: error })
    throw new Error(`${router.name}: ${error}`)
  }
  const services = await tenantServices(user.tenantId, { routerId })
  const now = new Date()
  const counts = { SYNCED: 0, PENDING: 0, ERROR: 0 }
  const rows = services
    .filter((s) => !blocker(s))
    .map((s) => {
      const c = compare(toSync(s), snap)
      counts[c.state]++
      return { serviceId: s.id, tenantId: user.tenantId, state: c.state, detail: describe(c).slice(0, 1000), notes: c.notes.join('\n').slice(0, 1000) || null, fingerprint: fingerprint(s), checkedAt: now, syncedAt: s.sync?.syncedAt ?? null }
    })
  await prisma.$transaction([
    prisma.serviceSync.deleteMany({ where: { serviceId: { in: services.map((s) => s.id) } } }),
    prisma.serviceSync.createMany({ data: rows, skipDuplicates: true }),
  ])
  const skipped = services.length - rows.length
  await log(user, { router: router.name, action: 'CHECK', ok: true, detail: `${counts.SYNCED} sincronizados, ${counts.PENDING} pendientes, ${counts.ERROR} con error${skipped ? `, ${skipped} con datos incompletos` : ''}` })
  return { router: router.name, ...counts, skipped, enforced: snap.enforced, usesList: services.some((s) => !isPpp(toSync(s))) }
}

/** Una sola sincronización a la vez por router y cliente, aunque haya varias pestañas o instancias. */
export async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const name = `mksync:${key}`
  const owner = randomUUID()
  const rows = await prisma.$queryRaw<Array<{ owner: string }>>`
    INSERT INTO job_locks (name, owner, "lockedUntil") VALUES (${name}, ${owner}, now() + interval '3 minutes')
    ON CONFLICT (name) DO UPDATE SET owner = EXCLUDED.owner, "lockedUntil" = EXCLUDED."lockedUntil" WHERE job_locks."lockedUntil" < now()
    RETURNING owner`
  if (!rows.length) throw new Error('Ya hay una sincronización de este cliente en curso.')
  try {
    return await fn()
  } finally {
    await prisma.$executeRaw`DELETE FROM job_locks WHERE name = ${name} AND owner = ${owner}`
  }
}

export type ServiceResult = { id: string; name: string; state: SyncState; message: string }

/** Sincroniza un servicio. Nunca lanza por fallos del router: el resultado lo dice. */
export async function syncService(user: User, serviceId: string, opts: { applyState: boolean; write?: boolean }): Promise<ServiceResult> {
  const write = opts.write ?? true
  const load = async () => (await tenantServices(user.tenantId, { id: serviceId }))[0]
  const s = await load()
  if (!s) throw new Error('El servicio no existe, está inactivo o el cliente está cancelado.')
  const name = `${s.customer.firstName} ${s.customer.lastName}`.trim()
  const b = blocker(s)
  if (b || !s.router) return { id: s.id, name, state: 'PENDING', message: b ?? 'Sin router asignado' }
  if (write) {
    if (await pauseInfo(user.tenantId)) throw new Error('Las tareas están en pausa por una restauración: reanúdalas en Configuración › Backup antes de escribir en el router.')
    const twin = await duplicateOf(s)
    if (twin) return { id: s.id, name, state: 'ERROR', message: twin }
  }
  const settings = await getMonitoringSettings(user.tenantId)
  return withLock(s.id, async () => {
    const conn = connectionFor(s.router!, settings.requestTimeoutSec)
    const data = toSync(s)
    try {
      const r = write ? await syncClient(conn, data, opts) : { ...compare(data, await readClient(conn, data)), done: [] as string[] }
      const confirmed = r.state === 'SYNCED'
      await save(s, { state: r.state, detail: describe(r), notes: r.notes }, { synced: write && confirmed })
      if (write && confirmed) {
        const off = data.customerStatus === 'SUSPENDED'
        await prisma.service.update({ where: { id: s.id }, data: { syncRouter: true, networkState: off ? 'SUSPENDED' : 'ACTIVE', ...(s.networkState === (off ? 'SUSPENDED' : 'ACTIVE') ? {} : { networkStateAt: new Date() }) } })
      }
      const message = [...r.done, confirmed ? (r.done.length ? 'Confirmado en el router' : 'Ya coincidía con el router') : describe(r)].join(' · ')
      if (write || r.state === 'ERROR') {
        await log(user, { router: s.router!.name, action: write ? 'SYNC' : 'CHECK', ok: confirmed, detail: message, serviceId: s.id, customer: name })
      }
      if (r.done.length) await audit({ tenantId: user.tenantId, userId: user.id, action: 'mikrotik.sync', entity: 'Service', entityId: s.id, details: { router: s.router!.name, done: r.done, state: r.state } })
      return { id: s.id, name, state: r.state, message: [message, ...r.notes].join(' · ') }
    } catch (e) {
      const error = errorText(e, data.password)
      await save(s, { state: 'ERROR', detail: error, notes: [] })
      await log(user, { router: s.router!.name, action: write ? 'SYNC' : 'CHECK', ok: false, detail: error, serviceId: s.id, customer: name })
      return { id: s.id, name, state: 'ERROR' as const, message: error }
    }
  })
}

/** Dos clientes con el mismo usuario o IP en el mismo router se pisarían: se rechaza en lugar de modificar al otro. */
export async function duplicateOf(s: FullService) {
  const ppp = s.plan.kind === 'PPPOE'
  const twin = await prisma.service.findFirst({
    where: { tenantId: s.tenantId, routerId: s.routerId, id: { not: s.id }, isActive: true, customer: { status: { not: 'CANCELLED' } }, ...(ppp ? { pppoeUser: s.pppoeUser, plan: { kind: 'PPPOE' } } : { ipAddress: s.ipAddress, plan: { kind: 'SIMPLE_QUEUE' } }) },
    include: { customer: { select: { firstName: true, lastName: true } } },
  })
  return twin ? `${ppp ? `El usuario PPPoE «${s.pppoeUser}»` : `La IP ${s.ipAddress}`} también es de ${twin.customer.firstName} ${twin.customer.lastName}: corrígelo antes de sincronizar` : null
}

/** ¿El cliente existe ya en su router actual? Lectura en vivo. */
export async function existsOnRouter(s: FullService) {
  if (!s.router || s.router.type !== 'MIKROTIK' || configProblem(toSync(s))) return false
  const settings = await getMonitoringSettings(s.tenantId)
  const data = toSync(s)
  try {
    return compare(data, await readClient(connectionFor(s.router, settings.requestTimeoutSec), data)).exists
  } catch (e) {
    throw new Error(`No se pudo comprobar en ${s.router.name} si el cliente ya existe: ${errorText(e, data.password)}`)
  }
}

export async function log(user: User, d: { router: string; action: 'CHECK' | 'SYNC'; ok: boolean; detail: string; serviceId?: string; customer?: string }) {
  await prisma.mikrotikSyncLog.create({ data: { tenantId: user.tenantId, userName: user.name, ...d, detail: d.detail.slice(0, 1000) } })
}
