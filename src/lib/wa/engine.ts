import { prisma } from '@/lib/prisma'
import { pausedTenants } from '@/lib/backup/pause'
import { runAutomations } from './automations'
import { wipeAuth } from './auth-store'
import { WaConnection } from './connection'
import { TenantLock } from './lock'
import { cleanQueue, processNext } from './queue'
import { isLinked, logEvent } from './state'

/**
 * Motor de WhatsApp: un ciclo por segundo dentro del servidor (no depende de que alguien abra el panel).
 * El panel deja lo que quiere en whatsapp_sessions; el motor toma el bloqueo de cada empresa, abre o cierra su
 * conexión, procesa la cola y ejecuta las automatizaciones. Al arrancar reconecta las sesiones vinculadas.
 */

const TICK_MS = 1000
const RENEW_MS = 8000
const AUTOMATIONS_MS = 60_000
const CLEAN_MS = 30_000

type Owned = { lock: TenantLock; conn: WaConnection | null; renewedAt: number; automationsAt: number; cleanAt: number; busy: boolean }
type State = { owned: Map<string, Owned>; timer?: NodeJS.Timeout; stopping: boolean; purgedAt: number }
const g = globalThis as unknown as { __wispxWhatsApp?: State }

/** WHATSAPP_ENABLED manda; si no está definida, sigue a JOBS_ENABLED. */
export function whatsAppEnabled(env: Record<string, string | undefined> = process.env) {
  return env.WHATSAPP_ENABLED ? env.WHATSAPP_ENABLED === 'true' : env.JOBS_ENABLED !== 'false'
}

async function tick(state: State) {
  const tenants = await prisma.tenant.findMany({ where: { isActive: true }, select: { id: true } })
  const rows = await prisma.waSession.findMany({ where: { tenantId: { in: tenants.map((t) => t.id) } } })
  const now = Date.now()

  // Bloqueo perdido (base caída o proceso detenido): se suelta la conexión sin tocar la sesión.
  for (const [tenantId, o] of state.owned) {
    if (!o.lock.held || !rows.some((r) => r.tenantId === tenantId)) {
      state.owned.delete(tenantId)
      await o.conn?.close()
    }
  }

  for (const row of rows) {
    const tenantId = row.tenantId
    let o = state.owned.get(tenantId)
    const pending = row.wanted || row.command
    if (!o) {
      if (!pending) {
        // Nadie la posee y no debe estar conectada: se corrige un estado que quedó de un cierre brusco.
        if (row.status === 'CONNECTED' || row.status === 'RECONNECTING' || row.status === 'WAITING_SCAN') {
          const lock = new TenantLock(tenantId)
          if (await lock.acquire()) {
            await prisma.waSession.updateMany({ where: { tenantId, wanted: false }, data: { status: 'DISCONNECTED', qrEnc: null, qrAt: null } })
            await lock.release()
          }
        }
        continue
      }
      const lock = new TenantLock(tenantId)
      if (!(await lock.acquire())) continue // otra instancia la posee
      o = { lock, conn: null, renewedAt: now, automationsAt: 0, cleanAt: 0, busy: false }
      state.owned.set(tenantId, o)
      await prisma.waSession.update({ where: { tenantId }, data: { heartbeatAt: new Date() } })
    } else if (now - o.renewedAt > RENEW_MS) {
      if (!(await o.lock.acquire())) {
        state.owned.delete(tenantId)
        await o.conn?.close()
        continue
      }
      o.renewedAt = now
      await prisma.waSession.update({ where: { tenantId }, data: { heartbeatAt: new Date() } })
    }

    if (row.command) {
      const linked = isLinked(row)
      const remote = o.conn ? await o.conn.logout() : false
      o.conn = null
      await wipeAuth(tenantId)
      const relink = row.command === 'RELINK'
      await prisma.waSession.update({ where: { tenantId }, data: { command: null, wanted: relink, status: 'DISCONNECTED', lastError: null, disconnectedAt: new Date() } })
      if (linked) {
        await logEvent(tenantId, 'info', 'conexion', remote ? 'Sesión cerrada en WhatsApp y borrada de este servidor' : 'Sesión borrada de este servidor. Si aún aparece en «Dispositivos vinculados» del teléfono, ciérrala ahí')
      }
      continue
    }

    if (!row.wanted) {
      await o.conn?.close()
      state.owned.delete(tenantId)
      await prisma.waSession.updateMany({
        where: { tenantId, wanted: false },
        data: { qrEnc: null, qrAt: null, ...(row.status === 'ERROR' || row.status === 'DISCONNECTED' ? {} : { status: 'DISCONNECTED', disconnectedAt: new Date() }) },
      })
      await o.lock.release()
      continue
    }

    if (!o.conn || o.conn.finished) {
      const lock = o.lock
      o.conn = new WaConnection(tenantId, () => lock.held)
      void o.conn.open()
    }
    if (!o.busy) {
      o.busy = true
      void work(tenantId, o)
        .catch((e) => console.error('[whatsapp] cola', e instanceof Error ? e.message : e))
        .finally(() => (o!.busy = false))
    }
  }

  if (now - state.purgedAt > 6 * 3_600_000) {
    state.purgedAt = now
    await prisma.waEvent.deleteMany({ where: { createdAt: { lt: new Date(now - 90 * 86_400_000) } } })
  }
}

/** Cola y automatizaciones de una empresa. Nunca hay dos a la vez para la misma. */
async function work(tenantId: string, o: Owned) {
  const now = Date.now()
  if (now - o.cleanAt > CLEAN_MS) {
    o.cleanAt = now
    await cleanQueue(tenantId)
  }
  if (!o.conn?.connected || !o.lock.held) return
  if (now - o.automationsAt > AUTOMATIONS_MS) {
    o.automationsAt = now
    if (!(await pausedTenants()).includes(tenantId)) {
      await runAutomations(tenantId).catch(async (e) => {
        const msg = e instanceof Error ? e.message : String(e)
        console.error('[whatsapp] automatizaciones', msg)
        await logEvent(tenantId, 'error', 'automatizacion', msg)
      })
    }
  }
  await processNext(tenantId, o.conn)
}

export async function stopWhatsApp() {
  const state = g.__wispxWhatsApp
  if (!state || state.stopping) return
  state.stopping = true
  clearTimeout(state.timer)
  for (const [, o] of state.owned) {
    await o.conn?.close().catch(() => undefined)
    await o.lock.release().catch(() => undefined)
  }
  state.owned.clear()
  g.__wispxWhatsApp = undefined
}

export function startWhatsApp() {
  if (!whatsAppEnabled() || g.__wispxWhatsApp) return
  const state: State = { owned: new Map(), stopping: false, purgedAt: 0 }
  g.__wispxWhatsApp = state
  const loop = () =>
    tick(state)
      .catch(async (e) => {
        console.error('[whatsapp] ciclo', e instanceof Error ? e.message : e)
        // Sin base de datos no se puede renovar el bloqueo: al caducar se suelta la conexión.
        for (const [id, o] of state.owned)
          if (!o.lock.held) {
            state.owned.delete(id)
            await o.conn?.close().catch(() => undefined)
          }
      })
      .finally(() => {
        if (!state.stopping) state.timer = setTimeout(loop, TICK_MS)
      })
  state.timer = setTimeout(loop, 3000)
  // Al reiniciar se cierra limpio y se suelta el bloqueo, para que el proceso nuevo reconecte enseguida.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void stopWhatsApp())
  console.log('[whatsapp] motor iniciado')
}
