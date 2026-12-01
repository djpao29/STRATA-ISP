import { describe, expect, it } from 'vitest'
import { encodeQuery } from './client'
import { compare, configProblem, queueDiffs, type Snapshot, type SyncService } from './sync'

const plan = { name: 'P10', kind: 'PPPOE' as const, upload: 10, download: 20, burst: null, priorityUp: 8, priorityDown: 8, pppProfile: 'P10' }
const ppp: SyncService = { name: 'Ana', code: 'C-000001', mode: 'PPPoE', ipAddress: null, pppoeUser: 'ana', password: 'clave-secreta', customerStatus: 'ACTIVE', suspendList: 'morosos', plan }
const que: SyncService = { ...ppp, mode: 'STATIC_IP', ipAddress: '10.0.0.5', pppoeUser: null, password: null, plan: { ...plan, kind: 'SIMPLE_QUEUE', burst: '20M/40M 8M/16M 10' } }
const snap = (o: Partial<Snapshot> = {}): Snapshot => ({ secrets: [], profiles: [{ name: 'P10', 'rate-limit': '10M/20M' }], queues: [], list: [], ...o })
const secret = { '.id': '*1', name: 'ana', password: 'clave-secreta', profile: 'P10', service: 'pppoe', disabled: 'false' }
const queue = { '.id': '*2', name: 'Ana', target: '10.0.0.5/32', dynamic: 'false', disabled: 'false', 'max-limit': '10000000/20000000', priority: '8/8', 'burst-limit': '20000000/40000000', 'burst-threshold': '8000000/16000000', 'burst-time': '10s/10s' }

describe('comparación PPPoE', () => {
  it('coincide', () => expect(compare(ppp, snap({ secrets: [secret] }))).toMatchObject({ state: 'SYNCED', exists: true, diffs: [], notes: [] }))
  it('no existe', () => expect(compare(ppp, snap())).toMatchObject({ state: 'PENDING', exists: false }))
  it('un usuario parecido no cuenta', () => expect(compare(ppp, snap({ secrets: [{ ...secret, name: 'ana2' }] })).exists).toBe(false))
  it('detecta perfil, clave, IP y estado, sin mostrar claves', () => {
    const r = compare({ ...ppp, ipAddress: '10.0.0.9' }, snap({ secrets: [{ ...secret, password: 'otra-clave', profile: 'X', disabled: 'true' }] }))
    expect(r.state).toBe('PENDING')
    expect(r.diffs).toHaveLength(3)
    expect(r.stateDiff).toMatch(/deshabilitado/)
    expect(JSON.stringify(r)).not.toMatch(/clave-secreta|otra-clave/)
  })
  it('un suspendido debe estar deshabilitado', () => {
    expect(compare({ ...ppp, customerStatus: 'SUSPENDED' }, snap({ secrets: [secret] }))).toMatchObject({ state: 'PENDING', stateDiff: expect.stringMatching(/suspendido/) })
    expect(compare({ ...ppp, customerStatus: 'SUSPENDED' }, snap({ secrets: [{ ...secret, disabled: 'true' }] })).state).toBe('SYNCED')
  })
  it('no toca usuarios de otro servicio (VPN)', () => expect(compare(ppp, snap({ secrets: [{ ...secret, service: 'l2tp' }] }))).toMatchObject({ state: 'ERROR' }))
  it('si el router oculta las claves lo avisa', () => {
    const { password: _hidden, ...rest } = secret
    expect(compare(ppp, snap({ secrets: [rest] }))).toMatchObject({ state: 'SYNCED', notes: [expect.stringMatching(/sensitive/)] })
  })
  it('el perfil compartido con otra velocidad solo se avisa', () =>
    expect(compare(ppp, snap({ secrets: [secret], profiles: [{ name: 'P10', 'rate-limit': '5M/5M' }] }))).toMatchObject({ state: 'SYNCED', notes: [expect.stringMatching(/comparten/)] }))
})

describe('comparación Simple Queue', () => {
  it('coincide aunque RouterOS escriba la velocidad en bits', () => expect(compare(que, snap({ queues: [queue] }))).toMatchObject({ state: 'SYNCED' }))
  it('detecta velocidad distinta', () => expect(compare(que, snap({ queues: [{ ...queue, 'max-limit': '5M/5M' }] })).diffs).toHaveLength(1))
  it('ignora las colas dinámicas', () => expect(compare(que, snap({ queues: [{ ...queue, dynamic: 'true' }] })).exists).toBe(false))
  it('no toca colas duplicadas ni de varias IP', () => {
    expect(compare(que, snap({ queues: [queue, { ...queue, '.id': '*3' }] })).state).toBe('ERROR')
    expect(compare(que, snap({ queues: [{ ...queue, target: '10.0.0.5/32,10.0.0.6/32' }] })).state).toBe('ERROR')
  })
  it('la lista de cortes debe coincidir con el estado', () => {
    const list = [{ list: 'morosos', address: '10.0.0.5' }]
    expect(compare(que, snap({ queues: [queue], list })).stateDiff).toMatch(/activo/)
    expect(compare({ ...que, customerStatus: 'SUSPENDED' }, snap({ queues: [queue], list })).state).toBe('SYNCED')
    expect(compare({ ...que, customerStatus: 'SUSPENDED' }, snap({ queues: [queue], list: [{ ...list[0], disabled: 'true' }] })).state).toBe('PENDING')
  })
  it('entiende los tiempos de ráfaga de RouterOS', () => {
    for (const t of ['10s/10s', '10/10', '00:00:10/00:00:10']) expect(queueDiffs(que.plan, { ...queue, 'burst-time': t })).toEqual([])
    expect(queueDiffs(que.plan, { ...queue, 'burst-time': '1m/1m' })).toHaveLength(1)
  })
})

it('exige los datos necesarios', () => {
  expect(configProblem({ ...ppp, pppoeUser: null })).toMatch(/usuario/)
  expect(configProblem({ ...que, ipAddress: null })).toMatch(/IP/)
  expect(configProblem({ ...ppp, plan: que.plan })).toMatch(/Simple Queue/)
  expect(configProblem({ ...que, mode: 'DHCP' })).toBeNull()
})

it('busca nombres con espacios y símbolos como los entiende RouterOS', () => {
  expect(encodeQuery({ name: 'PLAN 5 MEGAS+ñ&=' })).toBe('name=PLAN%205%20MEGAS%2B%C3%B1%26%3D')
})
