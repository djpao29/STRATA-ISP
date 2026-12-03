'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { audit } from '@/lib/audit'
import { requireActionUser } from '@/lib/session'
import { formToObject, toActionError, type ActionState } from '@/lib/actions'
import { connectBot, disconnectBot, linkCode, reconnectBot, removeBot, unlinkCustomer } from '@/lib/tg/bot'
import { telegramEnabled } from '@/lib/tg/engine'
import { logoutAccount, startLogin, submitCode, submitPassword } from '@/lib/tg/account'
import { enqueue } from '@/lib/wa/queue'

const PATH = '/dashboard/whatsapp'
const done = (customerId?: string) => {
  revalidatePath(PATH)
  if (customerId) revalidatePath(`/dashboard/customers/${customerId}`)
}

// ── Bot ───────────────────────────────────────────────────────────────────

export async function connectTelegram(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser('whatsapp')
    if (!telegramEnabled()) throw new Error('El motor de Telegram está desactivado en este servidor (TELEGRAM_ENABLED, WHATSAPP_ENABLED o JOBS_ENABLED).')
    const token = z.string({ required_error: 'Pega el token del bot' }).min(1, 'Pega el token del bot').parse(formToObject(f).token)
    const r = await connectBot(user, token)
    done()
    return { ok: true, message: `Bot @${r.username} conectado.${r.relink ? ` Es otro bot: ${r.relink} cliente(s) deben volver a vincularse.` : ''}` }
  } catch (e) {
    return toActionError(e)
  }
}

export async function telegramCommand(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser('whatsapp')
    const cmd = z.enum(['disconnect', 'reconnect', 'remove']).parse(formToObject(f).cmd)
    if (cmd === 'disconnect') await disconnectBot(user)
    if (cmd === 'reconnect') await reconnectBot(user)
    if (cmd === 'remove') await removeBot(user)
    done()
    return { ok: true, message: cmd === 'disconnect' ? 'Telegram desconectado: no se envía ni se lee nada hasta reconectarlo.' : cmd === 'reconnect' ? 'Telegram reconectado.' : 'Bot borrado de este servidor.' }
  } catch (e) {
    return toActionError(e)
  }
}

// ── Canales y reintentos ─────────────────────────────────────────────────

export async function saveChannelSettings(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser('whatsapp')
    const raw = formToObject(f)
    const int = (min: number, max: number) => z.coerce.number({ invalid_type_error: 'Número' }).int('Entero').min(min, `Mínimo ${min}`).max(max, `Máximo ${max}`)
    const d = z
      .object({
        channelMode: z.enum(['WHATSAPP_FIRST', 'BOTH', 'WHATSAPP_ONLY', 'TELEGRAM_ONLY']),
        fallbackStuckMin: int(0, 1440),
        fallbackUndeliveredMin: int(0, 1440),
        maxAttempts: int(1, 10),
        retryDelayMin: int(1, 240),
        tgMaxAttempts: int(1, 10),
        tgRetryDelayMin: int(1, 240),
        tgAccountMinDelaySec: int(10, 3600),
        tgAccountMaxPerHour: int(1, 500),
        tgAccountMaxPerDay: int(1, 2000),
      })
      .parse(raw)
    const data = { ...d, fallbackEnabled: raw.fallbackEnabled === 'on', autoRetry: raw.autoRetry === 'on' }
    await prisma.waSettings.upsert({ where: { tenantId: user.tenantId }, update: data, create: { tenantId: user.tenantId, ...data } })
    await audit({ tenantId: user.tenantId, userId: user.id, action: 'whatsapp.channels', entity: 'WaSettings', details: data })
    done()
    return { ok: true, message: 'Canales y reintentos guardados' }
  } catch (e) {
    return toActionError(e)
  }
}

// ── Vinculación de clientes ──────────────────────────────────────────────

/** Enlace único para que el cliente vincule su Telegram (se muestra para copiarlo o enviarlo). */
export async function telegramLinkFor(customerId: string): Promise<{ url?: string; days?: number; error?: string }> {
  try {
    const user = await requireActionUser('customers')
    const r = await linkCode(user.tenantId, z.string().min(1).parse(customerId))
    await audit({ tenantId: user.tenantId, userId: user.id, action: 'telegram.link_code', entity: 'Customer', entityId: customerId })
    return { url: r.url, days: r.days }
  } catch (e) {
    return { error: toActionError(e).error }
  }
}

/** Envía al cliente su enlace de vinculación por WhatsApp (pasa por la cola normal). */
export async function sendTelegramLink(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser('whatsapp')
    const customerId = z.string().min(1).parse(formToObject(f).id)
    const c = await prisma.customer.findFirst({ where: { id: customerId, tenantId: user.tenantId }, select: { firstName: true } })
    if (!c) throw new Error('El cliente no existe.')
    const link = await linkCode(user.tenantId, customerId)
    const r = await enqueue({
      tenantId: user.tenantId,
      kind: 'MANUAL',
      customerId,
      userId: user.id,
      body: `Hola ${c.firstName}, si quieres recibir también por Telegram los avisos de tu servicio, abre este enlace y pulsa «Iniciar»: ${link.url}`,
    })
    if (!r.ok) throw new Error(`No se pudo enviar por WhatsApp: ${r.reason}. Copia el enlace y envíaselo por otro medio.`)
    await audit({ tenantId: user.tenantId, userId: user.id, action: 'telegram.link_sent', entity: 'Customer', entityId: customerId })
    done(customerId)
    return { ok: true, message: 'Enlace enviado a la cola de WhatsApp' }
  } catch (e) {
    return toActionError(e)
  }
}

export async function unlinkTelegram(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser('customersWrite')
    const customerId = z.string().min(1).parse(formToObject(f).id)
    if (!(await prisma.customer.count({ where: { id: customerId, tenantId: user.tenantId } }))) throw new Error('El cliente no existe.')
    const ok = await unlinkCustomer(user.tenantId, customerId, 'Desvinculado desde el panel')
    await audit({ tenantId: user.tenantId, userId: user.id, action: 'telegram.unlink', entity: 'Customer', entityId: customerId, details: { by: 'panel' } })
    done(customerId)
    return ok ? { ok: true, message: 'Telegram desvinculado' } : { error: 'El cliente no tenía Telegram vinculado.' }
  } catch (e) {
    return toActionError(e)
  }
}

// ── Cuenta personal de Telegram (por número) ──────────────────────────────

export async function telegramAccountStart(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser('settings')
    const d = formToObject(f)
    await startLogin(user, { apiId: Number(d.apiId), apiHash: (d.apiHash ?? '').trim(), phone: d.phone ?? '' })
    done()
    return { ok: true, message: 'Telegram envió un código a esa cuenta (en la aplicación de Telegram). Escríbelo abajo.' }
  } catch (e) {
    return toActionError(e)
  }
}

export async function telegramAccountCode(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser('settings')
    const code = z.string({ required_error: 'Escribe el código' }).regex(/^\d[\d\s-]{3,10}$/, 'El código son 5 dígitos').parse(formToObject(f).code)
    const r = await submitCode(user, code)
    done()
    return { ok: true, message: r.needPassword ? 'Código correcto. Esta cuenta tiene verificación en dos pasos: escribe su contraseña.' : 'Cuenta de Telegram conectada.' }
  } catch (e) {
    return toActionError(e)
  }
}

export async function telegramAccountPassword(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser('settings')
    const password = z.string({ required_error: 'Escribe la contraseña' }).min(1).max(256).parse(f.get('password'))
    await submitPassword(user, password)
    done()
    return { ok: true, message: 'Cuenta de Telegram conectada.' }
  } catch (e) {
    return toActionError(e)
  }
}

export async function telegramAccountLogout(_: ActionState): Promise<ActionState> {
  try {
    const user = await requireActionUser('settings')
    await logoutAccount(user)
    done()
    return { ok: true, message: 'Sesión de Telegram cerrada y borrada de este servidor.' }
  } catch (e) {
    return toActionError(e)
  }
}
