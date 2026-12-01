'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { audit } from '@/lib/audit'
import { encrypt } from '@/lib/crypto'
import { requireActionUser } from '@/lib/session'
import { formToObject, toActionError, type ActionState } from '@/lib/actions'
import { checkRouter, existsOnRouter, syncService, tenantServices, type ServiceResult } from '@/lib/mikrotik/sync-service'

const PATH = '/dashboard/network/sync'

export async function checkRouterAction(_: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser('mikrotikSync')
    const { routerId } = z.object({ routerId: z.string({ required_error: 'Elige el router' }) }).parse(formToObject(formData))
    const r = await checkRouter(user, routerId)
    revalidatePath(PATH)
    const warn = r.usesList && r.enforced === false ? ' Atención: ninguna regla del firewall usa la lista de cortes, así que suspender por IP no bloquearía a nadie.' : ''
    return { ok: true, message: `${r.router}: ${r.SYNCED} sincronizados, ${r.PENDING} pendientes, ${r.ERROR} con error${r.skipped ? `, ${r.skipped} con datos incompletos` : ''}.${warn}` }
  } catch (error) {
    return toActionError(error)
  }
}

/** Sincroniza (o solo comprueba) un cliente. El panel la llama uno por uno para poder mostrar el avance y detenerse. */
export async function syncOne(input: { serviceId: string; applyState: boolean; write: boolean }): Promise<ServiceResult | { error: string }> {
  try {
    const user = await requireActionUser('mikrotikSync')
    const d = z.object({ serviceId: z.string().min(1).max(64), applyState: z.boolean(), write: z.boolean() }).parse(input)
    return await syncService(user, d.serviceId, { applyState: d.applyState, write: d.write })
  } catch (error) {
    return { error: toActionError(error).error ?? 'Error inesperado' }
  }
}

/** Al terminar una tanda se refresca la lista una sola vez. */
export async function refreshSync() {
  await requireActionUser('mikrotikSync')
  revalidatePath(PATH)
}

/** Router y datos de conexión del servicio. La contraseña solo se escribe: nunca vuelve al navegador. */
export async function saveSyncData(_: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const user = await requireActionUser('mikrotikSync')
    const d = z
      .object({
        id: z.string(),
        routerId: z.string({ required_error: 'Elige el router' }),
        pppoeUser: z.string().max(100).optional(),
        pppoePassword: z.string().max(100).optional(),
        ipAddress: z.string().regex(/^((25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(25[0-5]|2[0-4]\d|1?\d?\d)$/, 'IPv4 inválida').optional(),
      })
      .parse(formToObject(formData))
    const [s] = await tenantServices(user.tenantId, { id: d.id })
    if (!s) throw new Error('El servicio no existe o está inactivo.')
    if (!(await prisma.router.count({ where: { id: d.routerId, tenantId: user.tenantId, type: 'MIKROTIK' } }))) throw new Error('El router elegido no existe o no es MikroTik.')
    const ppp = s.plan.kind === 'PPPOE'
    if (d.pppoeUser && d.pppoeUser === s.pppoeUser?.trim()) d.pppoeUser = s.pppoeUser
    if (ppp && !d.pppoeUser) throw new z.ZodError([{ code: 'custom', path: ['pppoeUser'], message: 'Obligatorio' }])
    if (!ppp && !d.ipAddress) throw new z.ZodError([{ code: 'custom', path: ['ipAddress'], message: 'Obligatoria' }])
    const next = { routerId: d.routerId, pppoeUser: ppp ? d.pppoeUser! : s.pppoeUser, ipAddress: d.ipAddress ?? null, ...(ppp && d.pppoePassword ? { pppoePasswordEnc: encrypt(d.pppoePassword) } : {}) }

    const moved = next.routerId !== s.routerId || (ppp ? next.pppoeUser !== s.pppoeUser : next.ipAddress !== s.ipAddress)
    // Si ya existe en el router, cambiarle el router, el usuario o la IP dejaría la entrada vieja duplicada.
    if (moved && (await existsOnRouter(s))) {
      throw new Error(`El cliente ya existe en ${s.router?.name}. Elimínalo primero en ese MikroTik para no dejar una entrada duplicada.`)
    }
    if (next.ipAddress && next.ipAddress !== s.ipAddress) {
      const twin = await prisma.service.findFirst({ where: { tenantId: user.tenantId, ipAddress: next.ipAddress, id: { not: s.id } }, include: { customer: true } })
      if (twin) throw new Error(`La IP ${next.ipAddress} ya está asignada a ${twin.customer.firstName} ${twin.customer.lastName}.`)
    }
    if (ppp && next.pppoeUser !== s.pppoeUser) {
      const twin = await prisma.service.findFirst({ where: { tenantId: user.tenantId, routerId: next.routerId, pppoeUser: next.pppoeUser, id: { not: s.id } }, include: { customer: true } })
      if (twin) throw new Error(`El usuario ${next.pppoeUser} ya es de ${twin.customer.firstName} ${twin.customer.lastName}.`)
    }
    // Modo acorde al plan: un plan PPPoE necesita usuario y uno de cola simple, IP.
    const mode = ppp ? 'PPPoE' : s.mode === 'PPPoE' ? 'STATIC_IP' : s.mode
    await prisma.service.update({ where: { id: s.id }, data: { ...next, mode } })
    await audit({
      tenantId: user.tenantId,
      userId: user.id,
      action: 'service.sync_data',
      entity: 'Service',
      entityId: s.id,
      details: { routerId: next.routerId, pppoeUser: next.pppoeUser, ipAddress: next.ipAddress, passwordChanged: !!(ppp && d.pppoePassword) },
    })
    revalidatePath(PATH)
    return { ok: true, message: 'Datos guardados. Pulsa «Sincronizar» para aplicarlos en el router.' }
  } catch (error) {
    return toActionError(error)
  }
}
