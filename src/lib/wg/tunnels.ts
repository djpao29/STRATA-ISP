import type { Router, RouterTunnel } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { audit } from '@/lib/audit'
import { decrypt, encrypt } from '@/lib/crypto'
import { connectionFor } from '@/lib/mikrotik/connection'
import { getSystemInfo } from '@/lib/mikrotik/routeros'
import { RouterOSError, rosGet, rosGetOptional, rosWrite, type RouterConnection } from '@/lib/mikrotik/client'
import { generateKeyPair } from '@/lib/wireguard'
import { AgentUnavailable, agentDown, agentHealth, agentStatus, agentUp, type AgentTunnel, type TunnelSpec } from './agent'
import { guessRouterAddress, isIpv4, maskKey, MAX_SLOT, mappedAddress, parseWgConfig, type WgClientConfig } from './config'

type User = { id: string; tenantId: string }
type Peer = Record<string, string>

/** Un túnel sin handshake en 3 minutos se da por caído (WireGuard renueva la sesión cada 2). */
export const HANDSHAKE_FRESH_SEC = 180

// ── Lectura y duplicados ────────────────────────────────────────────────────

async function duplicateOf(tenantId: string, c: WgClientConfig, exceptRouterId?: string) {
  const sameKey = await prisma.routerTunnel.findFirst({
    where: { publicKey: c.publicKey, status: { not: 'REVOKED' }, ...(exceptRouterId ? { routerId: { not: exceptRouterId } } : {}) },
    include: { router: { select: { name: true, tenantId: true } } },
  })
  if (sameKey) return sameKey.router.tenantId === tenantId ? `Este QR ya está registrado en el router «${sameKey.router.name}».` : 'Este QR ya está registrado en otra empresa.'
  if (!exceptRouterId) {
    const sameRouter = await prisma.routerTunnel.findFirst({
      where: { tenantId, peerPublicKey: c.peerPublicKey, status: { not: 'REVOKED' } },
      include: { router: { select: { name: true } } },
    })
    if (sameRouter) return `Ese MikroTik ya está registrado como «${sameRouter.router.name}». Para cambiar su configuración usa «Reemplazar QR» en ese router.`
  }
  return null
}

/** Lo que se muestra tras leer el QR: nunca la clave privada. */
export async function previewQr(user: User, text: string) {
  const c = parseWgConfig(text)
  const [duplicate, health] = await Promise.all([duplicateOf(user.tenantId, c), agentHealth()])
  return {
    publicKey: c.publicKey,
    privateKey: maskKey(c.privateKey),
    peerPublicKey: c.peerPublicKey,
    addresses: c.addresses,
    dns: c.dns,
    endpoint: `${c.endpointHost}:${c.endpointPort}`,
    endpointHost: c.endpointHost,
    endpointPort: c.endpointPort,
    allowedIPs: c.allowedIPs,
    keepalive: c.keepalive,
    listenPort: c.listenPort,
    hasPresharedKey: !!c.presharedKey,
    routerAddress: guessRouterAddress(c),
    duplicate,
    agent: health,
  }
}

// ── Túnel ───────────────────────────────────────────────────────────────────

function specOf(t: Pick<RouterTunnel, 'privateKeyEnc' | 'peerPublicKey' | 'presharedKeyEnc' | 'endpointHost' | 'endpointPort' | 'keepalive' | 'address' | 'routerAddress'>): TunnelSpec {
  if (!t.privateKeyEnc) throw new Error('El túnel está revocado.')
  return {
    privateKey: decrypt(t.privateKeyEnc),
    peerPublicKey: t.peerPublicKey,
    presharedKey: t.presharedKeyEnc ? decrypt(t.presharedKeyEnc) : null,
    endpointHost: t.endpointHost,
    endpointPort: t.endpointPort,
    keepalive: t.keepalive,
    address: t.address,
    routerAddress: t.routerAddress,
  }
}

async function freeSlot() {
  const used = new Set((await prisma.routerTunnel.findMany({ where: { slot: { not: null } }, select: { slot: true } })).map((t) => t.slot))
  for (let n = 1; n <= MAX_SLOT; n++) if (!used.has(n)) return n
  throw new Error(`Este servidor ya tiene ${MAX_SLOT} túneles por QR: revoca alguno antes de agregar otro.`)
}

const fresh = (t?: AgentTunnel) => !!t?.latestHandshake && Date.now() / 1000 - t.latestHandshake < HANDSHAKE_FRESH_SEC

/** Espera el primer handshake del túnel (el keepalive lo provoca al instante). */
async function waitHandshake(slot: number, peerPublicKey: string, ms = 20_000) {
  const until = Date.now() + ms
  let last: AgentTunnel | undefined
  while (Date.now() < until) {
    last = (await agentStatus()).find((t) => t.slot === slot && t.peerPublicKey === peerPublicKey)
    if (fresh(last)) return last
    await new Promise((r) => setTimeout(r, 1000))
  }
  return last && fresh(last) ? last : null
}

async function saveStatus(id: string, t: AgentTunnel | undefined, extra: Partial<RouterTunnel> = {}) {
  await prisma.routerTunnel.update({
    where: { id },
    data: {
      lastCheckedAt: new Date(),
      ...(t
        ? {
            lastHandshakeAt: t.latestHandshake ? new Date(t.latestHandshake * 1000) : undefined,
            rxBytes: BigInt(t.rx),
            txBytes: BigInt(t.tx),
            currentEndpoint: t.endpoint,
          }
        : {}),
      ...extra,
    },
  })
}

const noHandshake = (t: Pick<RouterTunnel, 'endpointHost' | 'endpointPort'>) =>
  `El router no respondió por WireGuard en ${t.endpointHost}:${t.endpointPort}. Revisa que el peer siga habilitado en el MikroTik, que la interfaz WireGuard esté activa y que el puerto UDP ${t.endpointPort} llegue al router desde este servidor. Falta completar el aprovisionamiento.`

// ── Router por la API, a través del túnel ──────────────────────────────────

/** El peer de esta clave en el router (lo confirma desde el otro lado del túnel). */
async function routerPeer(conn: RouterConnection, publicKey: string) {
  const peers = await rosGet<Peer[]>(conn, '/interface/wireguard/peers', undefined, { 'public-key': publicKey })
  return peers.find((p) => p['public-key'] === publicKey) ?? null
}

type ApiResult = { ok: true; identity: string | null; model: string | null; osVersion: string; peer: Peer | null } | { ok: false; error: string }

async function checkApi(router: Router, publicKey: string): Promise<ApiResult> {
  const conn = connectionFor(router, 10)
  try {
    const info = await getSystemInfo(conn)
    const peer = await routerPeer(conn, publicKey).catch(() => null)
    await prisma.router.update({
      where: { id: router.id },
      data: { status: 'ONLINE', identity: info.identity, model: info.model, osVersion: info.osVersion, latencyMs: info.latencyMs, lastSeenAt: new Date(), lastCheckedAt: new Date(), lastError: null, failCount: 0 },
    })
    return { ok: true, identity: info.identity, model: info.model, osVersion: info.osVersion, peer }
  } catch (e) {
    const msg = e instanceof RouterOSError ? e.message : e instanceof Error ? e.message : String(e)
    await prisma.router.update({ where: { id: router.id }, data: { status: 'OFFLINE', lastCheckedAt: new Date(), lastError: msg } })
    return { ok: false, error: msg }
  }
}

const peerData = (p: Peer | null) =>
  p ? { routerPeerName: p.name || p.comment || null, routerInterface: p.interface ?? null, routerPeerDynamic: p.dynamic === 'true' } : {}

function apiLine(api: ApiResult, router: Pick<Router, 'port' | 'useHttps'>) {
  if (!api.ok) {
    return `El túnel está arriba, pero la API no respondió (${api.error}). Revisa en el MikroTik el servicio ${router.useHttps ? 'www-ssl' : 'www'} (puerto ${router.port}), el usuario y la contraseña, y que el firewall acepte la IP del túnel.`
  }
  const peer = api.peer ? ` El router confirma el peer «${api.peer.name || api.peer.comment || api.peer.interface}»${api.peer.disabled === 'true' ? ' (deshabilitado)' : ''}.` : ''
  return `API conectada: ${api.identity ?? 'MikroTik'} · ${api.model ?? ''} · RouterOS ${api.osVersion}.${peer}`
}

// ── Registro ────────────────────────────────────────────────────────────────

export type RegisterInput = {
  text: string
  name: string
  routerAddress: string
  username: string
  password: string
  port: number
  useHttps: boolean
  verifyTls: boolean
  monitoringEnabled: boolean
}

export class DuplicateError extends Error {}

/**
 * Registra el router: guarda la configuración (claves cifradas), levanta el túnel en este servidor, espera el
 * handshake y prueba la API del router por el túnel. Si el túnel no sube, el router queda guardado como
 * pendiente y se dice qué falta: nunca se da por conectado sin comprobarlo.
 */
export async function registerFromQr(user: User, input: RegisterInput) {
  const c = parseWgConfig(input.text)
  const dup = await duplicateOf(user.tenantId, c)
  if (dup) throw new DuplicateError(dup)
  if (!isIpv4(input.routerAddress)) throw new Error('La IP del router en el túnel debe ser una IPv4.')
  if (input.routerAddress === c.address) throw new Error('La IP del router no puede ser la misma del cliente.')
  if (await prisma.router.count({ where: { tenantId: user.tenantId, name: input.name } })) throw new DuplicateError(`Ya hay un router llamado «${input.name}».`)

  let created: { router: Router; tunnel: RouterTunnel } | null = null
  for (let attempt = 0; !created && attempt < 3; attempt++) {
    const slot = await freeSlot()
    try {
      created = await prisma.$transaction(async (tx) => {
        const router = await tx.router.create({
          data: {
            tenantId: user.tenantId,
            name: input.name,
            host: mappedAddress(slot),
            port: input.port,
            useHttps: input.useHttps,
            verifyTls: input.verifyTls,
            username: input.username,
            passwordEnc: encrypt(input.password),
            monitoringEnabled: input.monitoringEnabled,
            type: 'MIKROTIK',
          },
        })
        const tunnel = await tx.routerTunnel.create({
          data: {
            tenantId: user.tenantId,
            routerId: router.id,
            slot,
            privateKeyEnc: encrypt(c.privateKey),
            publicKey: c.publicKey,
            peerPublicKey: c.peerPublicKey,
            presharedKeyEnc: c.presharedKey ? encrypt(c.presharedKey) : null,
            address: c.address,
            addresses: c.addresses.join(', '),
            dns: c.dns.join(', ') || null,
            endpointHost: c.endpointHost,
            endpointPort: c.endpointPort,
            allowedIPs: c.allowedIPs.join(', ') || null,
            keepalive: c.keepalive,
            listenPort: c.listenPort,
            routerAddress: input.routerAddress,
          },
        })
        return { router, tunnel }
      })
    } catch (e) {
      // Otro registro tomó el mismo número de túnel al mismo tiempo: se prueba con el siguiente.
      if (!(e instanceof Error && /Unique constraint failed[\s\S]*slot/.test(e.message))) throw e
    }
  }
  if (!created) throw new Error('No se pudo asignar un número de túnel. Inténtalo de nuevo.')
  const { router, tunnel } = created
  await audit({
    tenantId: user.tenantId,
    userId: user.id,
    action: 'router.register_qr',
    entity: 'Router',
    entityId: router.id,
    details: { endpoint: `${c.endpointHost}:${c.endpointPort}`, address: c.address, routerAddress: input.routerAddress, publicKey: c.publicKey },
  })
  return { router, ...(await connect(router, tunnel)) }
}

/** Levanta el túnel y comprueba handshake y API. Devuelve un resumen honesto para el usuario. */
async function connect(router: Router, tunnel: RouterTunnel): Promise<{ status: 'UP' | 'PENDING' | 'DOWN'; message: string; apiOk: boolean }> {
  try {
    const r = await agentUp(tunnel.slot!, specOf(tunnel))
    if (r.warnings.length) console.warn('[wireguard] avisos al levantar el túnel', tunnel.slot, r.warnings)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    await saveStatus(tunnel.id, undefined, { status: 'PENDING', lastError: msg })
    return { status: 'PENDING', apiOk: false, message: `Router guardado, pero el túnel no se pudo abrir: ${msg}` }
  }
  const hs = await waitHandshake(tunnel.slot!, tunnel.peerPublicKey)
  if (!hs) {
    const st = (await agentStatus().catch(() => [])).find((t) => t.slot === tunnel.slot)
    const msg = noHandshake(tunnel)
    await saveStatus(tunnel.id, st, { status: tunnel.lastHandshakeAt ? 'DOWN' : 'PENDING', lastError: msg })
    return { status: tunnel.lastHandshakeAt ? 'DOWN' : 'PENDING', apiOk: false, message: msg }
  }
  const api = await checkApi(router, tunnel.publicKey)
  await saveStatus(tunnel.id, hs, { status: 'UP', lastError: api.ok ? null : api.error, ...(api.ok ? peerData(api.peer) : {}) })
  const ago = Math.max(0, Math.round(Date.now() / 1000 - hs.latestHandshake))
  return { status: 'UP', apiOk: api.ok, message: `Túnel WireGuard conectado (último handshake hace ${ago} s).  ${apiLine(api, router)}` }
}

async function ownTunnel(user: User, routerId: string) {
  const t = await prisma.routerTunnel.findFirst({ where: { routerId, tenantId: user.tenantId }, include: { router: true } })
  if (!t) throw new Error('Ese router no se registró por QR de WireGuard.')
  return t
}

/** «Comprobar»: estado real del túnel y de la API. Si el túnel no está en el agente (reinicio), lo vuelve a levantar. */
export async function checkTunnel(user: User, routerId: string) {
  const t = await ownTunnel(user, routerId)
  if (t.status === 'REVOKED' || !t.slot) throw new Error('El túnel de este router está revocado. Escanea un QR nuevo con «Reemplazar QR».')
  const present = (await agentStatus()).find((a) => a.slot === t.slot && a.peerPublicKey === t.peerPublicKey)
  if (!present || !fresh(present)) return connect(t.router, t)
  const api = await checkApi(t.router, t.publicKey)
  // Tráfico leído después de usar la API, para que lo mostrado esté al día.
  const after = (await agentStatus().catch(() => [])).find((a) => a.slot === t.slot && a.peerPublicKey === t.peerPublicKey) ?? present
  await saveStatus(t.id, after, { status: 'UP', lastError: api.ok ? null : api.error, ...(api.ok ? peerData(api.peer) : {}) })
  return { status: 'UP' as const, apiOk: api.ok, message: `Túnel conectado. ${apiLine(api, t.router)}` }
}

// ── Reemplazar, regenerar y revocar ─────────────────────────────────────────

/**
 * Cambia la configuración del túnel por la de otro QR del mismo MikroTik (por ejemplo, un usuario de
 * Back To Home nuevo). Primero prueba la nueva; si no conecta, vuelve a la anterior sin perder nada.
 */
export async function replaceQr(user: User, routerId: string, text: string, routerAddress?: string) {
  const t = await ownTunnel(user, routerId)
  const c = parseWgConfig(text)
  if (c.peerPublicKey !== t.peerPublicKey) {
    throw new Error('Ese QR es de otro MikroTik (la clave pública del router no coincide). Para otro router usa «Agregar router».')
  }
  const dup = await duplicateOf(user.tenantId, c, routerId)
  if (dup) throw new DuplicateError(dup)
  if (c.publicKey === t.publicKey && t.status !== 'REVOKED') throw new DuplicateError('Es el mismo QR que ya usa este router.')
  const addr = routerAddress && isIpv4(routerAddress) ? routerAddress : t.routerAddress
  const slot = t.slot ?? (await freeSlot())
  const next = {
    privateKeyEnc: encrypt(c.privateKey),
    publicKey: c.publicKey,
    presharedKeyEnc: c.presharedKey ? encrypt(c.presharedKey) : null,
    address: c.address,
    addresses: c.addresses.join(', '),
    dns: c.dns.join(', ') || null,
    endpointHost: c.endpointHost,
    endpointPort: c.endpointPort,
    allowedIPs: c.allowedIPs.join(', ') || null,
    keepalive: c.keepalive,
    listenPort: c.listenPort,
    routerAddress: addr,
  }
  await agentUp(slot, specOf({ ...t, ...next }))
  const hs = await waitHandshake(slot, t.peerPublicKey)
  if (!hs) {
    // Se vuelve a la configuración que funcionaba.
    if (t.slot && t.privateKeyEnc) await agentUp(t.slot, specOf(t)).catch(() => {})
    else await agentDown(slot).catch(() => {})
    throw new Error(`No se guardó nada: con el QR nuevo ${noHandshake(next).charAt(0).toLowerCase()}${noHandshake(next).slice(1)}`)
  }
  const updated = await prisma.routerTunnel.update({
    where: { id: t.id },
    data: { ...next, slot, status: 'UP', revokedAt: null, lastError: null },
  })
  if (t.router.host !== mappedAddress(slot)) await prisma.router.update({ where: { id: routerId }, data: { host: mappedAddress(slot) } })
  await audit({ tenantId: user.tenantId, userId: user.id, action: 'router.replace_qr', entity: 'Router', entityId: routerId, details: { from: t.publicKey, to: c.publicKey } })
  const api = await checkApi({ ...t.router, host: mappedAddress(slot) }, updated.publicKey)
  await saveStatus(t.id, hs, api.ok ? peerData(api.peer) : {})
  const old = t.routerPeerDynamic
    ? ' Si ya no usas el QR anterior, bórralo en el MikroTik (IP › Cloud › Back To Home Users).'
    : ' Si ya no usas el QR anterior, deshabilita su peer en el MikroTik.'
  return { message: `QR reemplazado: túnel conectado. ${apiLine(api, t.router)}${old}` }
}

const ipToInt = (ip: string) => ip.split('.').reduce((a, o) => (a << 8) + Number(o), 0) >>> 0
const intToIp = (n: number) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.')

/** Primera IP libre de la red de la interfaz WireGuard del router (sin la del router ni las de sus peers). */
export function freeTunnelAddress(routerCidr: string, used: string[]) {
  const m = /^([\d.]+)\/(\d{1,2})$/.exec(routerCidr)
  if (!m || !isIpv4(m[1])) return null
  const prefix = Number(m[2])
  if (prefix > 30) return null
  const mask = (0xffffffff << (32 - prefix)) >>> 0
  const base = (ipToInt(m[1]) & mask) >>> 0
  const taken = new Set([m[1], ...used.flatMap((u) => u.split(',')).map((u) => u.trim().split('/')[0])].filter(isIpv4).map(ipToInt))
  for (let n = base + 2; n < base + 2 ** (32 - prefix) - 1; n++) if (!taken.has(n)) return intToIp(n)
  return null
}

/**
 * Claves nuevas sin cortar el acceso: crea en el router un peer nuevo (por la API, a través del túnel actual),
 * cambia el túnel a ese peer y lo comprueba; solo entonces deshabilita el peer anterior. Si algo falla,
 * vuelve al peer anterior y deshabilita el nuevo. Nada se borra en el router.
 */
export async function regenerateKeys(user: User, routerId: string) {
  const t = await ownTunnel(user, routerId)
  if (t.status === 'REVOKED' || !t.slot || !t.privateKeyEnc) throw new Error('El túnel está revocado: usa «Reemplazar QR».')
  const conn = connectionFor(t.router, 10)
  const peer = await routerPeer(conn, t.publicKey).catch((e) => {
    throw new Error(`No se pudo leer el router por el túnel (${e instanceof Error ? e.message : e}). Pulsa «Comprobar» primero.`)
  })
  if (!peer) throw new Error('El router no tiene un peer con la clave actual: pulsa «Comprobar» o usa «Reemplazar QR».')
  if (peer.dynamic === 'true') {
    throw new Error('Este peer lo crea Back To Home y no se puede cambiar por la API. Crea un usuario nuevo en IP › Cloud › Back To Home Users y escanea su QR con «Reemplazar QR».')
  }
  const iface = peer.interface
  const [addrs, peers] = await Promise.all([
    rosGet<Peer[]>(conn, '/ip/address', undefined, { interface: iface }),
    rosGet<Peer[]>(conn, '/interface/wireguard/peers', undefined, { interface: iface }),
  ])
  const net = addrs.find((a) => a.address?.split('/')[0] === t.routerAddress)?.address ?? addrs[0]?.address
  const newAddress = net ? freeTunnelAddress(net, peers.map((p) => p['allowed-address'] ?? '')) : null
  if (!newAddress) throw new Error(`No se encontró una IP libre en la red de ${iface} para el peer nuevo.`)

  const k = generateKeyPair()
  const created = await rosWrite<{ ret?: string } | Peer>(conn, 'PUT', '/interface/wireguard/peers', {
    interface: iface,
    'public-key': k.publicKey,
    'allowed-address': `${newAddress}/32`,
    comment: `WISPX panel (claves regeneradas ${new Date().toISOString().slice(0, 10)})`,
  })
  const newPeerId = (created as Peer)['.id'] ?? (await routerPeer(conn, k.publicKey))?.['.id']
  const next = { ...t, privateKeyEnc: encrypt(k.privateKey), address: newAddress, presharedKeyEnc: null }
  await agentUp(t.slot, specOf(next))
  const hs = await waitHandshake(t.slot, t.peerPublicKey)
  const api = hs ? await checkApi(t.router, k.publicKey) : null
  if (!hs || !api?.ok) {
    await agentUp(t.slot, specOf(t)).catch(() => {})
    if (newPeerId) await rosWrite(connectionFor(t.router, 10), 'PATCH', `/interface/wireguard/peers/${newPeerId}`, { disabled: 'yes' }).catch(() => {})
    throw new Error('Las claves nuevas no conectaron; se volvió a las anteriores y el peer nuevo quedó deshabilitado en el router.')
  }
  await rosWrite(conn, 'PATCH', `/interface/wireguard/peers/${peer['.id']}`, { disabled: 'yes' })
  await prisma.routerTunnel.update({
    where: { id: t.id },
    data: { privateKeyEnc: next.privateKeyEnc, publicKey: k.publicKey, presharedKeyEnc: null, address: newAddress, addresses: `${newAddress}/32`, status: 'UP', lastError: null, ...peerData(api.ok ? api.peer : null) },
  })
  await saveStatus(t.id, hs)
  await audit({ tenantId: user.tenantId, userId: user.id, action: 'router.wg_rekey', entity: 'Router', entityId: routerId, details: { from: t.publicKey, to: k.publicKey, address: newAddress } })
  return { message: `Claves regeneradas: el túnel usa el peer nuevo (${newAddress}) y el anterior quedó deshabilitado en ${t.router.name}.` }
}

/**
 * Revoca: cierra el túnel en este servidor y borra la clave privada guardada. Si se pide y el router responde,
 * también deshabilita su peer en el MikroTik (Back To Home: el usuario de Back To Home).
 */
export async function revokeTunnel(user: User, routerId: string, opts: { disableOnRouter: boolean }) {
  const t = await ownTunnel(user, routerId)
  if (t.status === 'REVOKED') throw new Error('Este túnel ya estaba revocado.')
  let routerNote = ''
  if (opts.disableOnRouter) {
    routerNote = await disableOnRouter(t).catch((e) => ` No se pudo deshabilitar en el MikroTik (${e instanceof Error ? e.message : e}): hazlo a mano.`)
  }
  if (t.slot) await agentDown(t.slot).catch((e) => (e instanceof AgentUnavailable ? null : Promise.reject(e)))
  await prisma.routerTunnel.update({
    where: { id: t.id },
    data: { status: 'REVOKED', revokedAt: new Date(), privateKeyEnc: null, presharedKeyEnc: null, slot: null, lastError: null },
  })
  await prisma.router.update({ where: { id: routerId }, data: { status: 'OFFLINE', lastError: 'Túnel WireGuard revocado' } })
  await audit({ tenantId: user.tenantId, userId: user.id, action: 'router.wg_revoke', entity: 'Router', entityId: routerId, details: { publicKey: t.publicKey, disableOnRouter: opts.disableOnRouter } })
  return { message: `Túnel revocado: el panel ya no puede entrar a ${t.router.name} y la clave privada se borró.${routerNote}` }
}

/**
 * Deshabilita en el router el peer de este túnel, usando el mismo túnel. El MikroTik lo corta en cuanto lo
 * deshabilita, así que su respuesta casi nunca llega: si la orden se queda sin respuesta y el router, que
 * respondía justo antes, ya no responde, es que el peer quedó deshabilitado.
 */
async function disableOnRouter(t: RouterTunnel & { router: Router }) {
  const conn = connectionFor(t.router, 10)
  const peer = await routerPeer(conn, t.publicKey)
  if (!peer) return ' El router ya no tenía ese peer.'
  let path = `/interface/wireguard/peers/${peer['.id']}`
  let what = `Peer «${peer.name || peer.comment || peer.interface}»`
  if (peer.dynamic === 'true') {
    const users = await rosGetOptional<Peer[]>(conn, '/ip/cloud/back-to-home-users')
    const bth = users?.find((u) => u['public-key'] === t.publicKey)
    if (!bth) return ' El peer es de Back To Home y no se encontró su usuario: bórralo a mano en IP › Cloud › Back To Home Users.'
    path = `/ip/cloud/back-to-home-users/${bth['.id']}`
    what = `Usuario de Back To Home «${bth.name}»`
  }
  const quick = { ...conn, timeoutMs: 5000 }
  try {
    await rosWrite(quick, 'PATCH', path, { disabled: 'yes' })
    return ` ${what} deshabilitado en ${t.router.name}.`
  } catch (e) {
    if (!(e instanceof RouterOSError && (e.kind === 'timeout' || e.kind === 'network'))) throw e
    const stillUp = await rosGet(quick, '/system/identity').then(() => true, () => false)
    if (stillUp) throw e
    return ` ${what} deshabilitado en ${t.router.name}: el router cortó el túnel en cuanto recibió la orden (por eso su respuesta ya no pudo volver).`
  }
}

/** Al borrar un router se cierra su túnel en este servidor. */
export async function closeTunnelOf(routerId: string) {
  const t = await prisma.routerTunnel.findUnique({ where: { routerId } })
  if (t?.slot) await agentDown(t.slot).catch(() => {})
}

// ── Segundo plano: restaurar túneles y actualizar su estado ────────────────

/**
 * Cada minuto: levanta los túneles que faltan en el agente (tras un reinicio del contenedor) y guarda
 * handshake, tráfico y endpoint actual de cada uno.
 */
export async function refreshTunnels() {
  const active = await prisma.routerTunnel.findMany({ where: { status: { not: 'REVOKED' }, slot: { not: null }, privateKeyEnc: { not: null } } })
  if (!active.length) return { checked: 0 }
  const health = await agentHealth()
  if (!health.ok) {
    await prisma.routerTunnel.updateMany({ where: { id: { in: active.map((t) => t.id) } }, data: { lastCheckedAt: new Date(), lastError: health.problem } })
    return { checked: 0, problem: health.problem }
  }
  let live = await agentStatus()
  for (const t of active) {
    if (!live.some((a) => a.slot === t.slot && a.peerPublicKey === t.peerPublicKey)) {
      await agentUp(t.slot!, specOf(t)).catch((e) => console.error('[wireguard] no se pudo restaurar el túnel', t.slot, e instanceof Error ? e.message : e))
    }
  }
  live = await agentStatus()
  for (const t of active) {
    const a = live.find((x) => x.slot === t.slot && x.peerPublicKey === t.peerPublicKey)
    const status = fresh(a) ? 'UP' : a?.latestHandshake || t.lastHandshakeAt ? 'DOWN' : 'PENDING'
    await saveStatus(t.id, a, { status, lastError: status === 'UP' ? (t.lastError?.startsWith('El router no respondió') ? null : t.lastError) : noHandshake(t) })
  }
  return { checked: active.length }
}

type G = { __wispxTunnels?: NodeJS.Timeout }
export function startTunnels() {
  const g = globalThis as G
  if (g.__wispxTunnels || process.env.WG_TUNNELS_ENABLED === 'false') return
  const tick = () => refreshTunnels().catch((e) => console.error('[wireguard]', e instanceof Error ? e.message : e))
  setTimeout(tick, 5_000).unref()
  g.__wispxTunnels = setInterval(tick, 60_000)
  g.__wispxTunnels.unref()
}
