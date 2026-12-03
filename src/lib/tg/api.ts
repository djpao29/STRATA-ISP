/**
 * Cliente mínimo de la Bot API oficial de Telegram (https://core.telegram.org/bots/api).
 * El token va en la URL de cada llamada: nunca se escribe en registros ni en mensajes de error.
 * TELEGRAM_API_BASE solo se cambia en las pruebas (servidor simulado).
 */

export const API_BASE = () => (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/$/, '')

export const TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{30,60}$/

export type TgErrorKind =
  /** Token inválido o revocado. */
  | 'auth'
  /** El cliente bloqueó el bot, borró su cuenta o el chat no existe: no se le puede escribir. */
  | 'blocked'
  /** Pasajero (red, límite de envío, error del servidor): se puede reintentar. */
  | 'transient'
  /** El mensaje no es válido: reintentar no sirve. */
  | 'permanent'
  /** Otro proceso está leyendo las actualizaciones de este bot (409). */
  | 'conflict'

export class TgError extends Error {
  constructor(
    message: string,
    public kind: TgErrorKind,
    public retryAfterSec?: number
  ) {
    super(message)
  }
}

type ApiResponse<T> = { ok: boolean; result?: T; description?: string; error_code?: number; parameters?: { retry_after?: number } }

const hide = (text: string, token: string) => text.split(token).join('***')

export async function tgCall<T>(token: string, method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${API_BASE()}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    const msg = e instanceof Error ? (e.name === 'TimeoutError' ? 'Telegram no respondió a tiempo' : e.message) : 'Error de red'
    throw new TgError(`Sin conexión con Telegram: ${hide(msg, token)}`, 'transient')
  }
  let body: ApiResponse<T>
  try {
    body = (await res.json()) as ApiResponse<T>
  } catch {
    throw new TgError(`Respuesta inválida de Telegram (HTTP ${res.status})`, res.status >= 500 ? 'transient' : 'permanent')
  }
  if (body.ok) return body.result as T
  const code = body.error_code ?? res.status
  const desc = hide(body.description ?? `HTTP ${code}`, token)
  if (code === 401 || code === 404) throw new TgError('El token del bot no es válido o fue revocado', 'auth')
  if (code === 409) throw new TgError('Otro servidor está usando este mismo bot', 'conflict')
  if (code === 429) throw new TgError(`Telegram pidió esperar antes de seguir enviando (${body.parameters?.retry_after ?? '?'} s)`, 'transient', body.parameters?.retry_after)
  if (code === 403 || /chat not found|user is deactivated|bot was blocked/i.test(desc)) throw new TgError(`No se le puede escribir: ${desc}`, 'blocked')
  if (code >= 500) throw new TgError(`Error de Telegram: ${desc}`, 'transient')
  throw new TgError(`Telegram rechazó el mensaje: ${desc}`, 'permanent')
}

export type TgUser = { id: number; is_bot: boolean; first_name: string; last_name?: string; username?: string }
export type TgMessage = { message_id: number; chat: { id: number; type: string }; from?: TgUser; text?: string; date: number }
export type TgUpdate = { update_id: number; message?: TgMessage }

export const getMe = (token: string) => tgCall<TgUser>(token, 'getMe')

/** Sondeo corto: devuelve enseguida (el motor llama cada pocos segundos). */
export const getUpdates = (token: string, offset: number) =>
  tgCall<TgUpdate[]>(token, 'getUpdates', { offset, timeout: 0, limit: 50, allowed_updates: ['message'] })

export const sendMessage = (token: string, chatId: string, text: string, html = true) =>
  tgCall<TgMessage>(token, 'sendMessage', { chat_id: chatId, text, ...(html ? { parse_mode: 'HTML' } : {}), link_preview_options: { is_disabled: true } })

/** Si el bot tuviera un webhook puesto, getUpdates no funcionaría: se quita (sin perder los pendientes). */
export const deleteWebhook = (token: string) => tgCall<boolean>(token, 'deleteWebhook', { drop_pending_updates: false })
