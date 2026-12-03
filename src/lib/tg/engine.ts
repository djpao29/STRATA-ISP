import { randomUUID } from 'crypto'
import { prisma } from '@/lib/prisma'
import { pausedTenants } from '@/lib/backup/pause'
import { runAutomations } from '@/lib/wa/automations'
import { whatsAppEnabled } from '@/lib/wa/engine'
import { TenantLock } from '@/lib/wa/lock'
import { cleanQueue } from '@/lib/wa/queue'
import { getSession, logEvent } from '@/lib/wa/state'
import { pollBot } from './bot'
import { processTelegram, runFallbacks } from './sender'

/**
 * Motor de Telegram: cada 2 segundos, por empresa con bot conectado, atiende lo que escriben los clientes al bot
 * (vincular / desvincular), pasa a Telegram lo que WhatsApp no pudo entregar y envía la cola de Telegram.
 * Un bloqueo por empresa evita que dos procesos lean o envíen a la vez.
 */
const TICK_MS = 2000
const PER_TICK = 5
const AUTOMATIONS_MS = 60_000
const CLEAN_MS = 30_000

type State = { timer?: NodeJS.Timeout; stopping: boolean; locks: Map<string, TenantLock>; busy: Set<string>; automationsAt: Map<string, number>; cleanAt: Map<string, number> }
const g = globalThis as unknown as { __wispxTelegram?: State }
const OWNER = randomUUID()

/** TELEGRAM_ENABLED manda; si no está definida, sigue al motor de WhatsApp (y este a JOBS_ENABLED). */
export function telegramEnabled(env: Record<string, string | undefined> = process.env) {
  return env.TELEGRAM_ENABLED ? env.TELEGRAM_ENABLED === 'true' : whatsAppEnabled(env)
}

/** Un ciclo para una empresa (también lo usan las pruebas). */
export async function telegramCycle(tenantId: string, now = new Date(), opts: { automations?: boolean } = {}) {
  const out = { polled: 0, moved: 0, sent: 0 }
  out.polled = (await pollBot(tenantId)).handled
  if ((await pausedTenants()).includes(tenantId)) return out
  if (opts.automations) {
    // Si WhatsApp está conectado, sus automatizaciones ya corren en su motor; si no, se corren aquí.
    const s = await getSession(tenantId)
    if (s.status !== 'CONNECTED') {
      await runAutomations(tenantId, now).catch(async (e) => logEvent(tenantId, 'error', 'automatizacion', e instanceof Error ? e.message : String(e)))
    }
  }
  out.moved = await runFallbacks(tenantId, now)
  for (let i = 0; i < PER_TICK; i++) {
    const step = await processTelegram(tenantId, new Date())
    if (step.sent) out.sent++
    if (step.idle) break
  }
  return out
}

async function tick(state: State) {
  // Empresas con el bot o la cuenta personal conectados.
  const [bots, accounts] = await Promise.all([
    prisma.telegramBot.findMany({ where: { status: 'CONNECTED', tenant: { isActive: true } }, select: { tenantId: true } }),
    prisma.telegramAccount.findMany({ where: { status: 'CONNECTED', tenant: { isActive: true } }, select: { tenantId: true } }),
  ])
  const now = Date.now()
  for (const tenantId of new Set([...bots, ...accounts].map((r) => r.tenantId))) {
    if (state.busy.has(tenantId)) continue
    let lock = state.locks.get(tenantId)
    if (!lock) {
      lock = new TenantLock(tenantId, OWNER, 'telegram')
      state.locks.set(tenantId, lock)
    }
    if (!(await lock.acquire())) continue // otro proceso atiende este bot
    state.busy.add(tenantId)
    const automations = now - (state.automationsAt.get(tenantId) ?? 0) > AUTOMATIONS_MS
    if (automations) state.automationsAt.set(tenantId, now)
    void (async () => {
      if (now - (state.cleanAt.get(tenantId) ?? 0) > CLEAN_MS) {
        state.cleanAt.set(tenantId, now)
        await cleanQueue(tenantId)
      }
      await telegramCycle(tenantId, new Date(), { automations })
    })()
      .catch((e) => console.error('[telegram] ciclo', e instanceof Error ? e.message : e))
      .finally(() => state.busy.delete(tenantId))
  }
}

export function startTelegram() {
  if (!telegramEnabled() || g.__wispxTelegram) return
  const state: State = { stopping: false, locks: new Map(), busy: new Set(), automationsAt: new Map(), cleanAt: new Map() }
  g.__wispxTelegram = state
  const loop = () =>
    tick(state)
      .catch((e) => console.error('[telegram] motor', e instanceof Error ? e.message : e))
      .finally(() => {
        if (!state.stopping) state.timer = setTimeout(loop, TICK_MS)
      })
  state.timer = setTimeout(loop, 4000)
  for (const signal of ['SIGTERM', 'SIGINT'] as const)
    process.once(signal, () => {
      state.stopping = true
      clearTimeout(state.timer)
      for (const l of state.locks.values()) void l.release().catch(() => undefined)
    })
  console.log('[telegram] motor iniciado')
}
