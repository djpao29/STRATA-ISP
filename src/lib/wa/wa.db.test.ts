import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Pruebas contra PostgreSQL real, en una base aparte cuyo nombre debe contener "test":
 *   TEST_DATABASE_URL=postgresql://…/wispx_wa_test npm test
 * Sin esa variable se omiten. Nunca se conectan a WhatsApp: el transporte es un doble que solo anota.
 */
const url = process.env.TEST_DATABASE_URL
const enabled = !!url && /\/[^/?]*test[^/?]*(\?|$)/.test(url)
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
      if (!me.user) throw new Error('Sesión expirada. Vuelve a iniciar sesión.')
      if (!can(me.user.role as never, m)) throw new Error('No tienes permiso para esta acción.')
      return me.user
    },
  }
})

describe.skipIf(!enabled)('WhatsApp con base de datos', async () => {
  if (!enabled) {
    it('se omite sin TEST_DATABASE_URL', () => undefined)
    return
  }
  const { prisma } = await import('@/lib/prisma')
  const q = await import('./queue')
  const st = await import('./state')
  const au = await import('./automations')
  const inbox = await import('./inbox')
  const { optOut, customerByAddress, customerAddress } = await import('./contacts')
  const { WaSendError } = await import('./rules')
  const { TenantLock } = await import('./lock')
  const { loadAuth, wipeAuth } = await import('./auth-store')
  const { resetAfterRestore } = await import('./restore')
  const actions = await import('@/app/dashboard/whatsapp/qr-actions')

  const T = 't-wa-test'
  const T2 = 't-wa-test-2'
  // Martes 1-dic-2026, 11:00 en Santo Domingo: dentro del horario por defecto.
  const NOON = new Date('2026-12-01T15:00:00Z')
  let clock = NOON
  const later = (s: number) => (clock = new Date(clock.getTime() + s * 1000))
  let sent: Array<{ address: string; body: string; waId: string }> = []
  let fail: null | (() => Error) = null
  const transport = {
    async send(m: { address: string; body: string; waId: string }) {
      if (fail) throw fail()
      sent.push(m)
    },
  }
  const step = () => q.processNext(T, transport, { now: () => clock, rand: () => 0.5 })
  const msg = (id: string) => prisma.waMessage.findUniqueOrThrow({ where: { id } })
  const customer = (id: string, phone: string, extra: object = {}) => prisma.customer.create({ data: { id, tenantId: T, firstName: id, lastName: 'Prueba', phone, status: 'ACTIVE', ...extra } })
  const put = async (customerId: string, body: string, kind: 'MANUAL' | 'BULK' = 'BULK') => {
    const r = await q.enqueue({ tenantId: T, kind, customerId, body }, clock)
    if (!r.ok) throw new Error(r.reason)
    return r.id
  }
  const form = (o: Record<string, string | string[]>) => {
    const f = new FormData()
    for (const [k, v] of Object.entries(o)) for (const x of [v].flat()) f.append(k, x)
    return f
  }

  async function wipe() {
    for (const t of [T, T2]) {
      const w = { where: { tenantId: t } }
      await prisma.waMessage.deleteMany(w)
      await prisma.waConversation.deleteMany(w)
      await prisma.waOptOut.deleteMany(w)
      await prisma.waEvent.deleteMany(w)
      await prisma.waAutomation.deleteMany(w)
      await prisma.waTemplate.deleteMany(w)
      await prisma.waSettings.deleteMany(w)
      await prisma.waKey.deleteMany(w)
      await prisma.waSession.deleteMany(w)
      await prisma.payment.deleteMany(w)
      await prisma.invoice.deleteMany(w)
      await prisma.customer.deleteMany(w)
      await prisma.zone.deleteMany(w)
      await prisma.backupState.deleteMany(w)
      await prisma.auditLog.deleteMany(w)
    }
    await prisma.jobLock.deleteMany({ where: { name: { startsWith: 'whatsapp:t-wa' } } })
  }

  beforeAll(async () => {
    for (const id of [T, T2]) await prisma.tenant.upsert({ where: { id }, update: {}, create: { id, name: 'Empresa de prueba', country: 'DO', currency: 'DOP', timezone: 'America/Santo_Domingo' } })
    await prisma.user.upsert({ where: { id: 'u-wa-test' }, update: {}, create: { id: 'u-wa-test', tenantId: T, name: 'Admin', email: 'wa-test@example.invalid', password: 'x', role: 'ADMIN' } })
  })
  beforeEach(async () => {
    await wipe()
    clock = NOON
    sent = []
    fail = null
    me.user = { id: 'u-wa-test', tenantId: T, role: 'ADMIN', name: 'Admin', tenant: { timezone: 'America/Santo_Domingo' } }
    await prisma.waSession.create({ data: { tenantId: T, status: 'CONNECTED', wanted: true, credsEnc: 'x', phone: '18090000000' } })
    await prisma.waSettings.create({ data: { tenantId: T, minDelaySec: 20, maxDelaySec: 60, batchSize: 3, batchPauseMin: 10 } })
  })
  afterAll(async () => {
    await wipe()
    await prisma.user.deleteMany({ where: { tenantId: { in: [T, T2] } } })
    await prisma.tenant.deleteMany({ where: { id: { in: [T, T2] } } })
    await prisma.$disconnect()
  })

  describe('cola e intervalos', () => {
    it('envía de uno en uno, en orden, respetando el intervalo', async () => {
      await customer('a', '8095550101')
      await customer('b', '8095550102')
      await put('a', 'uno')
      later(0.001)
      await put('b', 'dos')
      expect((await step()).sent).toBeTruthy()
      expect((await step()).idle).toMatch(/intervalo/)
      later(39)
      expect((await step()).idle).toMatch(/intervalo/)
      later(1) // 20 + 0.5 × 40 = 40 s
      expect((await step()).sent).toBeTruthy()
      expect(sent.map((s) => [s.address, s.body])).toEqual([
        ['18095550101', 'uno'],
        ['18095550102', 'dos'],
      ])
      expect((await prisma.waMessage.findFirstOrThrow({ where: { body: 'uno' } })).status).toBe('SENT')
    })
    it('pausa al completar la tanda', async () => {
      for (const n of [1, 2, 3, 4]) {
        await customer(`c${n}`, `809555020${n}`)
        await put(`c${n}`, 'aviso')
      }
      for (let i = 0; i < 3; i++) {
        expect((await step()).sent).toBeTruthy()
        later(61)
      }
      expect((await step()).idle).toBe('Pausa entre tandas')
      later(9 * 60)
      expect((await step()).sent).toBeTruthy()
    })
    it('no envía fuera del horario ni en días no permitidos, pero sí las respuestas', async () => {
      await customer('a', '8095550101')
      await put('a', 'hola')
      clock = new Date('2026-12-02T01:00:00Z') // 21:00
      expect((await step()).idle).toMatch(/horario/)
      clock = new Date('2026-12-06T15:00:00Z') // domingo
      expect((await step()).idle).toMatch(/horario/)
      await prisma.waMessage.updateMany({ where: { tenantId: T }, data: { expiresAt: null } })
      await inbox.saveIncoming(T, { waId: 'IN1', address: '18095550101', fromMe: false, body: 'buenas', at: clock })
      const c = await prisma.waConversation.findFirstOrThrow({ where: { tenantId: T } })
      await q.enqueue({ tenantId: T, kind: 'REPLY', conversationId: c.id, body: 'le atiendo' }, clock)
      expect((await step()).sent).toBeTruthy()
      expect(sent.map((s) => s.body)).toEqual(['le atiendo'])
      clock = new Date('2026-12-07T15:00:00Z') // lunes
      expect((await step()).sent).toBeTruthy()
    })
    it('respeta el máximo por hora y por día', async () => {
      await prisma.waSettings.update({ where: { tenantId: T }, data: { maxPerHour: 2, maxPerDay: 3, batchSize: 100 } })
      for (const n of [1, 2, 3, 4]) {
        await customer(`c${n}`, `809555030${n}`)
        await put(`c${n}`, 'aviso')
      }
      await step()
      later(61)
      await step()
      later(61)
      expect((await step()).idle).toMatch(/por hora/)
      later(3600)
      expect((await step()).sent).toBeTruthy()
      later(3601)
      expect((await step()).idle).toMatch(/por día/)
      clock = new Date('2026-12-02T15:00:00Z')
      expect((await step()).sent).toBeTruthy()
    })
    it('los programados esperan su hora y los viejos caducan', async () => {
      await customer('a', '8095550101')
      const r = await q.enqueue({ tenantId: T, kind: 'MANUAL', customerId: 'a', body: 'luego', scheduledAt: new Date(clock.getTime() + 3600_000) }, clock)
      expect((await step()).idle).toBe('Cola vacía')
      await q.cleanQueue(T, new Date(clock.getTime() + 50 * 3600_000))
      expect((await msg((r as { id: string }).id)).status).toBe('EXPIRED')
    })
    it('dos procesos no envían el mismo mensaje', async () => {
      await customer('a', '8095550101')
      await put('a', 'uno')
      await Promise.all([step(), step(), step(), step()])
      expect(sent).toHaveLength(1)
    })
    it('un envío interrumpido por un reinicio no se repite', async () => {
      await customer('a', '8095550101')
      const id = await put('a', 'uno')
      await prisma.waMessage.update({ where: { id }, data: { status: 'SENDING', waId: 'X1', claimedAt: clock } })
      later(121)
      await q.cleanQueue(T, clock)
      expect((await msg(id)).status).toBe('FAILED')
      expect((await step()).idle).toBe('Cola vacía')
      // Si luego WhatsApp confirma la entrega, se corrige.
      await inbox.saveReceipt(T, 'X1', 'DELIVERED')
      expect((await msg(id)).status).toBe('DELIVERED')
    })
    it('sin conexión no sale nada', async () => {
      await customer('a', '8095550101')
      await put('a', 'uno')
      await prisma.waSession.update({ where: { tenantId: T }, data: { status: 'RECONNECTING' } })
      expect((await step()).idle).toMatch(/no está conectado/)
      expect(sent).toHaveLength(0)
    })
  })

  describe('duplicados y destinatarios', () => {
    it('rechaza el mismo texto al mismo número, también en paralelo', async () => {
      await customer('a', '8095550101')
      const rs = await Promise.all(Array.from({ length: 6 }, () => q.enqueue({ tenantId: T, kind: 'MANUAL', customerId: 'a', body: 'Hola' }, clock)))
      expect(rs.filter((r) => r.ok)).toHaveLength(1)
      expect((await q.enqueue({ tenantId: T, kind: 'BULK', customerId: 'a', body: ' HOLA ' }, clock)).ok).toBe(false)
      expect((await q.enqueue({ tenantId: T, kind: 'BULK', customerId: 'a', body: 'Otra cosa' }, clock)).ok).toBe(true)
      later(25 * 3600)
      expect((await q.enqueue({ tenantId: T, kind: 'BULK', customerId: 'a', body: 'Hola' }, clock)).ok).toBe(true)
    })
    it('la misma clave solo se encola una vez', async () => {
      await customer('a', '8095550101')
      const go = (body: string) => q.enqueue({ tenantId: T, kind: 'AUTOMATION', customerId: 'a', body, dedupeKey: 'K1' }, clock)
      expect((await Promise.all([go('1'), go('2'), go('3')])).filter((r) => r.ok)).toHaveLength(1)
    })
    it('solo escribe a clientes propios con teléfono internacional', async () => {
      await customer('mal', '5550101')
      await customer('corto', '1234567890') // 10 dígitos sin código de país conocido
      await prisma.customer.create({ data: { id: 'ajeno', tenantId: T2, firstName: 'Otra', lastName: 'Empresa', phone: '8095559999', status: 'ACTIVE' } })
      for (const id of ['mal', 'corto', 'ajeno', 'nadie']) expect((await q.enqueue({ tenantId: T, kind: 'MANUAL', customerId: id, body: 'x' }, clock)).ok).toBe(false)
      const c = await prisma.waConversation.create({ data: { tenantId: T, address: '18095557777' } })
      expect((await q.enqueue({ tenantId: T, kind: 'REPLY', conversationId: c.id, body: 'x' }, clock)).ok).toBe(false)
      expect(customerAddress({ phone: '', phone2: '829-555-0101' }, 'DO')).toBe('18295550101')
    })
    it('reconoce al cliente por cualquiera de sus teléfonos', async () => {
      await customer('a', '(809) 555-0101', { phone2: '+1 829 555 0102' })
      expect((await customerByAddress(T, '18095550101'))?.id).toBe('a')
      expect((await customerByAddress(T, '18295550102'))?.id).toBe('a')
      expect(await customerByAddress(T, '34695550101')).toBeNull()
      expect(await customerByAddress(T2, '18095550101')).toBeNull()
    })
  })

  describe('protección del número', () => {
    it('reintenta hasta el límite y luego falla, con el mismo identificador', async () => {
      await customer('a', '8095550101')
      const id = await put('a', 'uno')
      fail = () => new WaSendError('transient', 'sin red')
      expect((await step()).retry).toBe('sin red')
      const first = (await msg(id)).waId
      expect((await step()).idle).toBeTruthy() // espera
      later(5 * 60)
      expect((await step()).retry).toBeTruthy()
      later(10 * 60)
      expect((await step()).failed).toBe('sin red')
      const m = await msg(id)
      expect([m.status, m.attempts, m.waId === first]).toEqual(['FAILED', 3, true])
      later(3600)
      expect((await step()).idle).toBe('Cola vacía')
    })
    it('lo permanente y lo incierto no se reintenta', async () => {
      await customer('a', '8095550101')
      await customer('b', '8095550102')
      const x = await put('a', 'uno')
      fail = () => new WaSendError('permanent', 'El número no tiene WhatsApp')
      expect((await step()).failed).toBeTruthy()
      later(3600)
      const y = await put('b', 'dos')
      fail = () => new WaSendError('uncertain', 'sin confirmación')
      expect((await step()).failed).toBeTruthy()
      expect([(await msg(x)).status, (await msg(y)).status]).toEqual(['FAILED', 'FAILED'])
    })
    it('se pausa sola ante errores seguidos y queda registrado', async () => {
      await prisma.waSettings.update({ where: { tenantId: T }, data: { autoPauseErrors: 2 } })
      for (const n of [1, 2, 3]) {
        await customer(`c${n}`, `809555040${n}`)
        await put(`c${n}`, 'aviso')
      }
      fail = () => new WaSendError('permanent', 'rechazado')
      await step()
      later(61)
      await step()
      const s = await st.getSession(T)
      expect([s.paused, s.consecutiveErrors]).toEqual([true, 2])
      later(61)
      fail = null
      expect((await step()).idle).toMatch(/Pausa automática/)
      expect(await prisma.waEvent.count({ where: { tenantId: T, type: 'pausa' } })).toBe(1)
      expect(await prisma.auditLog.count({ where: { tenantId: T, action: 'whatsapp.auto_pause' } })).toBe(1)
      await st.resumeSending(T)
      expect((await step()).sent).toBeTruthy()
    })
    it('un envío bueno reinicia la cuenta de errores', async () => {
      await customer('a', '8095550101')
      await prisma.waSession.update({ where: { tenantId: T }, data: { consecutiveErrors: 4 } })
      await put('a', 'uno')
      await step()
      expect((await st.getSession(T)).consecutiveErrors).toBe(0)
    })
    it('una señal de restricción pausa de inmediato, también si llega tarde', async () => {
      await customer('a', '8095550101')
      await put('a', 'uno')
      fail = () => new WaSendError('restricted', '463')
      await step()
      expect((await st.getSession(T)).paused).toBe(true)
      await st.resumeSending(T)
      fail = null
      later(3600)
      const id = await put('a', 'dos')
      await step()
      await inbox.saveRejection(T, (await msg(id)).waId!, '463')
      expect((await msg(id)).status).toBe('FAILED')
      expect((await st.getSession(T)).paused).toBe(true)
    })
    it('parada de emergencia: cancela la cola y bloquea todo, incluso lo que ya estaba saliendo', async () => {
      await customer('a', '8095550101')
      await customer('b', '8095550102')
      const x = await put('a', 'uno')
      await put('b', 'dos')
      expect(await st.emergencyStop(T, 'Admin')).toBe(2)
      expect((await msg(x)).status).toBe('CANCELLED')
      expect((await step()).idle).toMatch(/emergencia/)
      expect(await q.enqueue({ tenantId: T, kind: 'MANUAL', customerId: 'a', body: 'tres' }, clock)).toEqual({ ok: false, reason: 'La parada de emergencia está activada' })
      await st.resumeSending(T) // reanudar no la levanta
      expect((await st.getSession(T)).emergency).toBe(true)
      expect(sent).toHaveLength(0)
      await st.resumeSending(T, { emergency: true })
      const id = await put('a', 'cuatro')
      // Se activa justo entre elegir el mensaje y enviarlo: en cuanto queda reservado.
      const running = step()
      for (let i = 0; i < 500 && (await msg(id)).status !== 'SENDING'; i++);
      await prisma.waSession.update({ where: { tenantId: T }, data: { emergency: true } })
      await running
      // Según el instante exacto salió antes o se canceló; nunca queda a medias ni sale nada más.
      expect(['CANCELLED', 'SENT']).toContain((await msg(id)).status)
      expect((await step()).idle).toMatch(/emergencia/)
    })
    it('la pausa conserva la cola', async () => {
      await customer('a', '8095550101')
      const id = await put('a', 'uno')
      await st.pauseSending(T, 'Pausado por Admin')
      expect((await step()).idle).toBe('Pausado por Admin')
      expect((await msg(id)).status).toBe('QUEUED')
      await st.resumeSending(T)
      expect((await step()).sent).toBe(id)
    })
    it('los excluidos no reciben nada y se cancela lo que tenían en cola', async () => {
      await customer('a', '8095550101')
      const id = await put('a', 'uno')
      expect(await optOut({ tenantId: T, address: '18095550101', customerId: 'a', source: 'MANUAL' })).toBe(1)
      expect((await msg(id)).status).toBe('CANCELLED')
      expect((await q.enqueue({ tenantId: T, kind: 'MANUAL', customerId: 'a', body: 'dos' }, clock)).ok).toBe(false)
      // También si le cambian el teléfono.
      await prisma.customer.update({ where: { id: 'a' }, data: { phone: '8295550000' } })
      expect((await q.enqueue({ tenantId: T, kind: 'MANUAL', customerId: 'a', body: 'dos' }, clock)).ok).toBe(false)
    })
    it('quien escribe BAJA queda excluido, y solo se le contesta en las 24 h siguientes', async () => {
      await customer('a', '8095550101')
      await put('a', 'promo')
      await inbox.saveIncoming(T, { waId: 'IN1', address: '18095550101', fromMe: false, body: 'Baja', at: clock })
      expect(await prisma.waOptOut.findFirst({ where: { tenantId: T } })).toMatchObject({ customerId: 'a', source: 'KEYWORD' })
      expect(await prisma.waMessage.count({ where: { tenantId: T, status: 'QUEUED' } })).toBe(0)
      const c = await prisma.waConversation.findFirstOrThrow({ where: { tenantId: T } })
      expect((await q.enqueue({ tenantId: T, kind: 'REPLY', conversationId: c.id, body: 'Entendido' }, clock)).ok).toBe(true)
      later(25 * 3600)
      expect((await q.enqueue({ tenantId: T, kind: 'REPLY', conversationId: c.id, body: 'Otra' }, clock)).ok).toBe(false)
    })
    it('tras restaurar un respaldo no sale nada hasta reanudar', async () => {
      await customer('a', '8095550101')
      const id = await put('a', 'uno')
      await au.ensureDefaults(T)
      await prisma.waAutomation.updateMany({ where: { tenantId: T }, data: { enabled: true } })
      await prisma.backupState.create({ data: { tenantId: T, pausedAt: clock, reason: 'x' } })
      expect((await step()).idle).toMatch(/restauración/)
      await resetAfterRestore(T)
      expect((await msg(id)).status).toBe('CANCELLED')
      expect(await prisma.waAutomation.count({ where: { tenantId: T, enabled: true } })).toBe(0)
    })
  })

  describe('recepción y estados de entrega', () => {
    it('guarda una vez cada mensaje y lo asocia al cliente', async () => {
      await customer('a', '8095550101')
      const m = { waId: 'IN1', address: '18095550101', fromMe: false, body: 'hola', at: clock }
      expect((await Promise.all([inbox.saveIncoming(T, m), inbox.saveIncoming(T, m), inbox.saveIncoming(T, m)])).filter(Boolean)).toHaveLength(1)
      const c = await prisma.waConversation.findFirstOrThrow({ where: { tenantId: T } })
      expect([c.customerId, c.unread, c.name]).toEqual(['a', 1, 'a Prueba'])
      await inbox.saveIncoming(T, { ...m, waId: 'OUT1', fromMe: true, body: 'desde el móvil' })
      expect(await prisma.waMessage.findFirst({ where: { waId: 'OUT1' } })).toMatchObject({ kind: 'PHONE', status: 'SENT' })
    })
    it('no guarda desconocidos si así se configuró', async () => {
      await prisma.waSettings.update({ where: { tenantId: T }, data: { storeUnknown: false } })
      expect(await inbox.saveIncoming(T, { waId: 'IN1', address: '18095558888', fromMe: false, body: 'hola', at: clock })).toBe(false)
      expect(await prisma.waConversation.count({ where: { tenantId: T } })).toBe(0)
    })
    it('une la conversación anónima cuando se conoce el teléfono', async () => {
      await inbox.saveIncoming(T, { waId: 'IN1', address: 'lid:999', fromMe: false, body: 'hola', at: clock })
      await inbox.saveIncoming(T, { waId: 'IN2', address: '18095550101', lid: 'lid:999', fromMe: false, body: 'otra', at: clock })
      expect(await prisma.waConversation.findMany({ where: { tenantId: T }, select: { address: true, unread: true } })).toEqual([{ address: '18095550101', unread: 2 }])
    })
    it('el estado solo avanza', async () => {
      await customer('a', '8095550101')
      const id = await put('a', 'uno')
      await step()
      const { waId } = await msg(id)
      await inbox.saveReceipt(T, waId!, 'READ')
      await inbox.saveReceipt(T, waId!, 'DELIVERED')
      expect((await msg(id)).status).toBe('READ')
    })
  })

  describe('automatizaciones', () => {
    const day = (n: number) => new Date(Date.UTC(2026, 11, 1 + n))
    const invoice = (id: string, customerId: string, due: number, extra: object = {}) =>
      prisma.invoice.create({ data: { id, number: `F-${id}`, description: 'x', amount: 1500, tenantId: T, customerId, issueDate: day(-1), dueDate: day(due), createdAt: new Date('2026-11-20T00:00:00Z'), ...extra } })
    const enable = async (kind: string, data: object = {}) => {
      await au.ensureDefaults(T)
      const a = await prisma.waAutomation.findFirstOrThrow({ where: { tenantId: T, kind: kind as never } })
      return prisma.waAutomation.update({ where: { id: a.id }, data: { enabled: true, enabledAt: new Date(clock.getTime() - 3600_000), ...data } })
    }
    const bodies = async () => (await prisma.waMessage.findMany({ where: { tenantId: T }, orderBy: { createdAt: 'asc' } })).map((m) => m.body)

    it('todas vienen apagadas y sin activar no hacen nada', async () => {
      await customer('a', '8095550101')
      await invoice('i1', 'a', 3)
      await au.ensureDefaults(T)
      await au.ensureDefaults(T)
      expect(await prisma.waAutomation.count({ where: { tenantId: T } })).toBe(7)
      expect(await prisma.waAutomation.count({ where: { tenantId: T, enabled: true } })).toBe(0)
      expect(await au.runAutomations(T, clock)).toEqual({ queued: 0, skipped: 0 })
    })
    it('recordatorio: solo a quien vence en esos días, una vez y con sus datos', async () => {
      await customer('a', '8095550101')
      await customer('b', '8095550102')
      await invoice('i1', 'a', 3)
      await invoice('i2', 'b', 5)
      await enable('PAYMENT_REMINDER')
      expect((await au.runAutomations(T, clock)).queued).toBe(1)
      expect((await au.runAutomations(T, clock)).queued).toBe(0)
      const [b] = await bodies()
      expect(b).toContain('Hola a,')
      expect(b).toContain('F-i1')
      expect(b).toContain('1,500.00')
      expect(b).not.toMatch(/\{[a-z_]+\}/)
    })
    it('no envía el recordatorio si la pagaron mientras esperaba en la cola', async () => {
      await customer('a', '8095550101')
      await invoice('i1', 'a', 3)
      await enable('PAYMENT_REMINDER')
      await au.runAutomations(T, clock)
      await prisma.invoice.update({ where: { id: 'i1' }, data: { status: 'PAID' } })
      expect((await step()).skipped).toMatch(/ya no está pendiente/)
      expect(sent).toHaveLength(0)
    })
    it('factura pendiente: al emitirse y repetida cada N días', async () => {
      await customer('a', '8095550101')
      await customer('b', '8095550102')
      await invoice('nueva', 'a', 10, { createdAt: clock, issueDate: day(0) })
      await invoice('vieja', 'b', 10, { issueDate: day(-7) })
      await enable('INVOICE_PENDING', { days: 7 })
      expect((await au.runAutomations(T, clock)).queued).toBe(2)
      expect((await au.runAutomations(T, clock)).queued).toBe(0)
    })
    it('aviso de vencimiento el día que vence', async () => {
      await customer('a', '8095550101')
      await invoice('i1', 'a', 0)
      await invoice('i2', 'a', 1)
      await enable('DUE_NOTICE', { days: 0 })
      expect((await au.runAutomations(T, clock)).queued).toBe(1)
    })
    it('confirmación de pago: solo pagos aprobados y posteriores a la activación', async () => {
      await customer('a', '8095550101')
      const pay = (id: string, createdAt: Date, status = 'APPROVED') => prisma.payment.create({ data: { id, tenantId: T, customerId: 'a', amount: 700, createdAt, status: status as never, paidDate: day(0) } })
      await pay('viejo', new Date(clock.getTime() - 2 * 3600_000))
      await pay('nuevo', clock)
      await pay('espera', clock, 'PENDING')
      await enable('PAYMENT_CONFIRMATION')
      expect((await au.runAutomations(T, clock)).queued).toBe(1)
      expect((await bodies())[0]).toContain('700.00')
      // El reporte del cliente se aprueba después.
      await prisma.payment.update({ where: { id: 'espera' }, data: { status: 'APPROVED', amount: 800, reviewedAt: clock } })
      expect((await au.runAutomations(T, clock)).queued).toBe(1)
    })
    it('suspensión y reactivación: hechos nuevos, y se descartan si ya cambiaron', async () => {
      await customer('a', '8095550101', { status: 'SUSPENDED', suspendedAt: clock })
      await customer('viejo', '8095550102', { status: 'SUSPENDED', suspendedAt: new Date(clock.getTime() - 2 * 86_400_000) })
      await enable('SUSPENSION')
      await enable('REACTIVATION')
      expect((await au.runAutomations(T, clock)).queued).toBe(1)
      await prisma.customer.update({ where: { id: 'a' }, data: { status: 'ACTIVE', reconnectedAt: clock } })
      expect((await step()).skipped).toMatch(/ya no está suspendido/)
      expect((await au.runAutomations(T, clock)).queued).toBe(1)
      expect((await step()).sent).toBeTruthy()
      expect(sent[0].body).toContain('reactivado')
    })
    it('personalizada: el día del mes indicado (o el último si el mes es corto)', async () => {
      await customer('a', '8095550101')
      await au.ensureDefaults(T)
      const t = await prisma.waTemplate.create({ data: { tenantId: T, name: 'Mía', body: 'Hola {nombre}' } })
      const a = await prisma.waAutomation.create({ data: { tenantId: T, kind: 'CUSTOM', name: 'Mensual', templateId: t.id, audience: { type: 'active' }, monthDay: 31, enabled: true, enabledAt: clock } })
      expect((await au.runAutomations(T, clock)).queued).toBe(0)
      expect(await au.candidates(a, clock, new Date('2027-02-26T15:00:00Z'))).toHaveLength(0)
      expect(await au.candidates(a, clock, new Date('2027-02-28T15:00:00Z'))).toHaveLength(1)
      await prisma.waAutomation.update({ where: { id: a.id }, data: { monthDay: 1 } })
      expect((await au.runAutomations(T, clock)).queued).toBe(1)
      expect((await au.runAutomations(T, clock)).queued).toBe(0)
    })
    it('mantenimiento: a una zona, con sus datos, y solo si está activa', async () => {
      const zone = await prisma.zone.create({ data: { tenantId: T, name: 'Z', invoiceDay: 1, dueDay: 5, suspendDay: 10 } })
      await customer('a', '8095550101', { zoneId: zone.id })
      await customer('b', '8095550102')
      await au.ensureDefaults(T)
      const f = () => form({ audience: 'zone', zoneId: zone.id, start: '2026-12-10T10:00', end: '2026-12-10T12:00', detail: 'Cambio de fibra.' })
      expect((await actions.sendMaintenance({}, f())).error).toMatch(/Activa primero/)
      await enable('MAINTENANCE')
      expect((await actions.sendMaintenance({}, f())).message).toMatch(/^1 avisos/)
      expect((await bodies())[0]).toContain('Cambio de fibra.')
    })
    it('sin número vinculado no encola nada', async () => {
      await customer('a', '8095550101')
      await invoice('i1', 'a', 3)
      await enable('PAYMENT_REMINDER')
      await prisma.waSession.update({ where: { tenantId: T }, data: { credsEnc: null, phone: null } })
      expect((await au.runAutomations(T, clock)).queued).toBe(0)
    })
    it('al desactivarla se cancela lo que tenía en cola', async () => {
      await customer('a', '8095550101')
      await invoice('i1', 'a', 3)
      const a = await enable('PAYMENT_REMINDER')
      await au.runAutomations(T, clock)
      expect((await actions.toggleAutomation({}, form({ id: a.id }))).message).toMatch(/1 mensajes en cola cancelados/)
      expect((await step()).idle).toBe('Cola vacía')
    })
    it('quien no tiene teléfono se omite sin repetir el intento cada minuto', async () => {
      await customer('sintel', '')
      await invoice('i9', 'sintel', 3)
      await enable('PAYMENT_REMINDER')
      expect((await au.runAutomations(T, clock)).skipped).toBe(1)
      expect((await au.runAutomations(T, clock)).skipped).toBe(0)
    })
  })

  describe('sesión cifrada y propiedad única', () => {
    it('credenciales y claves se guardan cifradas y se recuperan igual', async () => {
      const b = await import('baileys')
      const broken = await loadAuth(T, b, () => true).catch(() => null)
      expect(broken).toBeNull() // "x" no se puede descifrar: no se inventa una sesión nueva
      await prisma.waSession.update({ where: { tenantId: T }, data: { credsEnc: null } })
      const first = await loadAuth(T, b, () => true)
      first.state.creds.me = { id: '18095550000:1@s.whatsapp.net', name: 'SECRETO-VISIBLE' }
      await first.saveCreds()
      await first.state.keys.set({ 'pre-key': { 1: { public: new Uint8Array([1, 2, 3]), private: new Uint8Array([4, 5, 6]) } }, session: { 'x.0': Buffer.from('SECRETO-VISIBLE') } })
      const raw = JSON.stringify([await prisma.waSession.findMany({ where: { tenantId: T } }), await prisma.waKey.findMany({ where: { tenantId: T } })])
      expect(raw).not.toContain('SECRETO-VISIBLE')
      expect(raw).not.toContain(Buffer.from('SECRETO-VISIBLE').toString('base64'))
      expect(raw).not.toContain(Buffer.from(first.state.creds.noiseKey.private).toString('base64'))
      const again = await loadAuth(T, b, () => true)
      expect(Buffer.from(again.state.creds.noiseKey.private).equals(Buffer.from(first.state.creds.noiseKey.private))).toBe(true)
      expect(Buffer.from((await again.state.keys.get('session', ['x.0']))['x.0']).toString()).toBe('SECRETO-VISIBLE')
      await again.state.keys.set({ session: { 'x.0': null } })
      expect(await again.state.keys.get('session', ['x.0'])).toEqual({})
      await wipeAuth(T)
      expect(await prisma.waKey.count({ where: { tenantId: T } })).toBe(0)
    })
    it('quien perdió la sesión no puede escribir en ella', async () => {
      const b = await import('baileys')
      await prisma.waSession.update({ where: { tenantId: T }, data: { credsEnc: null } })
      const lost = await loadAuth(T, b, () => false)
      await expect(async () => lost.state.keys.set({ session: { y: Buffer.from('1') } })).rejects.toThrow(/Otro proceso/)
      await lost.saveCreds()
      expect((await st.getSession(T)).credsEnc).toBeNull()
    })
    it('un solo proceso posee la conexión de cada empresa', async () => {
      const a = new TenantLock(T)
      const b = new TenantLock(T)
      expect([await a.acquire(), await b.acquire(), a.held, b.held]).toEqual([true, false, true, false])
      expect(await a.acquire()).toBe(true) // renovar
      await a.release()
      expect([a.held, await b.acquire()]).toEqual([false, true])
      expect(await new TenantLock(T2).acquire()).toBe(true)
    })
    it('el respaldo no incluye la sesión y sí el resto', async () => {
      const { loadCatalog, moduleOf } = await import('@/lib/backup/catalog')
      const names = (await prisma.$transaction((tx) => loadCatalog(tx))).map((t) => t.name)
      expect(names).not.toContain('whatsapp_sessions')
      expect(names).not.toContain('whatsapp_keys')
      const mine = names.filter((n) => n.startsWith('whatsapp_'))
      expect(mine).toHaveLength(8)
      expect(mine.every((n) => moduleOf(n) === 'WhatsApp')).toBe(true)
    })
  })

  describe('permisos y aislamiento entre empresas', () => {
    it('sin permiso o sin sesión, ninguna acción hace nada', async () => {
      const all = Object.entries(actions).filter(([n]) => !['markRead', 'previewMessage', 'previewAutomation'].includes(n)) as Array<[string, (s: object, f: FormData) => Promise<{ error?: string }>]>
      expect(all.length).toBeGreaterThan(20)
      for (const role of ['BILLING', 'TECHNICIAN']) {
        me.user = { ...me.user, role }
        for (const [name, fn] of all) expect([name, (await fn({}, form({ id: 'x' }))).error]).toEqual([name, 'No tienes permiso para esta acción.'])
        await expect(actions.markRead('x')).rejects.toThrow(/permiso/)
        expect(await actions.previewMessage({ audience: 'all', body: 'x' })).toEqual({ error: 'No tienes permiso para esta acción.' })
      }
      me.user = null as never
      expect((await actions.emergency({}, form({}))).error).toMatch(/Sesión expirada/)
      expect((await st.getSession(T)).emergency).toBe(false)
    })
    it('no se toca nada de otra empresa', async () => {
      await customer('a', '8095550101')
      const id = await put('a', 'uno')
      await au.ensureDefaults(T)
      const a = await prisma.waAutomation.findFirstOrThrow({ where: { tenantId: T } })
      const c = await prisma.waConversation.findFirstOrThrow({ where: { tenantId: T } })
      me.user = { ...me.user, tenantId: T2 }
      await prisma.waSession.create({ data: { tenantId: T2, credsEnc: 'x', phone: '1', status: 'CONNECTED' } })
      expect((await actions.cancelMessage({}, form({ id }))).error).toBeTruthy()
      expect((await actions.toggleAutomation({}, form({ id: a.id }))).error).toBeTruthy()
      expect((await actions.saveTemplate({}, form({ id: a.templateId, name: 'x', body: 'x' }))).error).toBeTruthy()
      expect((await actions.reply({}, form({ id: c.id, body: 'hola' }))).error).toBeTruthy()
      expect((await actions.sendOne({}, form({ customerId: 'a', body: 'hola' }))).error).toBeTruthy()
      expect((await actions.addOptOut({}, form({ customerId: 'a' }))).error).toBeTruthy()
      await actions.clearQueue({}, form({}))
      await actions.emergency({}, form({}))
      expect((await msg(id)).status).toBe('QUEUED')
      expect((await st.getSession(T)).emergency).toBe(false)
    })
    it('vincular exige aceptar la advertencia', async () => {
      process.env.WHATSAPP_ENABLED = 'true'
      await prisma.waSession.update({ where: { tenantId: T }, data: { credsEnc: null, phone: null, wanted: false, status: 'DISCONNECTED' } })
      expect((await actions.connect({}, form({}))).error).toMatch(/advertencia/)
      expect((await actions.relink({}, form({}))).error).toMatch(/advertencia/)
      expect((await actions.connect({}, form({ accept: 'on' }))).ok).toBe(true)
      expect(await st.getSession(T)).toMatchObject({ wanted: true, riskAcceptedBy: 'Admin' })
      expect(await prisma.auditLog.count({ where: { tenantId: T, action: 'whatsapp.connect' } })).toBe(1)
    })
    it('la configuración se valida y se guarda completa', async () => {
      const ok = { minDelaySec: '30', maxDelaySec: '90', randomDelay: 'on', batchSize: '15', batchPauseMin: '12', start: '09:30', end: '18:00', maxPerHour: '40', maxPerDay: '150', replyDelaySec: '4', maxAttempts: '2', retryDelayMin: '7', autoPauseErrors: '3', duplicateHours: '12', expireHours: '24', optOutKeywords: 'BAJA', days: ['1', '3', '5'] }
      expect((await actions.saveSettings({}, form({ ...ok, maxDelaySec: '10' }))).fieldErrors?.maxDelaySec).toBeTruthy()
      expect((await actions.saveSettings({}, form({ ...ok, end: '08:00' }))).fieldErrors?.end).toBeTruthy()
      expect((await actions.saveSettings({}, form({ ...ok, days: [] }))).fieldErrors?.days).toBeTruthy()
      expect((await actions.saveSettings({}, form({ ...ok, minDelaySec: '1' }))).fieldErrors?.minDelaySec).toBeTruthy()
      expect((await actions.saveSettings({}, form(ok))).ok).toBe(true)
      expect(await st.getSettings(T)).toMatchObject({ minDelaySec: 30, maxDelaySec: 90, startMinute: 570, endMinute: 1080, days: [1, 3, 5], maxPerDay: 150, storeUnknown: false })
    })
    it('envío a un grupo: pide confirmación y cuenta los omitidos', async () => {
      await customer('a', '8095550101')
      await customer('b', '')
      await customer('c', '8095550103')
      await optOut({ tenantId: T, address: '18095550103', customerId: 'c', source: 'MANUAL' })
      expect(await actions.previewMessage({ audience: 'all', body: 'Hola {nombre}' })).toMatchObject({ total: 3, noPhone: 1, excluded: 1, ready: 1, sample: { text: 'Hola a' } })
      expect((await actions.sendBulk({}, form({ audience: 'all', body: 'Hola {nombre}' }))).error).toMatch(/Confirma/)
      expect((await actions.sendBulk({}, form({ audience: 'all', body: 'Factura {factura}', confirm: 'on' }))).fieldErrors?.body).toBeTruthy()
      expect((await actions.sendBulk({}, form({ audience: 'all', body: 'Hola {nombre}', confirm: 'on' }))).message).toMatch(/^1 mensajes en cola/)
    })
    it('reintentar un fallido conserva su identificador', async () => {
      await customer('a', '8095550101')
      const id = await put('a', 'uno')
      fail = () => new WaSendError('uncertain', 'x')
      await step()
      const before = (await msg(id)).waId
      expect((await actions.retryMessage({}, form({ id }))).ok).toBe(true)
      expect(await msg(id)).toMatchObject({ status: 'QUEUED', waId: before, attempts: 0 })
    })
  })
})
