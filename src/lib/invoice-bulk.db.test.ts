import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Corrección masiva de facturas contra PostgreSQL real, en una base aparte cuyo nombre contiene "test":
 *   TEST_DATABASE_URL=postgresql://…/wispx_bill_test npm test
 */
const url = process.env.TEST_DATABASE_URL
const enabled = !!url && /\/[^/?]*test[^/?]*(\?|$)/.test(url)
if (enabled) {
  process.env.DATABASE_URL = url
  process.env.NEXTAUTH_SECRET ??= 'x'.repeat(40)
  process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64')
}
const me = vi.hoisted(() => ({ user: null as unknown as { id: string; tenantId: string; role: string; name: string; tenant: { timezone: string; currency: string } } }))
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }))
vi.mock('@/lib/session', async () => {
  const { can } = await import('@/lib/permissions')
  return {
    requireActionUser: async (m: never) => {
      if (!me.user) throw new Error('Sesión expirada.')
      if (!can(me.user.role as never, m)) throw new Error('No tienes permiso para esta acción.')
      return me.user
    },
  }
})

describe.skipIf(!enabled)('Facturas: eliminar y volver a generar', async () => {
  if (!enabled) {
    it('se omite sin TEST_DATABASE_URL', () => undefined)
    return
  }
  const { prisma } = await import('@/lib/prisma')
  const lib = await import('./invoice-bulk')
  const actions = await import('@/app/dashboard/billing/bulk-actions')
  const customers = await import('@/app/dashboard/customers/bulk-actions')
  const au = await import('@/lib/wa/automations')

  const T = 't-bill-test'
  const T2 = 't-bill-test-2'
  const TZ = 'America/Santo_Domingo'
  const tenant = { id: T, timezone: TZ }
  const admin = { id: 'u-bill-test', tenantId: T, role: 'ADMIN', name: 'Admin', tenant: { timezone: TZ, currency: 'DOP' } }
  // 3-dic-2026 00:43 en Santo Domingo: así se crearon las facturas «de diciembre» por error.
  const DEC = new Date('2026-12-03T04:43:00Z')

  const wipe = async () => {
    for (const t of [T, T2]) {
      await prisma.waMessage.deleteMany({ where: { tenantId: t } })
      await prisma.waConversation.deleteMany({ where: { tenantId: t } })
      await prisma.waAutomation.deleteMany({ where: { tenantId: t } })
      await prisma.waTemplate.deleteMany({ where: { tenantId: t } })
      await prisma.payment.deleteMany({ where: { tenantId: t } })
      await prisma.paymentPromise.deleteMany({ where: { tenantId: t } })
      await prisma.networkAction.deleteMany({ where: { tenantId: t } })
      await prisma.invoice.deleteMany({ where: { tenantId: t } })
      await prisma.service.deleteMany({ where: { tenantId: t } })
      await prisma.customer.deleteMany({ where: { tenantId: t } })
      await prisma.plan.deleteMany({ where: { tenantId: t } })
      await prisma.zone.deleteMany({ where: { tenantId: t } })
      await prisma.auditLog.deleteMany({ where: { tenantId: t } })
      await prisma.user.deleteMany({ where: { tenantId: t } })
    }
  }

  let n = 0
  const customer = async (name: string, t = T) => {
    const c = await prisma.customer.create({ data: { tenantId: t, firstName: name, lastName: 'Prueba', phone: `80955500${String(++n).padStart(2, '0')}`, status: 'ACTIVE', zoneId: t === T ? 'z-bill' : null } })
    await prisma.service.create({ data: { tenantId: t, customerId: c.id, planId: t === T ? 'p-bill' : 'p-bill-2', mode: 'STATIC_IP', ipAddress: `10.88.${t === T ? 0 : 1}.${n}` } })
    return c
  }
  const invoice = async (customerId: string, opts: { amount?: number; at?: Date; t?: string; status?: 'PENDING' | 'CANCELLED' } = {}) =>
    prisma.invoice.create({
      data: {
        tenantId: opts.t ?? T,
        customerId,
        number: `F-${++n}`,
        description: 'Servicio de internet diciembre de 2026',
        amount: opts.amount ?? 1000,
        dueDate: new Date('2026-12-08T00:00:00Z'),
        issueDate: opts.at ?? DEC,
        status: opts.status ?? 'PENDING',
      },
    })
  const pay = async (invoiceId: string, customerId: string, amount: number, status: 'APPROVED' | 'PENDING' = 'APPROVED') => {
    await prisma.payment.create({ data: { tenantId: T, invoiceId, customerId, amount, paidDate: DEC, status } })
    if (status === 'APPROVED' && amount >= 1000) await prisma.invoice.update({ where: { id: invoiceId }, data: { status: 'PAID', paidDate: DEC } })
  }
  const opts = (o: Partial<import('./invoice-bulk').RegenerateOptions> = {}) => ({
    month: '2026-11',
    dueDate: '2026-12-05',
    suspendDate: null,
    amount: 'same' as const,
    deleteSelected: true,
    moveWithPayments: true,
    notify: false,
    ...o,
  })
  const counts = async () => ({
    customers: await prisma.customer.count({ where: { tenantId: T } }),
    services: await prisma.service.count({ where: { tenantId: T } }),
    payments: await prisma.payment.count({ where: { tenantId: T } }),
    paymentSum: Number((await prisma.payment.aggregate({ where: { tenantId: T }, _sum: { amount: true } }))._sum.amount ?? 0),
  })

  beforeEach(async () => {
    await wipe()
    for (const [id, name] of [
      [T, 'Empresa prueba'],
      [T2, 'Otra empresa'],
    ])
      await prisma.tenant.upsert({ where: { id }, update: { timezone: TZ }, create: { id, name, timezone: TZ, currency: 'DOP' } })
    await prisma.user.create({ data: { id: admin.id, tenantId: T, email: 'bill-test@example.invalid', password: 'x', name: 'Admin', role: 'ADMIN' } })
    await prisma.zone.create({ data: { id: 'z-bill', tenantId: T, name: 'Zona 30', invoiceDay: 30, dueDay: 30, suspendDay: 5 } })
    await prisma.plan.create({ data: { id: 'p-bill', tenantId: T, name: 'Plan 10', kind: 'SIMPLE_QUEUE', upload: 10, download: 10, price: 1200 } })
    await prisma.plan.create({ data: { id: 'p-bill-2', tenantId: T2, name: 'Plan 10', kind: 'SIMPLE_QUEUE', upload: 10, download: 10, price: 1200 } })
    me.user = admin
  })
  afterAll(async () => {
    await wipe()
    await prisma.tenant.deleteMany({ where: { id: { in: [T, T2] } } })
    await prisma.$disconnect()
  })

  it('el mes de una factura usa la hora local: 30-nov 23:00 en Santo Domingo es noviembre', async () => {
    const c = await customer('Mes')
    const nov = await invoice(c.id, { at: new Date('2026-12-01T03:00:00Z') })
    const dec = await invoice(c.id)
    const inMonth = async (ym: string) => (await prisma.invoice.findMany({ where: { tenantId: T, ...lib.invoiceMonthWhere(ym, TZ) } })).map((i) => i.id)
    expect(await inMonth('2026-11')).toEqual([nov.id])
    expect(await inMonth('2026-12')).toEqual([dec.id])
    expect((await lib.invoiceMonths(tenant)).map((m) => [m.ym, m.count])).toEqual([
      ['2026-12', 1],
      ['2026-11', 1],
    ])
  })

  it('eliminar: solo las que no tienen pagos; avisa de pagadas y parcialmente pagadas; no toca nada más', async () => {
    const [a, b, c, d, e] = [await customer('Pendiente'), await customer('Pagada'), await customer('Parcial'), await customer('Reporte'), await customer('Anulada')]
    const ia = await invoice(a.id)
    const ib = await invoice(b.id)
    await pay(ib.id, b.id, 1000)
    const ic = await invoice(c.id)
    await pay(ic.id, c.id, 400)
    const id = await invoice(d.id)
    await pay(id.id, d.id, 1000, 'PENDING') // reporte del cliente sin revisar
    const ie = await invoice(e.id, { status: 'CANCELLED' })
    // Aviso de WhatsApp en cola sobre la factura pendiente.
    const conv = await prisma.waConversation.create({ data: { tenantId: T, address: '18095550001', customerId: a.id } })
    const msg = await prisma.waMessage.create({ data: { tenantId: T, conversationId: conv.id, customerId: a.id, kind: 'AUTOMATION', status: 'QUEUED', body: 'x', refId: ia.id } })
    const before = await counts()

    const target = { ids: [ia.id, ib.id, ic.id, id.id, ie.id] }
    expect(await lib.previewDelete(tenant, target)).toMatchObject({ selected: 5, deletable: 2, withPayments: 3, queuedNotices: 1 })
    const r = await actions.bulkDeleteInvoices(target)
    expect(r).toMatchObject({ ok: true, deleted: 2, keptWithPayments: 3, notices: 1 })
    expect(await prisma.invoice.findMany({ where: { tenantId: T }, select: { id: true }, orderBy: { number: 'asc' } })).toHaveLength(3)
    expect(await prisma.invoice.count({ where: { id: { in: [ia.id, ie.id] } } })).toBe(0)
    expect(await counts()).toEqual(before) // clientes, servicios y pagos intactos
    expect((await prisma.waMessage.findUniqueOrThrow({ where: { id: msg.id } })).status).toBe('CANCELLED')
    const log = await prisma.auditLog.findFirstOrThrow({ where: { tenantId: T, action: 'invoice.bulk_delete' } })
    expect(log.details).toMatchObject({ deleted: 2, selected: 5 })
  })

  it('caso real: diciembre por error → se borran, las pagadas pasan a noviembre y se genera noviembre sin duplicar', async () => {
    const dup = await customer('Duplicada') // dos facturas de diciembre
    const paid = await customer('Pagada')
    const partial = await customer('Parcial')
    const plain = await customer('Normal')
    const d1 = await invoice(dup.id)
    const d2 = await invoice(dup.id)
    const p1 = await invoice(paid.id)
    await pay(p1.id, paid.id, 1000)
    const q1 = await invoice(partial.id)
    await pay(q1.id, partial.id, 300)
    const n1 = await invoice(plain.id, { amount: 1500 })
    // Factura de diciembre de otra empresa: nunca debe tocarse.
    const other = await customer('Ajena', T2)
    const o1 = await invoice(other.id, { t: T2 })
    const before = await counts()

    const target = { filter: 'month=2026-12' }
    const preview = await actions.previewBulkRegenerate(target, opts())
    expect(preview).toMatchObject({ ok: true, selected: 5, customers: 4, delete: 3, move: 2, create: 2, createAmount: 2500, month: 'noviembre de 2026' })

    const r = await actions.bulkRegenerateInvoices(target, opts())
    expect(r).toMatchObject({ ok: true, deleted: 3, moved: 2, created: 2, createdAmount: 2500, month: 'noviembre de 2026' })

    const all = await prisma.invoice.findMany({ where: { tenantId: T }, include: { payments: true }, orderBy: { createdAt: 'asc' } })
    // Ya no queda ninguna de diciembre.
    expect(await prisma.invoice.count({ where: { tenantId: T, ...lib.invoiceMonthWhere('2026-12', TZ) } })).toBe(0)
    // Una sola factura de noviembre por cliente.
    const byCustomer = new Map<string, number>()
    for (const i of all) byCustomer.set(i.customerId, (byCustomer.get(i.customerId) ?? 0) + 1)
    expect([...byCustomer.values()]).toEqual([1, 1, 1, 1])
    for (const i of all) {
      expect(i.periodStart?.toISOString()).toBe('2026-11-01T00:00:00.000Z')
      expect(i.periodEnd?.toISOString()).toBe('2026-12-01T00:00:00.000Z')
      expect(i.dueDate.toISOString()).toBe('2026-12-05T00:00:00.000Z')
      expect(i.description).toBe('Servicio de internet noviembre de 2026')
    }
    // Las que tenían pagos son las mismas facturas, con su número, monto y pagos.
    const movedPaid = all.find((i) => i.id === p1.id)!
    expect([movedPaid.number, Number(movedPaid.amount), movedPaid.status, movedPaid.payments.length]).toEqual([p1.number, 1000, 'PAID', 1])
    const movedPartial = all.find((i) => i.id === q1.id)!
    expect([Number(movedPartial.amount), movedPartial.payments.map((p) => Number(p.amount))]).toEqual([1000, [300]])
    // Las nuevas: mismo monto que la de diciembre, sin aviso de WhatsApp como «nueva», ligadas a su servicio.
    const fresh = all.filter((i) => ![p1.id, q1.id].includes(i.id))
    expect(fresh.map((i) => [i.customerId, Number(i.amount), i.silent, !!i.serviceId]).sort()).toEqual(
      [
        [dup.id, 1000, true, true],
        [plain.id, 1500, true, true],
      ].sort()
    )
    expect(await prisma.invoice.count({ where: { id: { in: [d1.id, d2.id, n1.id] } } })).toBe(0)
    expect(await counts()).toEqual(before)
    expect(await prisma.invoice.findUnique({ where: { id: o1.id } })).not.toBeNull()

    // Repetirlo no duplica nada.
    const again = await lib.previewRegenerate(tenant, { filter: 'month=2026-11' }, opts({ deleteSelected: false, moveWithPayments: false }))
    expect(again).toMatchObject({ create: 0, delete: 0, move: 0, skipped: 4 })
    const log = await prisma.auditLog.findFirstOrThrow({ where: { tenantId: T, action: 'invoice.bulk_regenerate' } })
    expect(log.details).toMatchObject({ month: '2026-11', deleted: 3, moved: 2, created: 2 })
  })

  it('sin pasar las pagadas: no se les crea otra factura (no se cobra dos veces)', async () => {
    const paid = await customer('Pagada')
    const p1 = await invoice(paid.id)
    await pay(p1.id, paid.id, 1000)
    const r = await lib.previewRegenerate(tenant, { ids: [p1.id] }, opts({ moveWithPayments: false }))
    expect(r).toMatchObject({ create: 0, delete: 0, move: 0, withPaymentsKept: 1, skipped: 1 })
    expect(r.skippedSample[0]).toMatch(/ya tiene pagos/)
  })

  it('anuladas y pagadas con duplicado: nunca se cobra dos veces', async () => {
    const anulada = await customer('Anulada')
    const a1 = await invoice(anulada.id, { status: 'CANCELLED' })
    const mixto = await customer('Mixto') // una pagada que se queda y otra duplicada sin pagar
    const m1 = await invoice(mixto.id)
    await pay(m1.id, mixto.id, 1000)
    const m2 = await invoice(mixto.id)
    const r = await lib.regenerateInvoices(admin, tenant, { ids: [a1.id, m1.id, m2.id] }, opts({ moveWithPayments: false }))
    expect(r).toMatchObject({ deleted: 2, moved: 0, created: 0, skippedCount: 2 })
    expect(r.skipped.join(' ')).toMatch(/anulada/)
    expect(r.skipped.join(' ')).toMatch(/ya tiene pagos/)
    expect((await prisma.invoice.findMany({ where: { tenantId: T } })).map((i) => i.id)).toEqual([m1.id])
  })

  it('un cliente, con el precio de su plan y fecha de corte; y sin eliminar la elegida no se duplica', async () => {
    const c = await customer('Uno')
    const i = await invoice(c.id, { amount: 999 })
    expect(await lib.previewRegenerate(tenant, { ids: [i.id] }, opts({ deleteSelected: false }))).toMatchObject({ create: 0, skipped: 1 })
    const r = await lib.regenerateInvoices(admin, tenant, { ids: [i.id] }, opts({ amount: 'plan', suspendDate: '2026-12-10', notify: true }))
    expect(r).toMatchObject({ deleted: 1, created: 1, createdAmount: 1200 })
    const inv = await prisma.invoice.findFirstOrThrow({ where: { tenantId: T } })
    expect([Number(inv.amount), inv.suspendDate?.toISOString(), inv.silent]).toEqual([1200, '2026-12-10T00:00:00.000Z', false])
  })

  it('valida fechas y permisos', async () => {
    const c = await customer('Val')
    const i = await invoice(c.id)
    expect(await actions.previewBulkRegenerate({ ids: [i.id] }, opts({ dueDate: '2026-10-30' }))).toMatchObject({ error: expect.stringMatching(/anterior al mes/) })
    expect(await actions.previewBulkRegenerate({ ids: [i.id] }, opts({ suspendDate: '2026-12-01' }))).toMatchObject({ error: expect.stringMatching(/corte/) })
    expect(await actions.previewBulkRegenerate({ ids: [i.id] }, opts({ month: '2026-13' }))).toMatchObject({ error: expect.any(String) })
    me.user = { ...admin, role: 'TECHNICIAN' }
    expect(await actions.bulkDeleteInvoices({ ids: [i.id] })).toMatchObject({ error: expect.stringMatching(/permiso/) })
    me.user = { ...admin, tenantId: T2 }
    expect(await actions.bulkDeleteInvoices({ ids: [i.id] })).toMatchObject({ error: expect.stringMatching(/existe ya/) })
    expect(await prisma.invoice.count({ where: { id: i.id } })).toBe(1)
  })

  it('todos los clientes: con el filtro del mes se eligen todas las facturas, de todas las páginas', async () => {
    const ids: string[] = []
    for (let k = 0; k < 40; k++) ids.push((await invoice((await customer(`C${k}`)).id)).id)
    const r = await lib.regenerateInvoices(admin, tenant, { filter: 'month=2026-12' }, opts())
    expect(r).toMatchObject({ deleted: 40, created: 40, skippedCount: 0 })
    expect(await prisma.invoice.count({ where: { tenantId: T, periodStart: new Date('2026-11-01T00:00:00Z') } })).toBe(40)
  })

  it('la automatización «Factura pendiente» no avisa de las regeneradas sin aviso', async () => {
    const c = await customer('Aviso')
    const i = await invoice(c.id)
    const since = new Date(Date.now() - 60_000)
    await lib.regenerateInvoices(admin, tenant, { ids: [i.id] }, opts())
    const a = { id: 'x', kind: 'INVOICE_PENDING' as const, days: 0, audience: null, monthDay: null, onDate: null, tenantId: T }
    expect(await au.candidates(a, since)).toHaveLength(0)
    const c2 = await customer('Aviso2')
    const i2 = await invoice(c2.id)
    await lib.regenerateInvoices(admin, tenant, { ids: [i2.id] }, opts({ notify: true }))
    expect((await au.candidates(a, since)).map((x) => x.customerId)).toEqual([c2.id])
  })

  it('«Generar factura» de Clientes guarda el mes y no factura dos veces el mismo mes', async () => {
    const c = await customer('Lista')
    const input = { month: '2026-11', description: 'Servicio de internet noviembre de 2026', dueDate: '2026-12-05', mode: 'plan' as const }
    expect(await customers.bulkInvoice({ ids: [c.id] }, input)).toMatchObject({ ok: true, message: expect.stringMatching(/^1 factura/) })
    const again = await customers.bulkInvoice({ ids: [c.id] }, input)
    expect(again.message).toMatch(/^0 factura.*ya tenían factura de noviembre de 2026/)
    const inv = await prisma.invoice.findFirstOrThrow({ where: { tenantId: T } })
    expect(inv.periodStart?.toISOString()).toBe('2026-11-01T00:00:00.000Z')
    expect(await customers.bulkInvoice({ ids: [c.id] }, { ...input, month: '' })).toMatchObject({ ok: false })
  })

  describe('fechas de corte', () => {
    const ymd = (d: Date) => d.toISOString().slice(0, 10)
    const yesterday = ymd(new Date(Date.now() - 2 * 86_400_000))
    const later = ymd(new Date(Date.now() + 10 * 86_400_000))

    it('según la zona: Zona 30 corta el día 5; una pagada no se toca; vencida con nuevo límite vuelve a pendiente', async () => {
      const a = await customer('Corte')
      const b = await customer('Pagada')
      const ia = await invoice(a.id)
      await prisma.invoice.update({ where: { id: ia.id }, data: { status: 'OVERDUE', dueDate: new Date('2026-11-30T00:00:00Z') } })
      const ib = await invoice(b.id)
      await pay(ib.id, b.id, 1000)
      const target = { ids: [ia.id, ib.id] }
      const opts = { dueDate: later, suspend: 'zone' as const }
      const p = await lib.previewDates(tenant, target, opts)
      expect(p).toMatchObject({ selected: 2, change: 1, excluded: 1, withCut: 1, immediateCuts: 0 })
      await lib.changeDates(admin, tenant, target, opts, { acceptImmediateCuts: false })
      const after = await prisma.invoice.findUniqueOrThrow({ where: { id: ia.id } })
      // Zona 30 (corte día 5): primer día 5 en o después del nuevo límite.
      const due = new Date(`${later}T00:00:00Z`)
      const expected = due.getUTCDate() <= 5 ? new Date(Date.UTC(due.getUTCFullYear(), due.getUTCMonth(), 5)) : new Date(Date.UTC(due.getUTCFullYear(), due.getUTCMonth() + 1, 5))
      expect([ymd(after.dueDate), after.suspendDate && ymd(after.suspendDate), after.status]).toEqual([later, ymd(expected), 'PENDING'])
      expect((await prisma.invoice.findUniqueOrThrow({ where: { id: ib.id } })).suspendDate).toBeNull()
      expect(await prisma.auditLog.count({ where: { tenantId: T, action: 'invoice.bulk_dates' } })).toBe(1)
    })

    it('si cortaría enseguida, avisa con los nombres y exige confirmarlo', async () => {
      const a = await customer('Moroso')
      const ia = await invoice(a.id)
      const opts = { dueDate: yesterday, suspend: 'date' as const, suspendDate: yesterday }
      const p = await lib.previewDates(tenant, { ids: [ia.id] }, opts)
      expect(p).toMatchObject({ immediateCuts: 1, immediateSample: ['Moroso Prueba'] })
      expect(await actions.bulkChangeDates({ ids: [ia.id] }, opts, false)).toMatchObject({ error: expect.stringMatching(/cortaría enseguida a 1/) })
      expect((await prisma.invoice.findUniqueOrThrow({ where: { id: ia.id } })).suspendDate).toBeNull()
      expect(await actions.bulkChangeDates({ ids: [ia.id] }, opts, true)).toMatchObject({ ok: true, changed: 1, immediateCuts: 1 })
      // Con promesa de pago vigente o exento, no cuenta como corte inmediato.
      await prisma.customer.update({ where: { id: a.id }, data: { suspendExempt: true } })
      expect((await lib.previewDates(tenant, { ids: [ia.id] }, opts)).immediateCuts).toBe(0)
    })

    it('quitar el corte y validar fechas', async () => {
      const a = await customer('Sin')
      const ia = await invoice(a.id)
      await lib.changeDates(admin, tenant, { ids: [ia.id] }, { suspend: 'date', suspendDate: later }, { acceptImmediateCuts: false })
      await lib.changeDates(admin, tenant, { ids: [ia.id] }, { suspend: 'none' }, { acceptImmediateCuts: false })
      expect((await prisma.invoice.findUniqueOrThrow({ where: { id: ia.id } })).suspendDate).toBeNull()
      expect(await actions.previewBulkDates({ ids: [ia.id] }, { suspend: 'keep' })).toMatchObject({ error: expect.stringMatching(/nada que cambiar/) })
      expect(await actions.previewBulkDates({ ids: [ia.id] }, { dueDate: later, suspend: 'date', suspendDate: yesterday })).toMatchObject({ error: expect.stringMatching(/anterior/) })
    })

    it('volver a generar y «Generar factura» ponen el corte de la zona por defecto', async () => {
      const a = await customer('Regen')
      const ia = await invoice(a.id)
      await lib.regenerateInvoices(admin, tenant, { ids: [ia.id] }, opts({ suspendMode: 'zone' }))
      const r = await prisma.invoice.findFirstOrThrow({ where: { tenantId: T, customerId: a.id } })
      expect(r.suspendDate?.toISOString()).toBe('2026-12-05T00:00:00.000Z') // Zona 30, límite 5-dic → corte 5-dic
      const b = await customer('Lista2')
      await customers.bulkInvoice({ ids: [b.id] }, { month: '2026-11', description: 'x', dueDate: '2026-12-05', mode: 'plan' })
      expect((await prisma.invoice.findFirstOrThrow({ where: { customerId: b.id } })).suspendDate?.toISOString()).toBe('2026-12-05T00:00:00.000Z')
      const c = await customer('SinCorte')
      await customers.bulkInvoice({ ids: [c.id] }, { month: '2026-11', description: 'x', dueDate: '2026-12-05', mode: 'plan', suspend: 'none' })
      expect((await prisma.invoice.findFirstOrThrow({ where: { customerId: c.id } })).suspendDate).toBeNull()
    })
  })

  it('promesa incumplida: el corte espera a la hora de corte de la zona del día siguiente', async () => {
    const net = await import('@/lib/zones/network')
    await prisma.zone.update({ where: { id: 'z-bill' }, data: { suspendHour: 13, autoSuspend: true } })
    const c = await customer('Promesa')
    const inv = await invoice(c.id)
    await prisma.invoice.update({ where: { id: inv.id }, data: { suspendDate: new Date('2026-12-05T00:00:00Z'), dueDate: new Date('2026-12-05T00:00:00Z') } })
    await prisma.paymentPromise.create({ data: { tenantId: T, customerId: c.id, promisedDate: new Date('2026-12-10T00:00:00Z'), status: 'BROKEN', amount: 1000 } })
    const at = (local: string) => new Date(`${local}-04:00`) // hora de Santo Domingo
    expect((await net.runSuspensions(T, at('2026-12-11T00:30:00'))).suspended).toBe(0)
    expect((await net.runSuspensions(T, at('2026-12-11T12:59:00'))).suspended).toBe(0)
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('ACTIVE')
    expect((await net.runSuspensions(T, at('2026-12-11T13:00:00'))).suspended).toBe(1)
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('SUSPENDED')
  })
})
