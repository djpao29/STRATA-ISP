import { prisma } from '@/lib/prisma'
import { audit } from '@/lib/audit'
import { decrypt, encrypt } from '@/lib/crypto'
import { pauseInfo } from '@/lib/backup/pause'
import { getMonitoringSettings } from '@/lib/monitoring/settings'
import { suspendIp, reconnectIp, suspendPppoe } from './actions'
import { rosGet, rosWrite, RouterOSError, type RouterConnection } from './client'
import { connectionFor } from './connection'
import { queueHostIp } from './plans'
import { toBool, type RosRecord } from './parse'
import { compare, configProblem, isPpp, readClient, syncClient, type SyncResult, type SyncService } from './sync'
import { describe, duplicateOf, errorText, include, log, save, toSync, withLock, type FullService, type User } from './sync-service'

/**
 * Edición de un servicio con su configuración en el MikroTik.
 *
 * El orden evita dejar al cliente sin servicio: primero se aplica y se confirma lo nuevo en el router, después se
 * guarda en ISP Manager y solo al final se retira lo viejo (se deshabilita, nunca se borra). Si el router no confirma,
 * se deshace lo que se pueda y no se guarda nada. Solo se toca la entrada de este servicio.
 */

export type ServiceEdit = {
  planId: string
  routerId?: string
  mode: 'PPPoE' | 'DHCP' | 'STATIC_IP'
  pppoeUser?: string
  pppoePassword?: string
  ipAddress?: string
  macAddress?: string
  customUpload?: number
  customDownload?: number
  customBurst?: string
  customPriorityUp?: number
  customPriorityDown?: number
  customProfile?: string
}

export type EditOptions = {
  /** Cerrar la sesión PPPoE para que la velocidad nueva se aplique ya. */
  reconnect: boolean
  /** El usuario o la cola ya existen en el router y son de este cliente. */
  adopt: boolean
  /** Guardar solo en ISP Manager (queda pendiente de sincronizar). */
  panelOnly: boolean
}

const onRouter = (s: FullService) => s.router?.type === 'MIKROTIK' && !configProblem(toSync(s))
const identity = (s: SyncService) => (isPpp(s) ? `ppp:${s.pppoeUser}` : `ip:${s.ipAddress}`)

export async function editService(user: User, id: string, d: ServiceEdit, opts: EditOptions): Promise<{ message: string; customerId: string }> {
  const old = await prisma.service.findFirst({ where: { id, tenantId: user.tenantId }, include })
  if (!old) throw new Error('El servicio no existe.')
  const plan = await prisma.plan.findFirst({ where: { id: d.planId, tenantId: user.tenantId } })
  if (!plan || (!plan.isActive && plan.id !== old.planId)) throw new Error('El plan elegido no existe o está inactivo.')
  const router = d.routerId ? await prisma.router.findFirst({ where: { id: d.routerId, tenantId: user.tenantId } }) : null
  if (d.routerId && !router) throw new Error('El router elegido no existe.')
  const ppp = plan.kind === 'PPPOE'
  // El formulario recorta espacios: un usuario que los tenga en los extremos no debe renombrarse por abrir la edición.
  if (d.pppoeUser && d.pppoeUser === old.pppoeUser?.trim()) d = { ...d, pppoeUser: old.pppoeUser }
  if (ppp !== (d.mode === 'PPPoE')) throw new Error(ppp ? 'El plan elegido es PPPoE: el modo de conexión debe ser PPPoE.' : 'El plan elegido es Simple Queue: el modo debe ser IP estática o DHCP.')
  if (ppp && !d.pppoeUser) throw new Error('Falta el usuario PPPoE.')
  if (!ppp && router && !d.ipAddress) throw new Error('Falta la dirección IP: la cola simple se crea para ella.')
  if (d.ipAddress && d.ipAddress !== old.ipAddress) {
    const twin = await prisma.service.findFirst({ where: { tenantId: user.tenantId, ipAddress: d.ipAddress, id: { not: id } }, include: { customer: true } })
    if (twin) throw new Error(`La IP ${d.ipAddress} ya está asignada a ${twin.customer.firstName} ${twin.customer.lastName}.`)
  }

  const data = {
    planId: plan.id,
    routerId: router?.id ?? null,
    mode: d.mode,
    pppoeUser: ppp ? d.pppoeUser! : null,
    pppoePasswordEnc: ppp ? (d.pppoePassword ? encrypt(d.pppoePassword) : old.pppoePasswordEnc) : null,
    ipAddress: d.ipAddress ?? null,
    macAddress: d.macAddress?.toUpperCase() ?? null,
    customUpload: ppp ? null : d.customUpload ?? null,
    customDownload: ppp ? null : d.customDownload ?? null,
    customBurst: ppp ? null : d.customBurst ?? null,
    customPriorityUp: ppp ? null : d.customPriorityUp ?? null,
    customPriorityDown: ppp ? null : d.customPriorityDown ?? null,
    customProfile: ppp ? d.customProfile ?? null : null,
  }
  const next: FullService = { ...old, ...data, plan, router, sync: null }
  const twin = onRouter(next) ? await duplicateOf(next) : null
  if (twin) throw new Error(`${twin}.`)

  // Servicio inactivo, cliente cancelado o sin MikroTik: no hay nada que aplicar en el router.
  const apply = !opts.panelOnly && old.isActive && old.customer.status !== 'CANCELLED' && onRouter(next)
  const retire = old.isActive && onRouter(old) && (old.routerId !== next.routerId || isPpp(toSync(old)) !== isPpp(toSync(next)) || !onRouter(next))
  if (!opts.panelOnly && (apply || retire) && (await pauseInfo(user.tenantId))) {
    throw new Error('Las tareas están en pausa por una restauración: reanúdalas en Configuración › Backup, o guarda solo en ISP Manager.')
  }
  const name = `${old.customer.firstName} ${old.customer.lastName}`.trim()
  const settings = await getMonitoringSettings(user.tenantId)

  return withLock(id, async () => {
    const done: string[] = []
    const warnings: string[] = []
    let result: SyncResult | null = null
    if (apply) {
      const conn = connectionFor(next.router!, settings.requestTimeoutSec)
      try {
        result = await applyNext(conn, old, next, opts, done)
      } catch (e) {
        const error = errorText(e, toSync(next).password)
        await log(user, { router: next.router!.name, action: 'SYNC', ok: false, detail: `Edición no aplicada: ${error}`, serviceId: id, customer: name })
        throw new Error(`No se guardó nada. ${next.router!.name}: ${error}`)
      }
      warnings.push(...result.notes)
      if (result.stateDiff) warnings.push(result.stateDiff)
    }

    const off = old.customer.status === 'SUSPENDED'
    await prisma.service.update({
      where: { id },
      data: { ...data, ...(result ? { syncRouter: true, ...(result.state === 'SYNCED' ? { networkState: off ? ('SUSPENDED' as const) : ('ACTIVE' as const) } : {}) } : {}) },
    })
    if (result) await save(next, { state: result.state, detail: describe(result), notes: result.notes }, { synced: result.state === 'SYNCED' })

    // Lo viejo se retira al final, cuando lo nuevo ya funciona y está guardado.
    if (retire && !opts.panelOnly) {
      try {
        done.push(await retireOld(connectionFor(old.router!, settings.requestTimeoutSec), old))
      } catch (e) {
        warnings.push(`No se pudo deshabilitar lo anterior en ${old.router!.name}: ${errorText(e, toSync(old).password)} Hazlo a mano para que no quede duplicado`)
      }
    } else if (retire) warnings.push(`Lo anterior sigue en ${old.router!.name}`)

    const changes = changed(old, next)
    await audit({ tenantId: user.tenantId, userId: user.id, action: 'service.update', entity: 'Service', entityId: id, details: { customerId: old.customerId, changes, router: done, warnings } })
    if (done.length || warnings.length) await log(user, { router: (next.router ?? old.router)?.name ?? '—', action: 'SYNC', ok: warnings.length === 0 || result?.state === 'SYNCED', detail: [...done, ...warnings].join(' · '), serviceId: id, customer: name })

    const tail = !apply && onRouter(next) ? ['Guardado solo en ISP Manager: queda pendiente de sincronizar'] : result ? [result.state === 'SYNCED' ? `Confirmado en ${next.router!.name}` : `Configuración confirmada en ${next.router!.name}`] : []
    const message = ['Servicio actualizado', ...done, ...tail, ...(warnings.length ? [`Aviso: ${warnings.join(' · ')}`] : [])].join('. ')
    return { message, customerId: old.customerId }
  })
}

/** Aplica la configuración nueva y la confirma. Lanza si el router no la confirma, tras deshacer el cambio de identidad. */
async function applyNext(conn: RouterConnection, old: FullService, next: FullService, opts: EditOptions, done: string[]): Promise<SyncResult> {
  const a = toSync(old)
  const b = toSync(next)
  const sameRouter = onRouter(old) && old.routerId === next.routerId && isPpp(a) === isPpp(b)
  const renamed = sameRouter && identity(a) !== identity(b)
  const target = compare(b, await readClient(conn, b))
  if (target.error) throw new RouterOSError(target.error, 'bad_request')
  if (isPpp(b) && b.customProfile && target.diffs.some((x) => x.startsWith('No existe el perfil'))) throw new RouterOSError(`El perfil «${b.plan.pppProfile}» no existe en el router: elige uno que exista.`, 'bad_request')
  const fresh = !sameRouter || renamed
  if (fresh && target.exists && !opts.adopt) {
    throw new RouterOSError(`${isPpp(b) ? `El usuario PPPoE «${b.pppoeUser}»` : `Una cola para ${b.ipAddress}`} ya existe en el router. Si es de este cliente, marca «Usar la entrada que ya existe».`, 'bad_request')
  }

  let undo: (() => Promise<void>) | null = null
  if (renamed) {
    const before = await entry(conn, a)
    if (before && target.exists) {
      throw new RouterOSError('En el router existen la entrada anterior y la nueva: elimina una antes de cambiarla.', 'bad_request')
    }
    if (before) {
      await rename(conn, before, a, b)
      undo = () => rename(conn, before, b, a)
      done.push(isPpp(b) ? `Usuario PPPoE renombrado: «${a.pppoeUser}» → «${b.pppoeUser}»` : `Cola cambiada de ${a.ipAddress} a ${b.ipAddress}`)
    }
  }
  // Al mudarse a una entrada que ya existía (p. ej. al volver a un router anterior) se le aplica el estado del cliente.
  const r = await syncClient(conn, b, { applyState: fresh }).catch((e) => ({ failed: e as unknown }))
  const ok = !('failed' in r) && r.state !== 'ERROR' && r.diffs.length === 0
  if (!ok) {
    if (undo) await undo().catch((e) => console.error('[edición] deshacer', e instanceof Error ? e.message : e))
    done.length = 0
    if ('failed' in r) throw r.failed
    throw new RouterOSError(r.error ?? `El router no confirmó los cambios: ${describe(r)}`, 'protocol')
  }
  done.push(...r.done)
  if (isPpp(b) && opts.reconnect && (r.done.length || renamed) && b.customerStatus !== 'SUSPENDED') {
    const closed = await closeSessions(conn, [...new Set([a.pppoeUser, b.pppoeUser])].filter((u): u is string => !!u && sameRouter)).catch(() => -1)
    if (closed > 0) done.push('Sesión reiniciada para aplicar los cambios')
    if (closed < 0) done.push('No se pudo reiniciar la sesión: los cambios se aplican al reconectarse')
  }
  return r
}

async function entry(conn: RouterConnection, s: SyncService): Promise<RosRecord | undefined> {
  if (isPpp(s)) return (await rosGet<RosRecord[]>(conn, '/ppp/secret', ['.id', 'name', 'disabled'], { name: s.pppoeUser! })).find((x) => x.name === s.pppoeUser)
  return (await rosGet<RosRecord[]>(conn, '/queue/simple', ['.id', 'name', 'target', 'dynamic', 'disabled'])).find((q) => !toBool(q.dynamic) && queueHostIp(q.target) === s.ipAddress)
}

/** Cambia el usuario o la IP de la entrada existente, en lugar de crear otra. */
async function rename(conn: RouterConnection, row: RosRecord, from: SyncService, to: SyncService) {
  if (isPpp(to)) {
    await rosWrite(conn, 'PATCH', `/ppp/secret/${row['.id']}`, { name: to.pppoeUser! })
    return
  }
  // Suspendido: la IP nueva entra en la lista de cortes antes de soltar la anterior, para que no navegue entre medias.
  if (to.customerStatus === 'SUSPENDED') await suspendIp(conn, to.ipAddress!, to.suspendList, to.name)
  await rosWrite(conn, 'PATCH', `/queue/simple/${row['.id']}`, { target: `${to.ipAddress}/32` })
  await reconnectIp(conn, from.ipAddress!, from.suspendList)
}

async function closeSessions(conn: RouterConnection, users: string[]) {
  let n = 0
  for (const u of users) {
    const rows = await rosGet<RosRecord[]>(conn, '/ppp/active', ['.id', 'name'], { name: u })
    for (const r of rows.filter((x) => x.name === u && x['.id'])) {
      await rosWrite(conn, 'DELETE', `/ppp/active/${r['.id']}`)
      n++
    }
  }
  return n
}

/** Deshabilita la entrada anterior (router o tipo distinto). Nunca si otro cliente la está usando. */
async function retireOld(conn: RouterConnection, old: FullService): Promise<string> {
  const s = toSync(old)
  const where = old.router!.name
  const twin = await duplicateOf(old)
  if (twin) throw new Error(twin)
  const row = await entry(conn, s)
  if (!row) return `En ${where} ya no estaba la configuración anterior`
  if (isPpp(s)) {
    await suspendPppoe(conn, s.pppoeUser!)
    return `Usuario «${s.pppoeUser}» deshabilitado en ${where}`
  }
  if (!toBool(row.disabled)) await rosWrite(conn, 'PATCH', `/queue/simple/${row['.id']}`, { disabled: 'yes' })
  if (!toBool((await entry(conn, s))?.disabled)) throw new RouterOSError('El router no confirmó que la cola quedara desactivada.', 'protocol')
  await reconnectIp(conn, s.ipAddress!, s.suspendList)
  return `Cola de ${s.ipAddress} desactivada en ${where}`
}

/** Qué cambió, para la auditoría (las contraseñas solo se mencionan). */
function changed(a: FullService, b: FullService) {
  const out: Record<string, string> = {}
  const put = (k: string, x: unknown, y: unknown) => {
    if ((x ?? null) !== (y ?? null)) out[k] = `${x ?? '—'} → ${y ?? '—'}`
  }
  put('plan', a.plan.name, b.plan.name)
  put('router', a.router?.name, b.router?.name)
  for (const k of ['mode', 'pppoeUser', 'ipAddress', 'macAddress', 'customUpload', 'customDownload', 'customBurst', 'customPriorityUp', 'customPriorityDown', 'customProfile'] as const) put(k, a[k], b[k])
  const clear = (v: string | null) => {
    try {
      return v && decrypt(v)
    } catch {
      return v
    }
  }
  if (clear(a.pppoePasswordEnc) !== clear(b.pppoePasswordEnc)) out.password = 'cambiada'
  return out
}
