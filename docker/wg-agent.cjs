'use strict'
/**
 * Agente WireGuard del contenedor. Corre como root (lo arranca launcher.cjs) y es lo único con permiso
 * NET_ADMIN: la app (usuario sin privilegios) le pide por un socket local abrir o cerrar túneles.
 *
 * Cada router registrado por QR tiene un «slot» N y su propia interfaz wgqN. Como muchos MikroTik usan la
 * misma red de túnel (Back To Home: 192.168.216.0/24 en todos), la app no usa la IP real del router: usa
 * 169.254.250.N, que aquí se traduce (DNAT) a la IP del router y se envía por wgqN con una marca y una tabla
 * de rutas propias. Así dos routers con la misma IP no se pisan. Solo pasa por el túnel el tráfico de la app
 * hacia ese router (AllowedIPs del QR se ignora: nunca se desvía el resto del tráfico del servidor).
 *
 * Las claves nunca van en la línea de comandos ni en los registros: se pasan a `wg` en un archivo temporal en
 * memoria (/dev/shm), legible solo por root, que se borra en cuanto `wg` termina.
 */
const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { execFile } = require('child_process')

const KEYFILE = '@clave'
const SOCKET = process.env.WG_AGENT_SOCKET || '/run/wispx-wg/agent.sock'
const MAX_SLOT = 250
const KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw480]=$/
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/
const HOST = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/
const IPV6 = /^[0-9A-Fa-f:.]{2,45}$/

const iface = (slot) => `wgq${slot}`
const mapped = (slot) => `169.254.250.${slot}`
const mark = (slot) => String(0x5700 + slot)
const table = (slot) => String(5700 + slot)
const tag = (slot) => `wispx-wgq-${slot}`

/** Valida lo que llega por el socket. Devuelve el objeto limpio o lanza un Error con el motivo. */
function validate(slot, b) {
  if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOT) throw new Error('slot inválido')
  if (!b || typeof b !== 'object') throw new Error('cuerpo inválido')
  const host = String(b.endpointHost || '')
  if (!(IPV4.test(host) || HOST.test(host) || IPV6.test(host))) throw new Error('endpoint inválido')
  const out = {
    privateKey: String(b.privateKey || ''),
    peerPublicKey: String(b.peerPublicKey || ''),
    presharedKey: b.presharedKey ? String(b.presharedKey) : null,
    endpointHost: host,
    endpointPort: Number(b.endpointPort),
    keepalive: b.keepalive == null ? 25 : Number(b.keepalive),
    address: String(b.address || ''),
    routerAddress: String(b.routerAddress || ''),
  }
  if (!KEY.test(out.privateKey)) throw new Error('clave privada inválida')
  if (!KEY.test(out.peerPublicKey)) throw new Error('clave pública del router inválida')
  if (out.presharedKey && !KEY.test(out.presharedKey)) throw new Error('clave precompartida inválida')
  if (!Number.isInteger(out.endpointPort) || out.endpointPort < 1 || out.endpointPort > 65535) throw new Error('puerto inválido')
  if (!Number.isInteger(out.keepalive) || out.keepalive < 0 || out.keepalive > 65535) throw new Error('keepalive inválido')
  if (!IPV4.test(out.address)) throw new Error('dirección del cliente inválida')
  if (!IPV4.test(out.routerAddress)) throw new Error('dirección del router inválida')
  return out
}

const endpointArg = (c) => (IPV6.test(c.endpointHost) && c.endpointHost.includes(':') ? `[${c.endpointHost}]:${c.endpointPort}` : `${c.endpointHost}:${c.endpointPort}`)

/**
 * Comandos para levantar el túnel N. No llevan claves: en los pasos marcados con `stdin`, KEYFILE se cambia por
 * un archivo temporal con la clave.
 * Se exporta para las pruebas.
 */
function upPlan(slot, c) {
  const i = iface(slot)
  const ip = mapped(slot)
  return [
    { cmd: 'ip', args: ['link', 'add', i, 'type', 'wireguard'] },
    { cmd: 'wg', args: ['set', i, 'private-key', KEYFILE], stdin: 'privateKey' },
    {
      cmd: 'wg',
      args: [
        'set', i, 'peer', c.peerPublicKey,
        ...(c.presharedKey ? ['preshared-key', KEYFILE] : []),
        'endpoint', endpointArg(c),
        'persistent-keepalive', String(c.keepalive || 25),
        'allowed-ips', `${c.routerAddress}/32`,
      ],
      stdin: c.presharedKey ? 'presharedKey' : undefined,
    },
    { cmd: 'ip', args: ['address', 'add', `${c.address}/32`, 'dev', i] },
    { cmd: 'ip', args: ['link', 'set', i, 'mtu', '1420', 'up'] },
    // La app se conecta a 169.254.250.N: primero sale por wgqN con la IP del cliente como origen…
    { cmd: 'ip', args: ['route', 'replace', `${ip}/32`, 'dev', i, 'src', c.address] },
    // …se marca y se traduce a la IP real del router; con la marca, la tabla N la manda por wgqN.
    { cmd: 'ip', args: ['route', 'replace', `${c.routerAddress}/32`, 'dev', i, 'src', c.address, 'table', table(slot)] },
    { cmd: 'ip', args: ['rule', 'add', 'fwmark', mark(slot), 'lookup', table(slot), 'priority', String(1000 + slot)] },
    { cmd: 'iptables', args: ['-w', '-t', 'mangle', '-A', 'OUTPUT', '-d', `${ip}/32`, '-m', 'comment', '--comment', tag(slot), '-j', 'MARK', '--set-mark', mark(slot)] },
    { cmd: 'iptables', args: ['-w', '-t', 'nat', '-A', 'OUTPUT', '-d', `${ip}/32`, '-m', 'comment', '--comment', tag(slot), '-j', 'DNAT', '--to-destination', c.routerAddress] },
    // Zona de conntrack propia: dos routers con la misma IP no comparten conexiones.
    { cmd: 'iptables', args: ['-w', '-t', 'raw', '-A', 'OUTPUT', '-d', `${ip}/32`, '-m', 'comment', '--comment', tag(slot), '-j', 'CT', '--zone', String(slot)], optional: true },
    { cmd: 'iptables', args: ['-w', '-t', 'raw', '-A', 'PREROUTING', '-i', i, '-m', 'comment', '--comment', tag(slot), '-j', 'CT', '--zone', String(slot)], optional: true },
  ]
}

const SHM = fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir()

function exec(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 15000 }, (err, stdout, stderr) => {
      if (err) {
        const e = new Error(`${cmd} ${args[0]} ${args[1] || ''}: ${String(stderr || err.message).trim().split('\n')[0]}`)
        e.stderr = String(stderr || '')
        return reject(e)
      }
      resolve(String(stdout))
    })
  })
}

/**
 * Ejecuta un comando. Si lleva `secret`, se escribe en un archivo 0600 en memoria que sustituye a KEYFILE en los
 * argumentos y se borra al terminar (no se usa stdin: Node pasa un socket y `wg` no puede abrirlo como archivo).
 */
async function run(cmd, args, secret) {
  if (secret === undefined) return exec(cmd, args)
  const file = path.join(SHM, `wispx-wg-${crypto.randomBytes(8).toString('hex')}`)
  fs.writeFileSync(file, secret + '\n', { mode: 0o600, flag: 'wx' })
  try {
    return await exec(cmd, args.map((a) => (a === KEYFILE ? file : a)))
  } finally {
    fs.rmSync(file, { force: true })
  }
}

async function down(slot) {
  const i = iface(slot)
  await run('ip', ['link', 'del', i]).catch(() => {})
  for (;;) {
    try {
      await run('ip', ['rule', 'del', 'fwmark', mark(slot), 'lookup', table(slot)])
    } catch {
      break
    }
  }
  await run('ip', ['route', 'flush', 'table', table(slot)]).catch(() => {})
  for (const [t, chain] of [['mangle', 'OUTPUT'], ['nat', 'OUTPUT'], ['raw', 'OUTPUT'], ['raw', 'PREROUTING']]) {
    const rules = await run('iptables', ['-w', '-t', t, '-S', chain]).catch(() => '')
    for (const line of rules.split('\n').filter((l) => l.includes(`"${tag(slot)}"`) || l.includes(` ${tag(slot)} `) || l.endsWith(tag(slot)))) {
      const args = splitRule(line.replace(/^-A /, '-D '))
      await run('iptables', ['-w', '-t', t, ...args]).catch(() => {})
    }
  }
  state.delete(slot)
}

/** Parte una línea de `iptables -S` respetando las comillas del comentario. */
function splitRule(line) {
  const out = []
  const re = /"([^"]*)"|(\S+)/g
  let m
  while ((m = re.exec(line))) out.push(m[1] !== undefined ? m[1] : m[2])
  return out
}

/** slot → configuración aplicada (para volver a resolver el endpoint si cambia la IP dinámica del router). */
const state = new Map()

async function up(slot, c) {
  await down(slot)
  const secrets = { privateKey: c.privateKey, presharedKey: c.presharedKey }
  const warnings = []
  try {
    for (const step of upPlan(slot, c)) {
      try {
        await run(step.cmd, step.args, step.stdin ? secrets[step.stdin] : undefined)
      } catch (e) {
        if (!step.optional) throw e
        warnings.push(e.message)
      }
    }
  } catch (e) {
    await down(slot)
    throw e
  }
  state.set(slot, { ...c, appliedAt: Date.now() })
  return warnings
}

/** `wg show all dump`: estado real de cada túnel (último handshake, bytes, endpoint actual). */
async function status() {
  const out = await run('wg', ['show', 'all', 'dump']).catch(() => '')
  const tunnels = []
  for (const line of out.split('\n')) {
    const f = line.split('\t')
    const m = /^wgq(\d+)$/.exec(f[0] || '')
    // Las líneas de peer tienen 9 campos: iface, clave pública, psk, endpoint, allowed-ips, handshake, rx, tx, keepalive.
    if (!m || f.length !== 9) continue
    tunnels.push({
      slot: Number(m[1]),
      peerPublicKey: f[1],
      endpoint: f[3] === '(none)' ? null : f[3],
      latestHandshake: Number(f[5]) || 0,
      rx: Number(f[6]) || 0,
      tx: Number(f[7]) || 0,
    })
  }
  return tunnels
}

/** Si un túnel lleva más de 3 minutos sin handshake, se vuelve a resolver el nombre del endpoint (DDNS). */
async function reresolve() {
  const now = Math.floor(Date.now() / 1000)
  for (const t of await status()) {
    const c = state.get(t.slot)
    if (!c || /^[\d.]+$/.test(c.endpointHost)) continue
    if (t.latestHandshake && now - t.latestHandshake < 180) continue
    await run('wg', ['set', iface(t.slot), 'peer', c.peerPublicKey, 'endpoint', endpointArg(c)]).catch(() => {})
  }
}

/** Comprueba al arrancar que hay herramientas y permiso para crear interfaces WireGuard. */
async function selfTest() {
  try {
    await run('ip', ['link', 'del', 'wgqprobe']).catch(() => {})
    await run('ip', ['link', 'add', 'wgqprobe', 'type', 'wireguard'])
    await run('ip', ['link', 'del', 'wgqprobe'])
    await run('wg', ['--version'])
    await run('iptables', ['-w', '-t', 'nat', '-S', 'OUTPUT'])
    return null
  } catch (e) {
    if (/ENOENT/.test(e.message)) return 'Faltan las herramientas de WireGuard en el contenedor (wireguard-tools, iproute2, iptables).'
    if (/Operation not permitted|permission/i.test(e.message)) return 'El contenedor no tiene el permiso NET_ADMIN (cap_add: NET_ADMIN en docker-compose).'
    return e.message
  }
}

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (c) => {
      data += c
      if (data.length > 16384) reject(new Error('cuerpo demasiado grande'))
    })
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {})
      } catch {
        reject(new Error('JSON inválido'))
      }
    })
  })
}

/** Arranca el agente. `group`: grupo del sistema (el de la app) que puede usar el socket. */
async function startAgent({ group } = {}) {
  const problem = await selfTest()
  let busy = Promise.resolve()
  const serial = (fn) => (busy = busy.then(fn, fn))

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://agent')
      const m = /^\/tunnels\/(\d+)$/.exec(url.pathname)
      if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: !problem, problem, version: 1 })
      if (problem) return json(res, 503, { error: problem })
      if (req.method === 'GET' && url.pathname === '/status') return json(res, 200, { tunnels: await status() })
      if (m && req.method === 'PUT') {
        const slot = Number(m[1])
        const c = validate(slot, await readBody(req))
        const warnings = await serial(() => up(slot, c))
        return json(res, 200, { ok: true, warnings })
      }
      if (m && req.method === 'DELETE') {
        const slot = Number(m[1])
        validate(slot, { endpointHost: 'x', privateKey: 'A'.repeat(43) + '=', peerPublicKey: 'A'.repeat(43) + '=', endpointPort: 1, address: '0.0.0.0', routerAddress: '0.0.0.0' })
        await serial(() => down(slot))
        return json(res, 200, { ok: true })
      }
      json(res, 404, { error: 'no encontrado' })
    } catch (e) {
      json(res, 400, { error: e.message })
    }
  })

  fs.mkdirSync(path.dirname(SOCKET), { recursive: true })
  try {
    fs.unlinkSync(SOCKET)
  } catch {}
  await new Promise((resolve) => server.listen(SOCKET, resolve))
  // Solo root y el grupo de la app pueden hablar con el agente.
  const gid = group ? groupId(group) : null
  if (gid !== null) {
    fs.chownSync(path.dirname(SOCKET), 0, gid)
    fs.chownSync(SOCKET, 0, gid)
  }
  fs.chmodSync(path.dirname(SOCKET), 0o750)
  fs.chmodSync(SOCKET, 0o660)
  if (!problem) setInterval(() => serial(reresolve).catch(() => {}), 60_000).unref()
  console.log(problem ? `[wireguard] agente sin túneles: ${problem}` : '[wireguard] agente listo')
  return server
}

function groupId(name) {
  try {
    const line = fs.readFileSync('/etc/group', 'utf8').split('\n').find((l) => l.startsWith(`${name}:`))
    return line ? Number(line.split(':')[2]) : null
  } catch {
    return null
  }
}

module.exports = { startAgent, upPlan, validate, splitRule, iface, mapped }
