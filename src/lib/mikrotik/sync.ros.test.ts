import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * Pruebas contra un RouterOS 7 REAL y desechable (CHR) y una base aparte. Escriben en el router: nunca se
 * ejecutan contra uno en producción (exige 127.0.0.1 y una base cuyo nombre contenga «test»).
 *   TEST_DATABASE_URL=postgresql://…/x_test TEST_ROUTEROS_PORT=8087 npm test
 * En el CHR debe existir el usuario "api" con clave "prueba-api" (grupo full).
 */
const url = process.env.TEST_DATABASE_URL
const port = Number(process.env.TEST_ROUTEROS_PORT)
const enabled = !!url && /\/[^/?]*test[^/?]*(\?|$)/.test(url) && port > 0
if (enabled) {
  process.env.DATABASE_URL = url
  process.env.NEXTAUTH_SECRET ??= 'x'.repeat(40)
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64')
}
const me = vi.hoisted(() => ({ user: null as unknown as { id: string; tenantId: string; role: string; name: string; tenant: { timezone: string } } }))
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }))
vi.mock('@/lib/session', async () => {
  const { can } = await import('@/lib/permissions')
  return {
    requireActionUser: async (m: never) => {
      if (!can(me.user.role as never, m)) throw new Error('No tienes permiso para esta acción.')
      return me.user
    },
  }
})

describe.skipIf(!enabled)('sincronización con RouterOS real', async () => {
  if (!enabled) {
    it('se omite sin TEST_ROUTEROS_PORT', () => undefined)
    return
  }
  const { prisma } = await import('@/lib/prisma')
  const { encrypt } = await import('@/lib/crypto')
  const { rosGet, rosWrite } = await import('./client')
  const svc = await import('./sync-service')
  const net = await import('@/lib/zones/network')
  const { createInvoicePayment } = await import('@/lib/payments')
  const actions = await import('@/app/dashboard/network/sync/actions')

  const T = 't-mk-test'
  const run = Date.now().toString(36)
  const conn = { host: '127.0.0.1', port, useHttps: false, verifyTls: false, username: 'api', password: 'prueba-api', timeoutMs: 30000 }
  const user = { id: 'u-mk-test', tenantId: T, name: 'Admin', role: 'ADMIN', tenant: { timezone: 'America/Santo_Domingo' } }
  const secret = async (name: string) => (await rosGet<Array<Record<string, string>>>(conn, '/ppp/secret')).filter((s) => s.name === name)
  const queues = async (ip: string) => (await rosGet<Array<Record<string, string>>>(conn, '/queue/simple')).filter((q) => q.target === `${ip}/32`)
  const listed = async (ip: string) => (await rosGet<Array<Record<string, string>>>(conn, '/ip/firewall/address-list')).filter((l) => l.list === 'morosos' && l.address === ip)
  const sync = (id: string, applyState = false) => svc.syncService(user, id, { applyState })
  const row = async (id: string) => (await svc.tenantServices(T, { id }))[0]
  let n = 0
  const make = async (o: { ppp: boolean; ip?: string; password?: string | null; router?: string; plan?: string; status?: string; extra?: object }) => {
    n++
    const id = `${o.ppp ? 'ppp' : 'que'}-${run}-${n}`
    await prisma.customer.create({ data: { id, tenantId: T, firstName: 'Prueba', lastName: `Wispx ${run} ${n}`, phone: '', status: (o.status ?? 'ACTIVE') as never, code: n, zoneId: 'z-mk-test', ...(o.extra ?? {}) } })
    await prisma.service.create({
      data: { id, tenantId: T, customerId: id, planId: o.plan ?? (o.ppp ? 'p-ppp' : 'p-que'), routerId: o.router ?? 'r-mk-test', mode: o.ppp ? 'PPPoE' : 'STATIC_IP', pppoeUser: o.ppp ? id : null, pppoePasswordEnc: o.ppp && o.password !== null ? encrypt(o.password ?? 'clave-ppp-1') : null, ipAddress: o.ip ?? null },
    })
    return id
  }
  const ip = () => `10.77.${Math.floor(n / 200)}.${(n % 200) + 10}`

  async function wipe() {
    const w = { where: { tenantId: T } }
    for (const m of ['payment', 'invoice', 'networkAction', 'mikrotikSyncLog', 'service', 'customer', 'plan', 'router', 'zone', 'paymentAccount', 'auditLog', 'monitoringSettings', 'backupState'] as const) await (prisma[m] as unknown as { deleteMany(a: object): Promise<unknown> }).deleteMany(w)
  }
  const base = { name: 'x', host: '127.0.0.1', port, useHttps: false, username: 'api', tenantId: T }

  beforeAll(async () => {
    await prisma.tenant.upsert({ where: { id: T }, update: {}, create: { id: T, name: 'Prueba', country: 'DO', currency: 'DOP', timezone: 'America/Santo_Domingo' } })
    await wipe()
    await prisma.user.upsert({ where: { id: user.id }, update: {}, create: { id: user.id, tenantId: T, name: 'Admin', email: 'mk-test@example.invalid', password: 'x', role: 'ADMIN' } })
    await prisma.zone.create({ data: { id: 'z-mk-test', tenantId: T, name: 'Z', invoiceDay: 1, dueDay: 5, suspendDay: 10 } })
    await prisma.router.createMany({
      data: [
        { ...base, id: 'r-mk-test', name: 'CHR', passwordEnc: encrypt('prueba-api') },
        { ...base, id: 'r-mal', name: 'Clave mala', passwordEnc: encrypt('no-es') },
        { ...base, id: 'r-caido', name: 'Apagado', port: 9, passwordEnc: encrypt('x') },
      ],
    })
    await prisma.plan.createMany({
      data: [
        { id: 'p-ppp', tenantId: T, name: 'PPP 10', kind: 'PPPOE', upload: 10, download: 20, price: 1000, pppProfile: `perfil-${run}` },
        { id: 'p-ppp2', tenantId: T, name: 'PPP 30', kind: 'PPPOE', upload: 15, download: 30, price: 1500, pppProfile: `perfil2-${run}` },
        { id: 'p-que', tenantId: T, name: 'Cola 5', kind: 'SIMPLE_QUEUE', upload: 5, download: 8, price: 800, burst: '10M/16M 4M/6M 10', priorityUp: 4, priorityDown: 5 },
      ],
    })
    await prisma.monitoringSettings.create({ data: { tenantId: T, requestTimeoutSec: 30 } })
    await prisma.paymentAccount.create({ data: { id: 'a-mk-test', tenantId: T, name: 'Caja', method: 'CASH' } })
    me.user = user
  }, 60_000)
  afterAll(async () => {
    await wipe()
    await prisma.user.deleteMany({ where: { tenantId: T } })
    await prisma.tenant.delete({ where: { id: T } })
    await prisma.$disconnect()
  })

  it('1. Simple Queue: crea, verifica y no duplica', async () => {
    const id = await make({ ppp: false, ip: ip() })
    const s = await row(id)
    expect(svc.currentState(s).state).toBe('PENDING')
    const r = await sync(id)
    expect(r).toMatchObject({ state: 'SYNCED', message: expect.stringMatching(/creada.*Confirmado/) })
    const [q, ...more] = await queues(s.ipAddress!)
    expect(more).toHaveLength(0)
    expect(q).toMatchObject({ 'max-limit': '5000000/8000000', priority: '4/5', 'burst-limit': '10000000/16000000' })
    expect((await sync(id)).message).toMatch(/Ya coincidía/)
    expect(await queues(s.ipAddress!)).toHaveLength(1)
    expect(svc.currentState(await row(id)).state).toBe('SYNCED')
  }, 120_000)

  it('1b. homónimos: segunda cola con el código del cliente', async () => {
    const a = await make({ ppp: false, ip: ip() })
    const b = await make({ ppp: false, ip: ip() })
    await prisma.customer.update({ where: { id: b }, data: { lastName: (await row(a)).customer.lastName } })
    expect((await sync(a)).state).toBe('SYNCED')
    expect((await sync(b)).state).toBe('SYNCED')
  }, 120_000)

  it('2. PPPoE: crea perfil y usuario, y los verifica', async () => {
    const id = await make({ ppp: true, ip: ip() })
    const r = await sync(id)
    expect(r).toMatchObject({ state: 'SYNCED' })
    const [s] = await secret(id)
    expect(s).toMatchObject({ profile: `perfil-${run}`, service: 'pppoe', password: 'clave-ppp-1', 'remote-address': (await row(id)).ipAddress, disabled: 'false' })
    const logs = JSON.stringify([r, await prisma.mikrotikSyncLog.findMany({ where: { tenantId: T } }), await prisma.serviceSync.findMany({ where: { tenantId: T } }), await prisma.auditLog.findMany({ where: { tenantId: T } })])
    expect(logs).not.toContain('clave-ppp-1')
  }, 120_000)

  it('3. actualiza clientes existentes sin tocar a otros', async () => {
    const other = await make({ ppp: true })
    const id = await make({ ppp: true })
    const qid = await make({ ppp: false, ip: ip() })
    for (const x of [other, id, qid]) expect((await sync(x)).state).toBe('SYNCED')
    const [before] = await secret(other)
    await prisma.service.update({ where: { id }, data: { planId: 'p-ppp2', pppoePasswordEnc: encrypt('clave-nueva-2') } })
    expect(svc.currentState(await row(id)).detail).toMatch(/cambiaron/)
    expect((await sync(id)).state).toBe('SYNCED')
    expect((await secret(id))[0]).toMatchObject({ profile: `perfil2-${run}`, password: 'clave-nueva-2' })
    const [q] = await queues((await row(qid)).ipAddress!)
    await rosWrite(conn, 'PATCH', `/queue/simple/${q['.id']}`, { 'max-limit': '1M/1M', priority: '8/8' })
    expect((await svc.syncService(user, qid, { applyState: false, write: false })).state).toBe('PENDING')
    expect((await queues((await row(qid)).ipAddress!))[0]['max-limit']).toBe('1000000/1000000') // comprobar no escribe
    expect((await sync(qid)).state).toBe('SYNCED')
    expect((await secret(other))[0]).toEqual(before)
  }, 200_000)

  it('4 y 6. detecta pendientes comparando directamente con el router', async () => {
    const missing = await make({ ppp: true })
    const r = await actions.checkRouterAction({}, (() => { const f = new FormData(); f.set('routerId', 'r-mk-test'); return f })())
    expect(r.ok).toBe(true)
    expect(svc.currentState(await row(missing))).toMatchObject({ state: 'PENDING', detail: expect.stringMatching(/No existe el usuario/) })
    expect(await secret(missing)).toHaveLength(0)
    const all = await svc.tenantServices(T, { routerId: 'r-mk-test' })
    expect(all.filter((s) => svc.currentState(s).state === 'SYNCED').length).toBeGreaterThan(4)
    // Alguien lo borra o cambia a mano: la comprobación lo descubre.
    const ok = all.find((s) => s.pppoeUser && svc.currentState(s).state === 'SYNCED')!
    await rosWrite(conn, 'PATCH', `/ppp/secret/${(await secret(ok.pppoeUser!))[0]['.id']}`, { profile: 'default' })
    await svc.checkRouter(user, 'r-mk-test')
    expect(svc.currentState(await row(ok.id)).state).toBe('PENDING')
    expect((await sync(ok.id)).state).toBe('SYNCED')
  }, 200_000)

  it('5. sincronización múltiple, con uno incompleto que no detiene al resto', async () => {
    const ids = [await make({ ppp: true }), await make({ ppp: true, password: null }), await make({ ppp: false, ip: ip() }), await make({ ppp: false })]
    const rs = []
    for (const id of ids) rs.push(await actions.syncOne({ serviceId: id, applyState: false, write: true }))
    expect(rs.map((r) => ('error' in r ? 'x' : r.state))).toEqual(['SYNCED', 'ERROR', 'SYNCED', 'PENDING'])
    expect(JSON.stringify(rs[1])).toMatch(/contraseña/)
    // Se completa desde la pantalla y entonces sí.
    const f = new FormData()
    for (const [k, v] of Object.entries({ id: ids[1], routerId: 'r-mk-test', pppoeUser: ids[1], pppoePassword: 'clave-tarde-3' })) f.set(k, v)
    expect((await actions.saveSyncData({}, f)).ok).toBe(true)
    expect((await sync(ids[1])).state).toBe('SYNCED')
  }, 200_000)

  it('dos sincronizaciones a la vez del mismo cliente no duplican', async () => {
    const id = await make({ ppp: false, ip: ip() })
    const rs = await Promise.allSettled([sync(id), sync(id), sync(id)])
    expect(rs.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(await queues((await row(id)).ipAddress!)).toHaveLength(1)
  }, 120_000)

  it('no pisa a otro cliente con el mismo usuario o IP', async () => {
    const a = await make({ ppp: true })
    const b = await make({ ppp: true })
    await prisma.service.update({ where: { id: b }, data: { pppoeUser: a } })
    expect(await sync(b)).toMatchObject({ state: 'ERROR', message: expect.stringMatching(/también es de/) })
    expect(await secret(a)).toHaveLength(0)
  }, 60_000)

  it('no deja cambiar el usuario de quien ya existe en el router', async () => {
    const id = await make({ ppp: true })
    await sync(id)
    const f = new FormData()
    for (const [k, v] of Object.entries({ id, routerId: 'r-mk-test', pppoeUser: `${id}-otro` })) f.set(k, v)
    expect((await actions.saveSyncData({}, f)).error).toMatch(/ya existe en CHR/)
  }, 60_000)

  it('7 y 8. corte por falta de pago y reactivación al pagar, en el router', async () => {
    const p = await make({ ppp: true })
    const q = await make({ ppp: false, ip: ip() })
    for (const id of [p, q]) {
      expect((await sync(id)).state).toBe('SYNCED')
      await prisma.invoice.create({ data: { id: `inv-${id}`, number: `T-${id}`, description: 'x', amount: 1000, status: 'OVERDUE', dueDate: new Date('2026-01-01'), suspendDate: new Date('2026-01-05'), customerId: id, serviceId: id, tenantId: T } })
    }
    const addr = (await row(q)).ipAddress!
    await net.runSuspensions(T)
    for (const id of [p, q]) await net.processNetworkActions({ customerId: id })
    expect((await secret(p))[0].disabled).toBe('true')
    expect(await listed(addr)).toHaveLength(1)
    expect((await prisma.networkAction.findMany({ where: { customerId: { in: [p, q] } } })).map((a) => a.status)).toEqual(['DONE', 'DONE'])
    // Suspendido y cortado en el router: coincide.
    for (const id of [p, q]) expect((await svc.syncService(user, id, { applyState: false, write: false })).state).toBe('SYNCED')

    for (const id of [p, q]) {
      await createInvoicePayment({ user, invoiceId: `inv-${id}`, input: { amount: 1000, accountId: 'a-mk-test', paidDate: new Date('2026-11-30') }, receiptEntry: null, source: 'STAFF' })
      await net.processNetworkActions({ customerId: id })
      await new Promise((r) => setTimeout(r, 3000)) // processSoon en segundo plano
    }
    expect((await secret(p))[0].disabled).toBe('false')
    expect(await listed(addr)).toHaveLength(0)
    for (const id of [p, q]) expect((await svc.syncService(user, id, { applyState: false, write: false })).state).toBe('SYNCED')
  }, 240_000)

  it('un suspendido nuevo se crea ya cortado; a los existentes solo se les aplica si se pide', async () => {
    const p = await make({ ppp: true, status: 'SUSPENDED' })
    const q = await make({ ppp: false, ip: ip(), status: 'SUSPENDED' })
    for (const id of [p, q]) expect((await sync(id)).state).toBe('SYNCED')
    expect((await secret(p))[0].disabled).toBe('true')
    expect(await listed((await row(q)).ipAddress!)).toHaveLength(1)
    await prisma.customer.updateMany({ where: { id: { in: [p, q] } }, data: { status: 'ACTIVE' } })
    expect((await sync(p)).state).toBe('PENDING')
    expect((await secret(p))[0].disabled).toBe('true')
    for (const id of [p, q]) expect((await sync(id, true)).state).toBe('SYNCED')
    expect((await secret(p))[0].disabled).toBe('false')
    expect(await listed((await row(q)).ipAddress!)).toHaveLength(0)
  }, 200_000)

  it('9. errores de conexión: no se marca sincronizado y el motivo queda registrado', async () => {
    const bad = await make({ ppp: true, router: 'r-mal' })
    const down = await make({ ppp: true, router: 'r-caido' })
    expect(await sync(bad)).toMatchObject({ state: 'ERROR', message: expect.stringMatching(/contraseña rechazados/) })
    expect((await sync(down)).state).toBe('ERROR')
    expect(svc.currentState(await row(bad)).state).toBe('ERROR')
    await expect(svc.checkRouter(user, 'r-caido')).rejects.toThrow(/Apagado/)
    expect(await prisma.mikrotikSyncLog.count({ where: { tenantId: T, ok: false } })).toBeGreaterThanOrEqual(3)
  }, 120_000)

  it('permisos, otras empresas y pausa por restauración', async () => {
    const id = await make({ ppp: true })
    for (const role of ['TECHNICIAN', 'BILLING']) {
      me.user = { ...user, role }
      expect(await actions.syncOne({ serviceId: id, applyState: false, write: true })).toEqual({ error: 'No tienes permiso para esta acción.' })
      expect((await actions.saveSyncData({}, new FormData())).error).toMatch(/permiso/)
      expect((await actions.checkRouterAction({}, new FormData())).error).toMatch(/permiso/)
    }
    me.user = { ...user, tenantId: 'otra' }
    expect(await actions.syncOne({ serviceId: id, applyState: false, write: true })).toMatchObject({ error: expect.stringMatching(/no existe/) })
    me.user = user
    await prisma.backupState.create({ data: { tenantId: T, pausedAt: new Date(), reason: 'x' } })
    expect(await actions.syncOne({ serviceId: id, applyState: false, write: true })).toMatchObject({ error: expect.stringMatching(/restauración/) })
    await prisma.backupState.deleteMany({ where: { tenantId: T } })
    expect(await secret(id)).toHaveLength(0)
  }, 60_000)
})
