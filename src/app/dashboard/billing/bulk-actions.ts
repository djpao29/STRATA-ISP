'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { requireActionUser } from '@/lib/session'
import { toActionError } from '@/lib/actions'
import { changeDates, deleteInvoices, previewDates, previewDelete, previewRegenerate, regenerateInvoices, type DatesOptions, type InvoiceTarget, type RegenerateOptions } from '@/lib/invoice-bulk'

const targetSchema = z.object({ ids: z.array(z.string().max(64)).max(2000).optional(), filter: z.string().max(2000).optional() })
const optionsSchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Elige el mes que se factura'),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Elige la fecha límite de pago'),
  suspendDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  suspendMode: z.enum(['zone', 'date', 'none']).optional(),
  amount: z.enum(['same', 'plan']),
  deleteSelected: z.boolean(),
  moveWithPayments: z.boolean(),
  notify: z.boolean(),
})

async function ctx() {
  const user = await requireActionUser('billing')
  return { user, tenant: { id: user.tenantId, timezone: user.tenant.timezone } }
}

const fail = (e: unknown) => ({ error: toActionError(e).error ?? 'Error inesperado' })

const refresh = () => {
  revalidatePath('/dashboard/billing')
  revalidatePath('/dashboard/customers')
}

export async function previewBulkDelete(target: InvoiceTarget) {
  try {
    const { tenant } = await ctx()
    return { ok: true as const, ...(await previewDelete(tenant, targetSchema.parse(target))) }
  } catch (e) {
    return fail(e)
  }
}

export async function bulkDeleteInvoices(target: InvoiceTarget) {
  try {
    const { user, tenant } = await ctx()
    const r = await deleteInvoices(user, tenant, targetSchema.parse(target))
    refresh()
    return { ok: true as const, ...r }
  } catch (e) {
    return fail(e)
  }
}

export async function previewBulkRegenerate(target: InvoiceTarget, options: RegenerateOptions) {
  try {
    const { tenant } = await ctx()
    return { ok: true as const, ...(await previewRegenerate(tenant, targetSchema.parse(target), optionsSchema.parse(options))) }
  } catch (e) {
    return fail(e)
  }
}

export async function bulkRegenerateInvoices(target: InvoiceTarget, options: RegenerateOptions) {
  try {
    const { user, tenant } = await ctx()
    const r = await regenerateInvoices(user, tenant, targetSchema.parse(target), optionsSchema.parse(options))
    refresh()
    return { ok: true as const, ...r }
  } catch (e) {
    return fail(e)
  }
}

const datesSchema = z.object({
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida').nullable().optional(),
  suspend: z.enum(['keep', 'zone', 'date', 'none']),
  suspendDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida').nullable().optional(),
})

export async function previewBulkDates(target: InvoiceTarget, options: DatesOptions) {
  try {
    const { tenant } = await ctx()
    return { ok: true as const, ...(await previewDates(tenant, targetSchema.parse(target), datesSchema.parse(options))) }
  } catch (e) {
    return fail(e)
  }
}

export async function bulkChangeDates(target: InvoiceTarget, options: DatesOptions, acceptImmediateCuts: boolean) {
  try {
    const { user, tenant } = await ctx()
    const r = await changeDates(user, tenant, targetSchema.parse(target), datesSchema.parse(options), { acceptImmediateCuts: acceptImmediateCuts === true })
    refresh()
    return { ok: true as const, ...r }
  } catch (e) {
    return fail(e)
  }
}
