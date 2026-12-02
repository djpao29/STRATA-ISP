import http from 'http'
import fs from 'fs'

/**
 * Cliente del agente WireGuard del contenedor (docker/wg-agent.cjs), por un socket Unix local.
 * La app no tiene permisos de red: el agente (root, NET_ADMIN) crea y quita las interfaces.
 */

const SOCKET = () => process.env.WG_AGENT_SOCKET || '/run/wispx-wg/agent.sock'

export type AgentTunnel = { slot: number; peerPublicKey: string; endpoint: string | null; latestHandshake: number; rx: number; tx: number }
export type TunnelSpec = {
  privateKey: string
  peerPublicKey: string
  presharedKey: string | null
  endpointHost: string
  endpointPort: number
  keepalive: number | null
  address: string
  routerAddress: string
}

export class AgentUnavailable extends Error {}

function call<T>(method: string, path: string, body?: unknown, timeoutMs = 20_000): Promise<T> {
  const socketPath = SOCKET()
  if (process.platform === 'win32' || !fs.existsSync(socketPath)) {
    return Promise.reject(
      new AgentUnavailable(
        'Este servidor no puede abrir túneles WireGuard: falta el agente WireGuard (solo existe en el contenedor Docker de Linux con NET_ADMIN).'
      )
    )
  }
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body)
    const req = http.request({ socketPath, path, method, headers: data ? { 'Content-Type': 'application/json' } : {}, timeout: timeoutMs }, (res) => {
      let raw = ''
      res.on('data', (c) => (raw += c))
      res.on('end', () => {
        let parsed: Record<string, unknown> = {}
        try {
          parsed = raw ? JSON.parse(raw) : {}
        } catch {
          return reject(new Error('Respuesta inválida del agente WireGuard.'))
        }
        if ((res.statusCode ?? 500) >= 400) {
          const msg = String(parsed.error ?? `error ${res.statusCode}`)
          return reject(res.statusCode === 503 ? new AgentUnavailable(`Este servidor no puede abrir túneles WireGuard: ${msg}`) : new Error(`Agente WireGuard: ${msg}`))
        }
        resolve(parsed as T)
      })
    })
    req.on('timeout', () => req.destroy(new Error('El agente WireGuard no respondió a tiempo.')))
    req.on('error', (e) => reject(/ENOENT|ECONNREFUSED|EACCES/.test(String((e as NodeJS.ErrnoException).code)) ? new AgentUnavailable(`Este servidor no puede abrir túneles WireGuard: agente no disponible (${(e as NodeJS.ErrnoException).code}).`) : e))
    if (data) req.write(data)
    req.end()
  })
}

export async function agentHealth(): Promise<{ ok: boolean; problem: string | null }> {
  try {
    const r = await call<{ ok: boolean; problem: string | null }>('GET', '/health', undefined, 5000)
    return { ok: r.ok, problem: r.problem }
  } catch (e) {
    return { ok: false, problem: e instanceof Error ? e.message : String(e) }
  }
}

export const agentStatus = async () => (await call<{ tunnels: AgentTunnel[] }>('GET', '/status')).tunnels

export const agentUp = (slot: number, spec: TunnelSpec) => call<{ ok: true; warnings: string[] }>('PUT', `/tunnels/${slot}`, spec)

export const agentDown = (slot: number) => call<{ ok: true }>('DELETE', `/tunnels/${slot}`)
