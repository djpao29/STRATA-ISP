import { createHash } from 'crypto'
import { localNow } from '@/lib/dates'

/** Reglas de la cola y de protección del número (funciones puras, probadas con tests). */

export type Pace = {
  minDelaySec: number
  maxDelaySec: number
  randomDelay: boolean
  batchSize: number
  batchPauseMin: number
  startMinute: number
  endMinute: number
  days: number[]
  maxPerHour: number
  maxPerDay: number
}

/** ¿Se puede enviar ahora según los días y el horario (hora de la empresa)? El fin no se incluye. */
export function inWindow(s: Pick<Pace, 'startMinute' | 'endMinute' | 'days'>, timeZone: string, now: Date) {
  const l = localNow(timeZone, now)
  const minute = l.getUTCHours() * 60 + l.getUTCMinutes()
  return s.days.includes(l.getUTCDay()) && minute >= s.startMinute && minute < s.endMinute
}

/** Espera, en segundos, hasta el siguiente mensaje. `rand` en [0, 1). */
export function delaySeconds(s: Pick<Pace, 'minDelaySec' | 'maxDelaySec' | 'randomDelay'>, rand: number) {
  const max = Math.max(s.minDelaySec, s.maxDelaySec)
  return s.randomDelay ? s.minDelaySec + rand * (max - s.minDelaySec) : s.minDelaySec
}

/** Tras enviar un mensaje: cuándo puede salir el siguiente y cuántos van en la tanda. */
export function afterSend(s: Pace, sentInBatch: number, now: Date, rand: number) {
  const n = sentInBatch + 1
  const pause = s.batchSize > 0 && s.batchPauseMin > 0 && n >= s.batchSize
  const wait = pause ? s.batchPauseMin * 60 : delaySeconds(s, rand)
  return { sentInBatch: pause ? 0 : n, nextSendAt: new Date(now.getTime() + wait * 1000), pause }
}

/** Huella del texto: ignora mayúsculas, espacios y signos para reconocer mensajes repetidos. */
export function textHash(body: string) {
  const norm = body.toLowerCase().normalize('NFKC').replace(/\s+/g, ' ').trim()
  return createHash('sha256').update(norm).digest('hex').slice(0, 24)
}

const plain = (s: string) =>
  s
    .toUpperCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/** El cliente pide no recibir mensajes: solo si el mensaje entero es una de las palabras configuradas. */
export function isOptOut(body: string, keywords: string) {
  const text = plain(body)
  return !!text && keywords.split(',').map(plain).filter(Boolean).includes(text)
}

/** Reemplaza las variables conocidas; las desconocidas se dejan como están. */
export function render(body: string, vars: Record<string, string>) {
  return body.replace(/\{[a-z_]+\}/g, (m) => (m in vars ? vars[m] : m))
}

/** Teléfono internacional sin "+": entre 8 y 15 dígitos (E.164). */
export const validAddress = (a: string) => /^[1-9]\d{7,14}$/.test(a)

export type FailureKind = 'transient' | 'permanent' | 'restricted' | 'uncertain'

/**
 * Error al enviar.
 * - transient: no salió; se puede reintentar.
 * - permanent: nunca va a salir (p. ej. el número no tiene WhatsApp).
 * - restricted: WhatsApp limita la cuenta; se pausa todo de inmediato.
 * - uncertain: pudo salir; no se reintenta para no duplicarlo.
 */
export class WaSendError extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string
  ) {
    super(message)
  }
}

/** Clasifica el código de error con el que WhatsApp rechaza un mensaje. */
export function ackFailure(code: string): WaSendError {
  if (code === '463') return new WaSendError('restricted', 'WhatsApp limita los mensajes a contactos nuevos desde este número (463)')
  if (code === '475') return new WaSendError('restricted', 'WhatsApp restringió temporalmente este número (475)')
  if (['401', '403', '429'].includes(code)) return new WaSendError('restricted', `WhatsApp rechazó el envío por restricción o exceso (${code})`)
  return new WaSendError('permanent', `WhatsApp rechazó el mensaje (código ${code})`)
}

/** Qué hacer cuando se cierra la conexión, según el código de WhatsApp. */
export function onClose(code: number | undefined, linked: boolean): 'reconnect' | 'reconnect-now' | 'logged-out' | 'restricted' | 'replaced' | 'qr-expired' | 'bad-session' {
  if (code === 401) return 'logged-out'
  if (code === 403) return 'restricted'
  if (code === 440) return 'replaced'
  if (code === 515) return 'reconnect-now'
  if (code === 411 || code === 500) return 'bad-session'
  if (code === 408 && !linked) return 'qr-expired'
  return 'reconnect'
}

/** Espera antes de reconectar: 2 s, 4 s, 8 s… hasta 5 minutos, con variación. */
export function backoffMs(attempt: number, rand: number) {
  return Math.round(Math.min(300_000, 2000 * 2 ** Math.min(attempt, 10)) * (0.75 + rand * 0.5))
}

/** El estado de entrega solo avanza: un aviso atrasado no lo hace retroceder. */
export const STATUS_RANK: Record<string, number> = { QUEUED: 0, SENDING: 1, FAILED: 2, SENT: 3, DELIVERED: 4, READ: 5 }
