import http from 'http'
import type { AddressInfo } from 'net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Telegram + WhatsApp contra PostgreSQL real (base aparte con "test" en el nombre) y una Bot API simulada
 * que responde como la oficial (mismos métodos, formato y códigos de error). Nunca se conecta a Telegram ni a WhatsApp.
 *   TEST_DATABASE_URL=postgresql://…/wispx_tg_test npm test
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
      if (!me.user) throw new Error('Sesión expirada.')
      if (!can(me.user.role as never, m)) throw new Error('No tienes permiso para esta acción.')
      return me.user
    },
  }
})

const TOKEN = '123456789:AAHfakeTokenForTestsOnly_abcdefghijklmno'

/** Bot API simulada: guarda lo enviado y permite programar errores y actualizaciones. */
function fakeTelegram() {
  const state = {
    sent: [] as Array<{ chat_id: string; text: string; parse_mode?: string }>,
    updates: [] as Array<{ update_id: number; message: { message_id: number; chat: { id: number; type: string }; from: { id: number; is_bot: boolean; first_name: string; username?: string }; text: string; date: number } }>,
    next: [] as Array<{ code: number; description: string; retry_after?: number }>,
    tokenOk: true,
    offsets: [] as number[],
  }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? '')
      const body = raw ? JSON.parse(raw) : {}
      const reply = (code: number, payload: object) => {
        res.writeHead(code, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      if (!m || m[1] !== TOKEN || !state.tokenOk) return reply(401, { ok: false, error_code: 401, description: 'Unauthorized' })
      const method = m[2]
      if (method === 'getMe') return reply(200, { ok: true, result: { id: 123456789, is_bot: true, first_name: 'ISP Avisos', username: 'isp_avisos_bot' } })
      if (method === 'deleteWebhook') return reply(200, { ok: true, result: true })
      if (method === 'getUpdates') {
        state.offsets.push(body.offset)
        const out = state.updates.filter((u) => u.update_id >= body.offset)
        return reply(200, { ok: true, result: out })
      }
      if (method === 'sendMessage') {
        const err = state.next.shift()
        if (err) return reply(err.code, { ok: false, error_code: err.code, description: err.description, ...(err.retry_after ? { parameters: { retry_after: err.retry_after } } : {}) })
        state.sent.push({ chat_id: String(body.chat_id), text: body.text, parse_mode: body.parse_mode })
        return reply(200, { ok: true, result: { message_id: state.sent.length, chat: { id: Number(body.chat_id), type: 'private' }, date: 0, text: body.text } })
      }
      reply(404, { ok: false, error_code: 404, description: 'Not Found' })
    })
  })
  return { server, state }
}

describe.skipIf(!enabled)('Telegram y envío alternativo', async () => {
  if (!enabled) {
    it('se omite sin TEST_DATABASE_URL', () => undefined)
    return
  }
  const { prisma } = await import('@/lib/prisma')
  const { decrypt } = await import('@/lib/crypto')
  const q = await import('@/lib/wa/queue')
  const bot = await import('./bot')
  const sender = await import('./sender')
  const { telegramCycle } = await import('./engine')
  const au = await import('@/lib/wa/automations')
  const tgActions = await import('@/app/dashboard/whatsapp/tg-actions')
  const { toTelegramHtml } = await import('./format')
  const { WaSendError } = await import('@/lib/wa/rules')
  const account = await import('./account')

  // Doble de la cuenta personal: teléfonos con Telegram, envíos hechos y errores programados (como los de Telegram).
  const acc = { users: new Map<string, string>(), sent: [] as Array<{ userId: string; html: string }>, resolves: 0, next: [] as Error[] }
  const rpc = (errorMessage: string, seconds?: number) => Object.assign(new Error(errorMessage), { errorMessage, seconds })
  account.setAccountFactory(async (tenantId) => {
    const a = await prisma.telegramAccount.findUnique({ where: { tenantId } })
    if (a?.status !== 'CONNECTED') return null
    return {
      async resolve(phone: string) {
        acc.resolves++
        const id = acc.users.get(phone)
        return id ? { userId: id, accessHash: `h${id}` } : null
      },
      async send(peer: { userId: string }, html: string) {
        const e = acc.next.shift()
        if (e) throw e
        acc.sent.push({ userId: peer.userId, html })
        return String(acc.sent.length)
      },
      async close() {},
    }
  })
  const connectAccount = () =>
    prisma.telegramAccount.upsert({
      where: { tenantId: T },
      update: { status: 'CONNECTED', floodUntil: null, nextSendAt: null },
      create: { tenantId: T, apiId: 1, apiHashEnc: 'x', phone: '18090000001', sessionEnc: 'x', status: 'CONNECTED' },
    })

  const T = 't-tg-test'
  const NOON = new Date('2026-12-01T15:00:00Z') // martes 11:00 en Santo Domingo: dentro del horario
  const admin = { id: 'u-tg-test', tenantId: T, role: 'ADMIN', name: 'Admin', tenant: { timezone: 'America/Santo_Domingo' } }
  const fake = fakeTelegram()
  let waSent: string[] = []
  let waFail: null | (() => Error) = null
  const transport = {
    async send(m: { address: string; body: string }) {
      if (waFail) throw waFail()
      waSent.push(`${m.address}:${m.body}`)
    },
  }
  let clock = NOON
  const waStep = () => q.processNext(T, transport, { now: () => clock, rand: () => 0 })
  let update = 1000
  const userWrites = (chatId: number, text: string, username = 'cliente_tg') =>
    fake.state.updates.push({ update_id: update++, message: { message_id: update, chat: { id: chatId, type: 'private' }, from: { id: chatId, is_bot: false, first_name: 'Ana', username }, text, date: 0 } })
  const customer = (id: string, phone: string) => prisma.customer.create({ data: { id, tenantId: T, firstName: id, lastName: 'Prueba', phone, status: 'ACTIVE' } })
  const link = async (customerId: string, chatId: number) => {
    const { code } = await bot.linkCode(T, customerId)
    userWrites(chatId, `/start ${code}`)
    await bot.pollBot(T)
  }
  const put = async (customerId: string, body: string) => {
    const r = await q.enqueue({ tenantId: T, kind: 'MANUAL', customerId, body }, clock)
    if (!r.ok) throw new Error(r.reason)
    return r.id
  }
  const msg = (id: string) => prisma.waMessage.findUniqueOrThrow({ where: { id } })
  const history = async (id: string) => (await prisma.messageAttempt.findMany({ where: { messageId: id }, orderBy: { at: 'asc' } })).map((a) => `${a.channel}:${a.outcome}`)
  const settings = (data: object) => prisma.waSettings.update({ where: { tenantId: T }, data })

  async function wipe() {
    const w = { where: { tenantId: T } }
    await prisma.messageAttempt.deleteMany(w)
    await prisma.waMessage.deleteMany(w)
    await prisma.waConversation.deleteMany(w)
    await prisma.waOptOut.deleteMany(w)
    await prisma.waEvent.deleteMany(w)
    await prisma.waAutomation.deleteMany(w)
    await prisma.waTemplate.deleteMany(w)
    await prisma.waSettings.deleteMany(w)
    await prisma.waSession.deleteMany(w)
    await prisma.telegramLinkCode.deleteMany(w)
    await prisma.telegramPeer.deleteMany(w)
    await prisma.telegramAccount.deleteMany(w)
    await prisma.telegramLink.deleteMany(w)
    await prisma.telegramBot.deleteMany(w)
    await prisma.payment.deleteMany(w)
    await prisma.invoice.deleteMany(w)
    await prisma.customer.deleteMany(w)
    await prisma.auditLog.deleteMany(w)
    await prisma.jobLock.deleteMany({ where: { name: { contains: T } } })
  }

  beforeAll(async () => {
    await new Promise<void>((r) => fake.server.listen(0, '127.0.0.1', r))
    process.env.TELEGRAM_API_BASE = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`
    await prisma.tenant.upsert({ where: { id: T }, update: {}, create: { id: T, name: 'Empresa TG', country: 'DO', currency: 'DOP', timezone: 'America/Santo_Domingo' } })
    await prisma.user.upsert({ where: { id: admin.id }, update: {}, create: { id: admin.id, tenantId: T, name: 'Admin', email: 'tg-test@example.invalid', password: 'x', role: 'ADMIN' } })
  })
  beforeEach(async () => {
    await wipe()
    Object.assign(fake.state, { sent: [], updates: [], next: [], tokenOk: true, offsets: [] })
    Object.assign(acc, { users: new Map(), sent: [], resolves: 0, next: [] })
    waSent = []
    waFail = null
    clock = NOON
    me.user = admin
    await prisma.waSession.create({ data: { tenantId: T, status: 'CONNECTED', wanted: true, credsEnc: 'x', phone: '18090000000' } })
    await prisma.waSettings.create({ data: { tenantId: T, minDelaySec: 1, maxDelaySec: 1, batchSize: 50, maxAttempts: 2, retryDelayMin: 1 } })
    await bot.connectBot(admin, TOKEN)
  })
  afterAll(async () => {
    await wipe()
    await prisma.user.deleteMany({ where: { tenantId: T } })
    await prisma.tenant.deleteMany({ where: { id: T } })
    await prisma.$disconnect()
    fake.server.close()
  })

  describe('conexión del bot', () => {
    it('comprueba el token con Telegram, lo guarda cifrado y nunca lo muestra en los errores', async () => {
      const b = await prisma.telegramBot.findUniqueOrThrow({ where: { tenantId: T } })
      expect([b.username, b.status, decrypt(b.tokenEnc)]).toEqual(['isp_avisos_bot', 'CONNECTED', TOKEN])
      expect(b.tokenEnc).not.toContain(TOKEN)
      expect(await tgActions.connectTelegram({}, Object.assign(new FormData(), {}) as FormData)).toMatchObject({ error: expect.any(String) })
      const f = new FormData()
      f.set('token', 'no-es-un-token')
      expect((await tgActions.connectTelegram({}, f)).error).toMatch(/formato/)
      fake.state.tokenOk = false
      f.set('token', TOKEN)
      const r = await tgActions.connectTelegram({}, f)
      expect(r.error).toMatch(/no es válido/)
      expect(JSON.stringify(r)).not.toContain(TOKEN)
    })
    it('desconectar detiene lecturas y envíos; reconectar los reanuda', async () => {
      const f = new FormData()
      f.set('cmd', 'disconnect')
      await tgActions.telegramCommand({}, f)
      expect(await bot.pollBot(T)).toEqual({ handled: 0 })
      expect((await sender.processTelegram(T, NOON)).idle).toMatch(/no está conectado/)
      f.set('cmd', 'reconnect')
      expect(await tgActions.telegramCommand({}, f)).toMatchObject({ ok: true })
      expect((await prisma.telegramBot.findUniqueOrThrow({ where: { tenantId: T } })).status).toBe('CONNECTED')
    })
  })

  describe('vinculación de clientes', () => {
    it('/start con el código vincula el chat (cifrado), responde y el código no se puede reusar', async () => {
      await customer('ana', '8095550101')
      const { code, url } = await bot.linkCode(T, 'ana')
      expect(url).toBe(`https://t.me/isp_avisos_bot?start=${code}`)
      userWrites(5550001, `/start ${code}`)
      expect((await bot.pollBot(T)).handled).toBe(1)
      const l = await prisma.telegramLink.findUniqueOrThrow({ where: { customerId: 'ana' } })
      expect([l.active, l.username, decrypt(l.chatIdEnc)]).toEqual([true, 'cliente_tg', '5550001'])
      expect(l.chatIdEnc).not.toContain('5550001')
      expect(fake.state.sent.at(-1)).toMatchObject({ chat_id: '5550001', text: expect.stringMatching(/^Listo, ana/) })
      // El mismo código otra vez, desde otro chat: no vincula.
      userWrites(5550002, `/start ${code}`)
      await bot.pollBot(T)
      expect(fake.state.sent.at(-1)!.text).toMatch(/ya se usó/)
      expect(decrypt((await prisma.telegramLink.findUniqueOrThrow({ where: { customerId: 'ana' } })).chatIdEnc)).toBe('5550001')
      // No se vuelven a leer las mismas actualizaciones: la siguiente lectura pide desde la última + 1.
      const before = fake.state.sent.length
      await bot.pollBot(T)
      expect(fake.state.offsets.at(-1)).toBe(update)
      expect(fake.state.sent.length).toBe(before)
    })
    it('código inválido o caducado no vincula; /stop desvincula y cancela lo pendiente por Telegram', async () => {
      await customer('beto', '')
      userWrites(5550003, '/start codigo-que-no-existe')
      const { code } = await bot.linkCode(T, 'beto')
      await prisma.telegramLinkCode.update({ where: { code }, data: { expiresAt: new Date(Date.now() - 1000) } })
      userWrites(5550003, `/start ${code}`)
      await bot.pollBot(T)
      expect(fake.state.sent.map((s) => s.text)).toEqual([expect.stringMatching(/no es válido/), expect.stringMatching(/caducó/)])
      expect(await prisma.telegramLink.count({ where: { customerId: 'beto' } })).toBe(0)
      await link('beto', 5550003)
      const id = await put('beto', 'aviso')
      expect((await msg(id)).channel).toBe('TELEGRAM')
      userWrites(5550003, '/stop')
      await bot.pollBot(T)
      expect((await prisma.telegramLink.findUniqueOrThrow({ where: { customerId: 'beto' } })).active).toBe(false)
      expect((await msg(id)).status).toBe('CANCELLED')
    })
  })

  describe('canal de cada mensaje', () => {
    it('sin teléfono pero con Telegram sale por Telegram; sin nada, no se encola', async () => {
      await customer('sinfono', '')
      expect(await q.enqueue({ tenantId: T, kind: 'MANUAL', customerId: 'sinfono', body: 'x' }, clock)).toEqual({ ok: false, reason: 'Sin teléfono válido ni Telegram vinculado' })
      await link('sinfono', 7001)
      const id = await put('sinfono', '*Hola* <b>')
      expect((await msg(id)).channel).toBe('TELEGRAM')
      expect((await sender.processTelegram(T, NOON)).sent).toBe(id)
      expect(fake.state.sent.at(-1)).toEqual({ chat_id: '7001', text: '<b>Hola</b> &lt;b&gt;', parse_mode: 'HTML' })
      expect(await history(id)).toEqual(['TELEGRAM:ACCEPTED'])
      expect((await msg(id)).status).toBe('SENT') // aceptado, no «entregado»
    })
    it('WhatsApp sin vincular: con teléfono y Telegram, sale directo por Telegram; sin Telegram, espera a WhatsApp', async () => {
      await prisma.waSession.update({ where: { tenantId: T }, data: { status: 'DISCONNECTED', credsEnc: null } })
      await customer('g1', '8095550141')
      await customer('g2', '8095550142')
      await link('g1', 7020)
      expect((await msg(await put('g1', 'directo')))).toMatchObject({ channel: 'TELEGRAM', fallback: false })
      expect((await msg(await put('g2', 'espera')))).toMatchObject({ channel: 'WHATSAPP', status: 'QUEUED' })
    })
    it('solo WhatsApp y solo Telegram', async () => {
      await customer('c1', '8095550111')
      await settings({ channelMode: 'TELEGRAM_ONLY' })
      expect((await q.enqueue({ tenantId: T, kind: 'MANUAL', customerId: 'c1', body: 'x' }, clock)).ok).toBe(false)
      await link('c1', 7002)
      expect((await msg(await put('c1', 'solo tg'))).channel).toBe('TELEGRAM')
      await settings({ channelMode: 'WHATSAPP_ONLY' })
      const id = await put('c1', 'solo wa')
      expect((await msg(id)).channel).toBe('WHATSAPP')
      waFail = () => new WaSendError('permanent', 'Número no existe en WhatsApp')
      await waStep()
      expect(await sender.runFallbacks(T, NOON)).toBe(0) // solo WhatsApp: nunca pasa a Telegram
    })
  })

  describe('WhatsApp primero y Telegram como alternativo', () => {
    it('si WhatsApp falla, pasa a Telegram una sola vez y queda en el historial', async () => {
      await customer('d1', '8095550121')
      await link('d1', 7003)
      const id = await put('d1', 'Tu factura está lista')
      waFail = () => new WaSendError('permanent', 'Número no existe en WhatsApp')
      expect((await waStep()).failed).toBeTruthy()
      expect(await sender.runFallbacks(T, NOON)).toBe(1)
      expect(await sender.runFallbacks(T, NOON)).toBe(0)
      expect((await msg(id))).toMatchObject({ channel: 'TELEGRAM', fallback: true, status: 'QUEUED' })
      expect((await sender.processTelegram(T, NOON)).sent).toBe(id)
      expect(fake.state.sent.filter((s) => s.chat_id === '7003' && !s.text.startsWith('Listo')).map((s) => s.text)).toEqual(['Tu factura está lista'])
      expect(await history(id)).toEqual(['WHATSAPP:FAILED', 'WHATSAPP:FALLBACK', 'TELEGRAM:ACCEPTED'])
      expect((await msg(id)).status).toBe('SENT')
    })
    it('si WhatsApp lo envía, nunca sale también por Telegram', async () => {
      await customer('d2', '8095550122')
      await link('d2', 7004)
      const id = await put('d2', 'ok por whatsapp')
      expect((await waStep()).sent).toBe(id)
      clock = new Date(NOON.getTime() + 3 * 3_600_000)
      expect(await sender.runFallbacks(T, clock)).toBe(0)
      expect((await sender.processTelegram(T, clock)).idle).toBe('Cola vacía')
      expect(fake.state.sent.filter((s) => s.chat_id === '7004')).toHaveLength(1) // solo la respuesta de vinculación
      expect(waSent).toEqual(['18095550122:ok por whatsapp'])
    })
    it('estado desconocido (envío interrumpido) no se repite por Telegram', async () => {
      await customer('d3', '8095550123')
      await link('d3', 7005)
      const id = await put('d3', 'incierto')
      await prisma.waMessage.update({ where: { id }, data: { status: 'SENDING', claimedAt: new Date(NOON.getTime() - 10 * 60_000) } })
      await q.cleanQueue(T, NOON)
      expect((await msg(id)).status).toBe('FAILED')
      expect(await sender.runFallbacks(T, NOON)).toBe(0)
    })
    it('WhatsApp desconectado: pasa a Telegram tras los minutos configurados, no antes', async () => {
      await customer('d4', '8095550124')
      await link('d4', 7006)
      await settings({ fallbackStuckMin: 30 })
      const id = await put('d4', 'atascado')
      await prisma.waSession.update({ where: { tenantId: T }, data: { status: 'DISCONNECTED' } })
      expect(await sender.runFallbacks(T, new Date(NOON.getTime() + 29 * 60_000))).toBe(0)
      expect(await sender.runFallbacks(T, new Date(NOON.getTime() + 31 * 60_000))).toBe(1)
      expect((await sender.processTelegram(T, new Date(NOON.getTime() + 31 * 60_000))).sent).toBe(id)
      // Con WhatsApp conectado (solo lento por el ritmo de envío) no se pasa.
      await prisma.waSession.update({ where: { tenantId: T }, data: { status: 'CONNECTED', nextSendAt: new Date(NOON.getTime() + 3_600_000) } })
      await put('d4', 'lento')
      expect(await sender.runFallbacks(T, new Date(NOON.getTime() + 40 * 60_000))).toBe(0)
    })
    it('entrega sin confirmar: solo con la política activada, y nunca si WhatsApp confirmó la entrega', async () => {
      await customer('d5', '8095550125')
      await customer('d6', '8095550126')
      await link('d5', 7007)
      await link('d6', 7008)
      const a = await put('d5', 'sin acuse')
      await waStep()
      clock = new Date(clock.getTime() + 2000)
      const b = await put('d6', 'con acuse')
      await waStep()
      await prisma.waMessage.update({ where: { id: b }, data: { status: 'DELIVERED', deliveredAt: NOON } })
      const later = new Date(NOON.getTime() + 2 * 3_600_000)
      expect(await sender.runFallbacks(T, later)).toBe(0) // política por defecto: 0 = nunca
      await settings({ fallbackUndeliveredMin: 60 })
      expect(await sender.runFallbacks(T, later)).toBe(1)
      expect(await msg(a)).toMatchObject({ channel: 'TELEGRAM', fallback: true })
      expect(await msg(b)).toMatchObject({ channel: 'WHATSAPP', status: 'DELIVERED' })
    })
    it('sin Telegram vinculado o con el alternativo apagado, no pasa', async () => {
      await customer('d7', '8095550127')
      const id = await put('d7', 'sin tg')
      waFail = () => new WaSendError('permanent', 'x')
      await waStep()
      expect(await sender.runFallbacks(T, NOON)).toBe(0)
      await link('d7', 7009)
      await settings({ fallbackEnabled: false })
      expect(await sender.runFallbacks(T, NOON)).toBe(0)
      expect((await msg(id)).status).toBe('FAILED')
    })
  })

  describe('reintentos y errores de Telegram', () => {
    it('error pasajero se reintenta tras la espera; agotado queda fallido', async () => {
      await customer('e1', '')
      await link('e1', 7010)
      await settings({ tgMaxAttempts: 2, tgRetryDelayMin: 1 })
      const id = await put('e1', 'reintento')
      fake.state.next.push({ code: 500, description: 'Internal Server Error' })
      expect((await sender.processTelegram(T, NOON)).retry).toBeTruthy()
      expect((await sender.processTelegram(T, NOON)).idle).toBe('Cola vacía') // espera el intervalo
      const after = new Date(Date.now() + 61_000)
      await prisma.waMessage.update({ where: { id }, data: { scheduledAt: NOON } })
      fake.state.next.push({ code: 429, description: 'Too Many Requests: retry after 5', retry_after: 5 })
      expect((await sender.processTelegram(T, NOON)).failed).toBeTruthy()
      expect(await history(id)).toEqual(['TELEGRAM:RETRY', 'TELEGRAM:FAILED'])
      void after
    })
    it('sin reintentos automáticos falla al primer error', async () => {
      await customer('e2', '')
      await link('e2', 7011)
      await settings({ autoRetry: false })
      const id = await put('e2', 'x')
      fake.state.next.push({ code: 500, description: 'Internal Server Error' })
      expect((await sender.processTelegram(T, NOON)).failed).toBeTruthy()
      expect((await msg(id)).status).toBe('FAILED')
    })
    it('el cliente bloqueó el bot: se desvincula y no se insiste', async () => {
      await customer('e3', '')
      await link('e3', 7012)
      const id = await put('e3', 'x')
      fake.state.next.push({ code: 403, description: 'Forbidden: bot was blocked by the user' })
      expect((await sender.processTelegram(T, NOON)).failed).toBeTruthy()
      expect((await prisma.telegramLink.findUniqueOrThrow({ where: { customerId: 'e3' } })).active).toBe(false)
      expect((await msg(id)).status).toBe('FAILED')
    })
    it('token revocado: el bot queda en error y el mensaje vuelve a la cola sin gastar intento', async () => {
      await customer('e4', '')
      await link('e4', 7013)
      const id = await put('e4', 'x')
      fake.state.tokenOk = false
      expect((await sender.processTelegram(T, NOON)).retry).toMatch(/token/)
      expect(await msg(id)).toMatchObject({ status: 'QUEUED', tgAttempts: 0 })
      expect((await prisma.telegramBot.findUniqueOrThrow({ where: { tenantId: T } })).status).toBe('ERROR')
    })
    it('quien pidió no recibir mensajes tampoco los recibe por Telegram', async () => {
      await customer('e5', '8095550131')
      await link('e5', 7014)
      await settings({ channelMode: 'TELEGRAM_ONLY' })
      const id = await put('e5', 'x')
      await prisma.waOptOut.create({ data: { tenantId: T, address: '18095550131', customerId: 'e5', source: 'MANUAL' } })
      expect((await sender.processTelegram(T, NOON)).skipped).toMatch(/no desea/)
      expect((await msg(id)).status).toBe('CANCELLED')
    })
  })

  it('las automatizaciones salen por Telegram aunque WhatsApp no esté vinculado', async () => {
    await prisma.waSession.update({ where: { tenantId: T }, data: { status: 'DISCONNECTED', credsEnc: null, wanted: false } })
    await customer('f1', '')
    await link('f1', 7015)
    await au.ensureDefaults(T)
    await prisma.waAutomation.updateMany({ where: { tenantId: T, kind: 'PAYMENT_CONFIRMATION' }, data: { enabled: true, enabledAt: new Date(Date.now() - 60_000) } })
    await prisma.payment.create({ data: { tenantId: T, customerId: 'f1', amount: 1000, paidDate: new Date(), status: 'APPROVED' } })
    const r = await telegramCycle(T, new Date(), { automations: true })
    expect(r.sent).toBe(1)
    expect(fake.state.sent.at(-1)!.text).toMatch(/f1/)
    // Repetir el ciclo no duplica.
    expect((await telegramCycle(T, new Date(), { automations: true })).sent).toBe(0)
  })

  describe('cuenta de Telegram por número y modo «ambos canales»', () => {
    it('ambos canales: cada aviso sale por WhatsApp y por Telegram (por su número), una sola vez', async () => {
      await connectAccount()
      await settings({ channelMode: 'BOTH' })
      await customer('h1', '8095550151')
      acc.users.set('18095550151', '900001')
      const r = await q.enqueue({ tenantId: T, kind: 'MANUAL', customerId: 'h1', body: 'Tu factura vence el 5', dedupeKey: 'aviso:1' }, clock)
      expect(r.ok).toBe(true)
      const both = await prisma.waMessage.findMany({ where: { tenantId: T }, orderBy: { channel: 'asc' } })
      expect(both.map((m) => [m.channel, m.dedupeKey])).toEqual([
        ['WHATSAPP', 'aviso:1'],
        ['TELEGRAM', 'aviso:1#tg'],
      ])
      expect((await q.enqueue({ tenantId: T, kind: 'MANUAL', customerId: 'h1', body: 'Tu factura vence el 5', dedupeKey: 'aviso:1' }, clock)).ok).toBe(false)
      expect((await waStep()).sent).toBeTruthy()
      expect(await sender.processTelegram(T, NOON)).toMatchObject({ sent: expect.any(String) })
      expect(waSent).toEqual(['18095550151:Tu factura vence el 5'])
      expect(acc.sent).toEqual([{ userId: '900001', html: 'Tu factura vence el 5' }])
      expect((await prisma.waMessage.findFirstOrThrow({ where: { channel: 'TELEGRAM' } })).tgVia).toBe('cuenta')
      expect(await sender.runFallbacks(T, NOON)).toBe(0)
    })
    it('confirmación de pago en ambos canales, sin repetirse', async () => {
      await connectAccount()
      await settings({ channelMode: 'BOTH' })
      await customer('h2', '8095550152')
      acc.users.set('18095550152', '900002')
      await au.ensureDefaults(T)
      await prisma.waAutomation.updateMany({ where: { tenantId: T, kind: 'PAYMENT_CONFIRMATION' }, data: { enabled: true, enabledAt: new Date(Date.now() - 60_000) } })
      await prisma.payment.create({ data: { tenantId: T, customerId: 'h2', amount: 1000, paidDate: new Date(), status: 'APPROVED' } })
      await au.runAutomations(T)
      await au.runAutomations(T)
      const ms = await prisma.waMessage.findMany({ where: { tenantId: T, customerId: 'h2' } })
      expect(ms.map((m) => m.channel).sort()).toEqual(['TELEGRAM', 'WHATSAPP'])
      expect(await sender.processTelegram(T, new Date(Date.now() + 1000))).toMatchObject({ sent: expect.any(String) })
      expect(acc.sent[0].html).toMatch(/recibimos tu pago|pago/)
    })
    it('un número sin Telegram: falla con motivo, se recuerda y no se vuelve a buscar enseguida', async () => {
      await connectAccount()
      await settings({ channelMode: 'TELEGRAM_ONLY' })
      await customer('h3', '8095550153')
      const id = await put('h3', 'x')
      expect((await sender.processTelegram(T, NOON)).failed).toMatch(/no tiene Telegram/)
      expect((await msg(id)).status).toBe('FAILED')
      expect(await prisma.telegramPeer.findUniqueOrThrow({ where: { customerId: 'h3' } })).toMatchObject({ found: false, phone: '18095550153' })
      expect((await q.enqueue({ tenantId: T, kind: 'MANUAL', customerId: 'h3', body: 'y' }, clock)).ok).toBe(false)
      expect(acc.resolves).toBe(1)
    })
    it('se busca una sola vez por cliente y se respeta el intervalo de la cuenta (el bot no espera)', async () => {
      await connectAccount()
      await settings({ channelMode: 'TELEGRAM_ONLY', tgAccountMinDelaySec: 60 })
      await customer('h4', '8095550154')
      await customer('h5', '')
      acc.users.set('18095550154', '900004')
      await link('h5', 7030)
      await put('h4', 'uno')
      clock = new Date(clock.getTime() + 1000)
      await put('h4', 'dos')
      clock = new Date(clock.getTime() + 1000)
      const viaBot = await put('h5', 'por bot')
      const at = new Date(clock.getTime() + 1000)
      expect(await sender.processTelegram(T, at)).toMatchObject({ sent: expect.any(String) })
      expect(await sender.processTelegram(T, at)).toEqual({ sent: viaBot }) // la cuenta espera; el bot sigue
      expect((await sender.processTelegram(T, at)).idle).toMatch(/intervalo/)
      await prisma.telegramAccount.update({ where: { tenantId: T }, data: { nextSendAt: null } })
      expect(await sender.processTelegram(T, at)).toMatchObject({ sent: expect.any(String) })
      expect(acc.sent.map((s) => s.html)).toEqual(['uno', 'dos'])
      expect(acc.resolves).toBe(1)
    })
    it('Telegram pide esperar (FLOOD_WAIT) o limita la cuenta (PEER_FLOOD): se pausa la cuenta sin perder el mensaje', async () => {
      await connectAccount()
      await settings({ channelMode: 'TELEGRAM_ONLY' })
      await customer('h6', '8095550156')
      acc.users.set('18095550156', '900006')
      const id = await put('h6', 'x')
      acc.next.push(rpc('FLOOD_WAIT_120', 120))
      expect((await sender.processTelegram(T, NOON)).retry).toMatch(/esperar 120/)
      expect(await msg(id)).toMatchObject({ status: 'QUEUED', tgAttempts: 0 })
      const a = await prisma.telegramAccount.findUniqueOrThrow({ where: { tenantId: T } })
      expect(a.floodUntil!.getTime()).toBeGreaterThan(Date.now() + 100_000)
      await prisma.waMessage.update({ where: { id }, data: { scheduledAt: NOON } })
      expect((await sender.processTelegram(T, NOON)).idle).toMatch(/esperar/)
      await prisma.telegramAccount.update({ where: { tenantId: T }, data: { floodUntil: null } })
      acc.next.push(rpc('PEER_FLOOD'))
      expect((await sender.processTelegram(T, NOON)).retry).toMatch(/PEER_FLOOD/)
      expect((await prisma.telegramAccount.findUniqueOrThrow({ where: { tenantId: T } })).floodUntil!.getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000)
    })
    it('sesión cerrada desde el teléfono: la cuenta queda en error y el mensaje espera', async () => {
      await connectAccount()
      await settings({ channelMode: 'TELEGRAM_ONLY' })
      await customer('h7', '8095550157')
      acc.users.set('18095550157', '900007')
      const id = await put('h7', 'x')
      acc.next.push(rpc('AUTH_KEY_UNREGISTERED'))
      expect((await sender.processTelegram(T, NOON)).retry).toMatch(/sesión/)
      expect((await prisma.telegramAccount.findUniqueOrThrow({ where: { tenantId: T } })).status).toBe('ERROR')
      expect(await msg(id)).toMatchObject({ status: 'QUEUED' })
      expect((await sender.processTelegram(T, NOON)).idle).toBeTruthy()
    })
    it('WhatsApp primero: si falla, pasa a Telegram por el número del cliente', async () => {
      await connectAccount()
      await customer('h8', '8095550158')
      acc.users.set('18095550158', '900008')
      const id = await put('h8', 'cobro')
      waFail = () => new WaSendError('permanent', 'Número no existe en WhatsApp')
      await waStep()
      expect(await sender.runFallbacks(T, NOON)).toBe(1)
      expect((await sender.processTelegram(T, NOON)).sent).toBe(id)
      expect(acc.sent).toEqual([{ userId: '900008', html: 'cobro' }])
    })
    it('traduce los errores de Telegram', () => {
      expect(account.accountError(rpc('FLOOD_WAIT_30', 30))).toMatchObject({ kind: 'transient', retryAfterSec: 30 })
      expect(account.accountError(rpc('PEER_FLOOD')).kind).toBe('conflict')
      expect(account.accountError(rpc('SESSION_REVOKED')).kind).toBe('auth')
      expect(account.accountError(rpc('USER_PRIVACY_RESTRICTED')).kind).toBe('blocked')
    })
  })

  it('formato de WhatsApp a Telegram', () => {
    expect(toTelegramHtml('*Factura* _vence_ ~antes~ 2*3*4 a<b> & c')).toBe('<b>Factura</b> <i>vence</i> <s>antes</s> 2*3*4 a&lt;b&gt; &amp; c')
  })
})
