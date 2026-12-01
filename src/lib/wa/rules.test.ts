import { describe, expect, it } from 'vitest'
import { ackFailure, afterSend, backoffMs, delaySeconds, inWindow, isOptOut, onClose, render, textHash, validAddress } from './rules'

const pace = { minDelaySec: 20, maxDelaySec: 60, randomDelay: true, batchSize: 3, batchPauseMin: 10, startMinute: 480, endMinute: 1200, days: [1, 2, 3, 4, 5], maxPerHour: 60, maxPerDay: 300 }
const TZ = 'America/Santo_Domingo' // UTC-4

describe('horarios y días', () => {
  it('respeta la hora local de la empresa, sin incluir el fin', () => {
    expect(inWindow(pace, TZ, new Date('2026-12-01T11:59:00Z'))).toBe(false) // 07:59
    expect(inWindow(pace, TZ, new Date('2026-12-01T12:00:00Z'))).toBe(true) // 08:00
    expect(inWindow(pace, TZ, new Date('2026-12-01T23:59:00Z'))).toBe(true) // 19:59
    expect(inWindow(pace, TZ, new Date('2026-12-02T00:00:00Z'))).toBe(false) // 20:00 local
  })
  it('respeta los días con la fecha local', () => {
    expect(inWindow(pace, TZ, new Date('2026-12-05T15:00:00Z'))).toBe(false) // sábado
    // Lunes 00:30 UTC es domingo por la noche en la empresa.
    expect(inWindow({ ...pace, startMinute: 0, endMinute: 1440 }, TZ, new Date('2026-12-07T00:30:00Z'))).toBe(false)
  })
})

describe('intervalos y pausas', () => {
  it('el intervalo aleatorio queda entre el mínimo y el máximo', () => {
    expect(delaySeconds(pace, 0)).toBe(20)
    expect(delaySeconds(pace, 0.5)).toBe(40)
    for (let i = 0; i < 200; i++) {
      const d = delaySeconds(pace, Math.random())
      expect(d).toBeGreaterThanOrEqual(20)
      expect(d).toBeLessThan(60)
    }
  })
  it('sin aleatorio usa siempre el mínimo', () => expect(delaySeconds({ ...pace, randomDelay: false }, 0.9)).toBe(20))
  it('hace una pausa al completar la tanda y empieza otra', () => {
    const now = new Date('2026-12-01T15:00:00Z')
    expect(afterSend(pace, 0, now, 0)).toEqual({ sentInBatch: 1, nextSendAt: new Date('2026-12-01T15:00:20Z'), pause: false })
    expect(afterSend(pace, 2, now, 0)).toEqual({ sentInBatch: 0, nextSendAt: new Date('2026-12-01T15:10:00Z'), pause: true })
  })
})

describe('duplicados y bajas', () => {
  it('reconoce el mismo texto aunque cambien mayúsculas o espacios', () => {
    expect(textHash('Hola  Ana')).toBe(textHash(' hola ana\n'))
    expect(textHash('Hola Ana')).not.toBe(textHash('Hola Eva'))
  })
  it('solo da de baja si el mensaje entero es la palabra', () => {
    const kw = 'BAJA,STOP,NO MOLESTAR'
    expect(isOptOut(' baja. ', kw)).toBe(true)
    expect(isOptOut('No  molestar', kw)).toBe(true)
    expect(isOptOut('La señal está muy baja', kw)).toBe(false)
    expect(isOptOut('', kw)).toBe(false)
    expect(isOptOut('👍', kw)).toBe(false)
  })
  it('reemplaza solo variables conocidas', () => expect(render('Hola {nombre} {otra}', { '{nombre}': 'Ana' })).toBe('Hola Ana {otra}'))
})

describe('conexión y errores', () => {
  it('decide qué hacer según el código de cierre', () => {
    expect(onClose(515, true)).toBe('reconnect-now')
    expect(onClose(401, true)).toBe('logged-out')
    expect(onClose(403, true)).toBe('restricted')
    expect(onClose(440, true)).toBe('replaced')
    expect(onClose(408, false)).toBe('qr-expired')
    expect(onClose(408, true)).toBe('reconnect')
    expect(onClose(500, true)).toBe('bad-session')
    expect(onClose(undefined, true)).toBe('reconnect')
  })
  it('la espera crece y tiene tope', () => {
    expect(backoffMs(0, 0.5)).toBe(2000)
    expect(backoffMs(3, 0.5)).toBe(16000)
    expect(backoffMs(50, 1)).toBeLessThanOrEqual(375_000)
  })
  it('distingue restricción de rechazo', () => {
    expect(ackFailure('463').kind).toBe('restricted')
    expect(ackFailure('475').kind).toBe('restricted')
    expect(ackFailure('479').kind).toBe('permanent')
  })
  it('valida teléfonos internacionales', () => {
    expect(validAddress('18095550100')).toBe(true)
    expect(validAddress('0991234567')).toBe(false)
    expect(validAddress('lid:123')).toBe(false)
  })
})
