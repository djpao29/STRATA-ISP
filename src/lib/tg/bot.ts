import { createHash, randomBytes } from 'crypto'
import { prisma } from '@/lib/prisma'
import { audit } from '@/lib/audit'
import { decrypt, encrypt } from '@/lib/crypto'
import { customerAddress } from '@/lib/wa/contacts'
import { telegramReach } from './reach'
import { deleteWebhook, getMe, getUpdates, sendMessage, TgError, TOKEN_RE, type TgUpdate } from './api'

/** Huella del chat para buscarlo sin guardar el número de chat en claro. */
export const chatHash = (tenantId: string, chatId: string) => createHash('sha256').update(`${tenantId}:${chatId}`).digest('hex')

export async function botToken(tenantId: string) {
  const b = await prisma.telegramBot.findUnique({ where: { tenantId } })
  return b ? { bot: b, token: decrypt(b.tokenEnc) } : null
}

/** Conecta (o cambia) el bot: comprueba el token con getMe antes de guardarlo. */
export async function connectBot(user: { id: string; tenantId: string }, token: string) {
  const t = token.trim()
  if (!TOKEN_RE.test(t)) throw new Error('El token no tiene el formato de Telegram (123456789:AA…). Cópialo completo de @BotFather.')
  const me = await getMe(t).catch((e) => {
    throw new Error(e instanceof TgError ? e.message : 'No se pudo comprobar el token')
  })
  if (!me.is_bot || !me.username) throw new Error('Ese token no es de un bot.')
  await deleteWebhook(t).catch(() => undefined)
  const prev = await prisma.telegramBot.findUnique({ where: { tenantId: user.tenantId } })
  const changed = prev && prev.botId !== String(me.id)
  await prisma.telegramBot.upsert({
    where: { tenantId: user.tenantId },
    update: { tokenEnc: encrypt(t), botId: String(me.id), username: me.username, name: me.first_name, status: 'CONNECTED', lastError: null, connectedAt: new Date(), ...(changed ? { updateOffset: 0 } : {}) },
    create: { tenantId: user.tenantId, tokenEnc: encrypt(t), botId: String(me.id), username: me.username, name: me.first_name },
  })
  // Con otro bot, los clientes vinculados al anterior no le han escrito a este: hay que volver a vincularlos.
  let relink = 0
  if (changed) {
    relink = (await prisma.telegramLink.updateMany({ where: { tenantId: user.tenantId, active: true }, data: { active: false, unlinkedAt: new Date(), unlinkReason: 'Se cambió el bot de la empresa' } })).count
  }
  await audit({ tenantId: user.tenantId, userId: user.id, action: 'telegram.connect', entity: 'TelegramBot', details: { bot: me.username, changed: !!changed, relink } })
  return { username: me.username, name: me.first_name, relink }
}

export async function disconnectBot(user: { id: string; tenantId: string }) {
  await prisma.telegramBot.updateMany({ where: { tenantId: user.tenantId }, data: { status: 'DISCONNECTED' } })
  await audit({ tenantId: user.tenantId, userId: user.id, action: 'telegram.disconnect', entity: 'TelegramBot' })
}

/** Vuelve a conectar con el token guardado (comprobándolo). */
export async function reconnectBot(user: { id: string; tenantId: string }) {
  const b = await botToken(user.tenantId)
  if (!b) throw new Error('Todavía no hay un bot configurado.')
  return connectBot(user, b.token)
}

/** Borra el bot de este servidor (token incluido). Los vínculos de los clientes se conservan desactivados. */
export async function removeBot(user: { id: string; tenantId: string }) {
  await prisma.telegramBot.deleteMany({ where: { tenantId: user.tenantId } })
  await audit({ tenantId: user.tenantId, userId: user.id, action: 'telegram.remove', entity: 'TelegramBot' })
}

const CODE_DAYS = 7

/** Enlace único de vinculación de un cliente (vale 7 días y una sola vez). */
export async function linkCode(tenantId: string, customerId: string) {
  const b = await prisma.telegramBot.findUnique({ where: { tenantId } })
  if (!b) throw new Error('Primero conecta el bot de Telegram (WhatsApp › Telegram).')
  const c = await prisma.customer.findFirst({ where: { id: customerId, tenantId }, select: { id: true } })
  if (!c) throw new Error('El cliente no existe.')
  const code = randomBytes(12).toString('base64url')
  await prisma.telegramLinkCode.create({ data: { code, tenantId, customerId, expiresAt: new Date(Date.now() + CODE_DAYS * 86_400_000) } })
  return { code, url: `https://t.me/${b.username}?start=${code}`, days: CODE_DAYS }
}

export async function unlinkCustomer(tenantId: string, customerId: string, reason: string) {
  const r = await prisma.telegramLink.updateMany({ where: { tenantId, customerId, active: true }, data: { active: false, unlinkedAt: new Date(), unlinkReason: reason } })
  // Lo que estaba en cola para salir por Telegram ya no puede salir por ahí.
  await prisma.waMessage.updateMany({
    where: { tenantId, customerId, status: 'QUEUED', channel: 'TELEGRAM' },
    data: { status: 'CANCELLED', error: 'El cliente desvinculó Telegram', failedAt: new Date() },
  })
  return r.count > 0
}

/** Chat activo de Telegram del cliente, o null. */
export async function customerChat(tenantId: string, customerId: string) {
  const l = await prisma.telegramLink.findFirst({ where: { tenantId, customerId, active: true } })
  return l ? decrypt(l.chatIdEnc) : null
}

const STOP = /^\/(stop|desvincular|baja)\b/i

/** Atiende lo que escriben los clientes al bot: /start <código> vincula; /stop desvincula. */
export async function handleUpdate(tenantId: string, token: string, u: TgUpdate) {
  const m = u.message
  if (!m?.text || m.chat.type !== 'private') return
  const chatId = String(m.chat.id)
  const hash = chatHash(tenantId, chatId)
  const reply = (text: string) => sendMessage(token, chatId, text, false).catch(() => undefined)
  const text = m.text.trim()

  const start = /^\/start(?:\s+([A-Za-z0-9_-]{8,64}))?$/.exec(text)
  if (start) {
    const code = start[1]
    if (!code) {
      const linked = await prisma.telegramLink.findFirst({ where: { tenantId, chatHash: hash, active: true }, include: { customer: { select: { firstName: true } } } })
      return void reply(linked ? `Hola ${linked.customer.firstName}, ya recibes aquí los avisos de tu servicio. Escribe /stop para dejar de recibirlos.` : 'Hola. Para recibir aquí los avisos de tu servicio, abre el enlace de vinculación que te envió tu proveedor.')
    }
    const row = await prisma.telegramLinkCode.findUnique({ where: { code }, include: { customer: { select: { id: true, firstName: true, lastName: true, status: true } } } })
    if (!row || row.tenantId !== tenantId) return void reply('Ese enlace no es válido. Pide a tu proveedor uno nuevo.')
    if (row.usedAt) return void reply('Ese enlace ya se usó. Si necesitas vincular otra cuenta, pide uno nuevo a tu proveedor.')
    if (row.expiresAt < new Date()) return void reply('Ese enlace caducó. Pide uno nuevo a tu proveedor.')
    const name = [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ') || null
    await prisma.$transaction(async (tx) => {
      await tx.telegramLinkCode.update({ where: { code }, data: { usedAt: new Date() } })
      // Un chat sirve para un cliente: si estaba en otro, se mueve.
      await tx.telegramLink.updateMany({ where: { tenantId, chatHash: hash, active: true, customerId: { not: row.customerId } }, data: { active: false, unlinkedAt: new Date(), unlinkReason: 'Vinculado a otro cliente' } })
      await tx.telegramLink.upsert({
        where: { customerId: row.customerId },
        update: { chatIdEnc: encrypt(chatId), chatHash: hash, username: m.from?.username ?? null, name, active: true, linkedAt: new Date(), unlinkedAt: null, unlinkReason: null },
        create: { tenantId, customerId: row.customerId, chatIdEnc: encrypt(chatId), chatHash: hash, username: m.from?.username ?? null, name },
      })
    })
    await audit({ tenantId, action: 'telegram.link', entity: 'Customer', entityId: row.customerId, details: { username: m.from?.username ?? null } })
    return void reply(`Listo, ${row.customer.firstName}. Desde ahora recibirás aquí los avisos de tu servicio. Escribe /stop cuando quieras dejar de recibirlos.`)
  }

  if (STOP.test(text)) {
    const linked = await prisma.telegramLink.findFirst({ where: { tenantId, chatHash: hash, active: true } })
    if (linked) {
      await unlinkCustomer(tenantId, linked.customerId, 'El cliente escribió /stop')
      await audit({ tenantId, action: 'telegram.unlink', entity: 'Customer', entityId: linked.customerId, details: { by: 'cliente' } })
    }
    return void reply(linked ? 'Listo, ya no recibirás avisos por aquí. Para volver, pide a tu proveedor un enlace nuevo.' : 'Este chat no estaba vinculado.')
  }
}

/** Lee las actualizaciones pendientes del bot y las atiende. */
export async function pollBot(tenantId: string) {
  const b = await botToken(tenantId)
  if (!b || b.bot.status !== 'CONNECTED') return { handled: 0 }
  try {
    const updates = await getUpdates(b.token, Number(b.bot.updateOffset))
    for (const u of updates) {
      await handleUpdate(tenantId, b.token, u).catch((e) => console.error('[telegram] actualización', e instanceof Error ? e.message : e))
      await prisma.telegramBot.update({ where: { tenantId }, data: { updateOffset: BigInt(u.update_id + 1) } })
    }
    await prisma.telegramBot.update({ where: { tenantId }, data: { lastPollAt: new Date(), ...(b.bot.lastError ? { lastError: null } : {}) } })
    return { handled: updates.length }
  } catch (e) {
    const err = e instanceof TgError ? e : new TgError(e instanceof Error ? e.message : 'Error', 'transient')
    await prisma.telegramBot.update({ where: { tenantId }, data: { lastError: err.message.slice(0, 300), ...(err.kind === 'auth' ? { status: 'ERROR' } : {}) } })
    return { handled: 0, error: err.message }
  }
}

/** Por qué canales se le puede escribir a un cliente (Telegram: por el bot o por su número con la cuenta). */
export async function customerChannels(tenantId: string, customerIds: string[]) {
  const [customers, optouts, tenant] = await Promise.all([
    prisma.customer.findMany({ where: { tenantId, id: { in: customerIds } }, select: { id: true, phone: true, phone2: true } }),
    prisma.waOptOut.findMany({ where: { tenantId, customerId: { in: customerIds } }, select: { customerId: true } }),
    prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { country: true } }),
  ])
  const out = new Set(optouts.map((o) => o.customerId))
  const result = new Map<string, { whatsapp: boolean; telegram: boolean; via: 'bot' | 'cuenta' | null }>()
  for (const c of customers) {
    const phone = customerAddress(c, tenant.country)
    const via = out.has(c.id) ? null : await telegramReach(tenantId, c.id, phone)
    result.set(c.id, { whatsapp: !!phone && !out.has(c.id), telegram: !!via, via })
  }
  return result
}
