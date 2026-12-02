'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { requireActionUser } from '@/lib/session'
import { formToObject, toActionError, type ActionState } from '@/lib/actions'
import { WgConfigError } from '@/lib/wg/config'
import { checkTunnel, previewQr, regenerateKeys, registerFromQr, replaceQr, revokeTunnel } from '@/lib/wg/tunnels'

const refresh = () => revalidatePath('/dashboard/routers', 'layout')

/** Registrar routers por QR (lleva claves privadas): solo administradores. */
const PERMISSION = 'settings' as const

export type QrPreview = Awaited<ReturnType<typeof previewQr>>

/** Valida el texto leído del QR y devuelve lo que se mostrará (sin la clave privada). */
export async function readQr(text: string): Promise<{ preview?: QrPreview; error?: string }> {
  try {
    const user = await requireActionUser(PERMISSION)
    const t = z.string().max(4000, 'El QR es demasiado largo para ser de WireGuard.').parse(text)
    return { preview: await previewQr(user, t) }
  } catch (e) {
    if (e instanceof WgConfigError) return { error: e.message }
    return { error: toActionError(e).error }
  }
}

export type RegisterState = ActionState & { routerId?: string; status?: 'UP' | 'PENDING' | 'DOWN'; apiOk?: boolean }

export async function registerQr(_: RegisterState, formData: FormData): Promise<RegisterState> {
  try {
    const user = await requireActionUser(PERMISSION)
    const d = z
      .object({
        config: z.string({ required_error: 'Vuelve a escanear el QR' }).max(4000),
        name: z.string({ required_error: 'Obligatorio' }).max(100),
        routerAddress: z.string({ required_error: 'Obligatoria' }).regex(/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/, 'IPv4 inválida'),
        username: z.string({ required_error: 'Obligatorio' }).max(100),
        password: z.string({ required_error: 'Obligatoria' }).max(200),
        port: z.coerce.number().int().min(1).max(65535).default(80),
        useHttps: z.literal('on').optional(),
        verifyTls: z.literal('on').optional(),
        monitoringEnabled: z.literal('on').optional(),
      })
      .parse(formToObject(formData))
    const r = await registerFromQr(user, {
      text: d.config,
      name: d.name,
      routerAddress: d.routerAddress,
      username: d.username,
      password: d.password,
      port: d.port,
      useHttps: d.useHttps === 'on',
      verifyTls: d.verifyTls === 'on',
      monitoringEnabled: d.monitoringEnabled === 'on',
    })
    refresh()
    const ok = r.status === 'UP' && r.apiOk
    return { ok, routerId: r.router.id, status: r.status, apiOk: r.apiOk, ...(ok ? { message: r.message } : { error: r.message }) }
  } catch (e) {
    if (e instanceof WgConfigError) return { error: e.message }
    return toActionError(e)
  }
}

const idOf = (fd: FormData) => z.string().min(1).parse(fd.get('id'))

export async function checkTunnelAction(_: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser('routers')
    const r = await checkTunnel(user, idOf(formData))
    refresh()
    return r.status === 'UP' && r.apiOk ? { ok: true, message: r.message } : { error: r.message }
  } catch (e) {
    return toActionError(e)
  }
}

export async function replaceQrAction(_: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser(PERMISSION)
    const config = z.string({ required_error: 'Escanea el QR nuevo' }).max(4000).parse(formData.get('config') || undefined)
    const routerAddress = (formData.get('routerAddress') as string | null) || undefined
    const r = await replaceQr(user, idOf(formData), config, routerAddress)
    refresh()
    return { ok: true, message: r.message }
  } catch (e) {
    if (e instanceof WgConfigError) return { error: e.message }
    return toActionError(e)
  }
}

export async function regenerateKeysAction(_: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser(PERMISSION)
    const r = await regenerateKeys(user, idOf(formData))
    refresh()
    return { ok: true, message: r.message }
  } catch (e) {
    return toActionError(e)
  }
}

export async function revokeTunnelAction(_: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser(PERMISSION)
    const r = await revokeTunnel(user, idOf(formData), { disableOnRouter: formData.get('disableOnRouter') === 'on' })
    refresh()
    return { ok: true, message: r.message }
  } catch (e) {
    return toActionError(e)
  }
}
