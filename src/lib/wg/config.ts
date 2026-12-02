import { createPrivateKey, createPublicKey } from 'crypto'

/**
 * Configuración de cliente WireGuard (la que muestra el MikroTik en «Client Config» y en su QR):
 *
 *   [Interface]  PrivateKey, Address, DNS, ListenPort
 *   [Peer]       PublicKey, PresharedKey, AllowedIPs, Endpoint, PersistentKeepalive
 *
 * El servidor del panel hace de cliente: con esa configuración abre un túnel hacia el router y llega a su API.
 */

export const isWgKey = (k: string) => /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw480]=$/.test(k)

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/
export const isIpv4 = (s: string) => IPV4.test(s)
const HOSTNAME = /^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/
const IPV6 = /^[0-9A-Fa-f:.]{2,45}$/

export type WgClientConfig = {
  privateKey: string
  /** Derivada de la clave privada: es la que el router tiene registrada en su peer. */
  publicKey: string
  /** IPv4 del cliente en el túnel, sin prefijo, y su prefijo. */
  address: string
  prefix: number
  /** Todas las direcciones tal como venían (incluida IPv6). */
  addresses: string[]
  dns: string[]
  listenPort: number | null
  peerPublicKey: string
  presharedKey: string | null
  allowedIPs: string[]
  endpointHost: string
  endpointPort: number
  keepalive: number | null
}

export class WgConfigError extends Error {}

const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex')

/** Clave pública WireGuard (Curve25519) de una clave privada en base64. */
export function publicKeyOf(privateKey: string) {
  const raw = Buffer.from(privateKey, 'base64')
  if (raw.length !== 32) throw new WgConfigError('Clave privada inválida.')
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw]), format: 'der', type: 'pkcs8' })
  return createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')
}

/** «abcd…wxyz»: para mostrar una clave sin revelarla. */
export const maskKey = (k: string) => `${k.slice(0, 4)}…${k.slice(-4)}`

function splitEndpoint(v: string) {
  const m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(v) ?? /^([^:\s]+):(\d{1,5})$/.exec(v)
  if (!m) throw new WgConfigError(`Endpoint inválido: «${v}». Debe ser host:puerto.`)
  const host = m[1]
  const port = Number(m[2])
  if (!(isIpv4(host) || HOSTNAME.test(host) || (v.startsWith('[') && IPV6.test(host)))) throw new WgConfigError(`Endpoint inválido: «${host}».`)
  if (port < 1 || port > 65535) throw new WgConfigError('El puerto del Endpoint debe estar entre 1 y 65535.')
  return { host, port }
}

const list = (v?: string) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean)

/** Lee y valida el texto del QR. Lanza WgConfigError con un mensaje para el usuario si algo falta o está mal. */
export function parseWgConfig(text: string): WgClientConfig {
  const input = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').trim()
  if (!input) throw new WgConfigError('El QR está vacío.')
  if (!/^\s*\[Interface\]/im.test(input) || !/^\s*\[Peer\]/im.test(input)) {
    throw new WgConfigError('Este QR no es una configuración de WireGuard: le faltan las secciones [Interface] y [Peer].')
  }
  const sections: Array<{ name: string; values: Record<string, string> }> = []
  for (const [index, raw] of input.split('\n').entries()) {
    const n = index + 1
    const line = raw.replace(/\s[#;].*$/, '').trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const sec = /^\[(\w+)\]$/.exec(line)
    if (sec) {
      sections.push({ name: sec[1].toLowerCase(), values: {} })
      continue
    }
    const kv = /^([A-Za-z]+)\s*=\s*(.*)$/.exec(line)
    if (!kv || !sections.length) throw new WgConfigError(`La línea ${n} de la configuración no tiene el formato Clave = Valor.`)
    const key = kv[1].toLowerCase()
    const cur = sections[sections.length - 1].values
    // Address, DNS y AllowedIPs pueden repetirse en varias líneas.
    cur[key] = cur[key] && ['address', 'dns', 'allowedips'].includes(key) ? `${cur[key]}, ${kv[2]}` : kv[2].trim()
  }
  const ifaces = sections.filter((s) => s.name === 'interface')
  const peers = sections.filter((s) => s.name === 'peer')
  if (ifaces.length !== 1) throw new WgConfigError('La configuración debe tener una sola sección [Interface].')
  if (peers.length !== 1) throw new WgConfigError('La configuración debe tener un solo [Peer] (el router).')
  const i = ifaces[0].values
  const p = peers[0].values

  const missing = [
    !i.privatekey && 'PrivateKey',
    !i.address && 'Address',
    !p.publickey && 'PublicKey del [Peer]',
    !p.endpoint && 'Endpoint',
  ].filter(Boolean)
  if (missing.length) throw new WgConfigError(`Faltan datos obligatorios en el QR: ${missing.join(', ')}.`)

  if (!isWgKey(i.privatekey)) throw new WgConfigError('La PrivateKey del QR no es una clave WireGuard válida.')
  if (!isWgKey(p.publickey)) throw new WgConfigError('La PublicKey del [Peer] no es una clave WireGuard válida.')
  if (p.presharedkey && !isWgKey(p.presharedkey)) throw new WgConfigError('La PresharedKey no es una clave WireGuard válida.')

  const addresses = list(i.address)
  const v4 = addresses.map((a) => /^([\d.]+)(?:\/(\d{1,2}))?$/.exec(a)).find((m) => m && isIpv4(m[1]))
  if (!v4) throw new WgConfigError('El QR no trae una dirección IPv4 para el túnel (Address).')
  const prefix = v4[2] ? Number(v4[2]) : 32
  if (prefix < 8 || prefix > 32) throw new WgConfigError('El prefijo de Address debe estar entre /8 y /32.')

  const num = (v: string | undefined, name: string, min: number, max: number) => {
    if (v === undefined || v === '' || v.toLowerCase() === 'off') return null
    if (!/^\d+$/.test(v) || Number(v) < min || Number(v) > max) throw new WgConfigError(`${name} inválido: «${v}».`)
    return Number(v)
  }
  const ep = splitEndpoint(p.endpoint)
  const publicKey = publicKeyOf(i.privatekey)
  if (publicKey === p.publickey) throw new WgConfigError('La PublicKey del [Peer] es la del propio cliente: el QR está mal generado.')

  return {
    privateKey: i.privatekey,
    publicKey,
    address: v4[1],
    prefix,
    addresses,
    dns: list(i.dns),
    listenPort: num(i.listenport, 'ListenPort', 1, 65535),
    peerPublicKey: p.publickey,
    presharedKey: p.presharedkey || null,
    allowedIPs: list(p.allowedips),
    endpointHost: ep.host,
    endpointPort: ep.port,
    keepalive: num(p.persistentkeepalive, 'PersistentKeepalive', 0, 65535),
  }
}

const ipToInt = (ip: string) => ip.split('.').reduce((a, o) => (a << 8) + Number(o), 0) >>> 0
const intToIp = (n: number) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.')

/**
 * IP del router dentro del túnel, para llegar a su API. El MikroTik pone su propia IP del túnel como DNS
 * (Back To Home: 192.168.216.1). Si no hay DNS y la red es mayor que /32, se propone la primera IP de la red.
 * null si no se puede deducir: el usuario la escribe.
 */
export function guessRouterAddress(c: Pick<WgClientConfig, 'address' | 'prefix' | 'dns'>) {
  const dns = c.dns.find(isIpv4)
  if (dns && dns !== c.address) return dns
  if (c.prefix <= 30) {
    const mask = (0xffffffff << (32 - c.prefix)) >>> 0
    const first = intToIp(((ipToInt(c.address) & mask) >>> 0) + 1)
    if (first !== c.address) return first
  }
  return null
}

/** Dirección local (169.254.250.N) por la que el panel llega al router N: el agente la traduce a su IP en el túnel. */
export const mappedAddress = (slot: number) => `169.254.250.${slot}`
export const MAX_SLOT = 250
