'use strict'
/**
 * Arranque del contenedor: como root levanta el agente WireGuard (que necesita NET_ADMIN) y luego ejecuta
 * el servidor de Next con el usuario sin privilegios «app». Si no es root, arranca solo el servidor.
 */
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')

const APP_USER = 'app'
const root = path.resolve(__dirname, '..')

function userIds(name) {
  const line = fs.readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l.startsWith(`${name}:`))
  if (!line) throw new Error(`No existe el usuario ${name}`)
  const [, , uid, gid] = line.split(':')
  return { uid: Number(uid), gid: Number(gid) }
}

// Un fallo inesperado del agente no debe tumbar el servidor del panel.
process.on('uncaughtException', (e) => console.error('[wireguard] error del agente:', e && e.message))
process.on('unhandledRejection', (e) => console.error('[wireguard] error del agente:', e && e.message))

async function main() {
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
  let ids = null
  if (isRoot) {
    ids = userIds(APP_USER)
    try {
      await require('./wg-agent.cjs').startAgent({ group: APP_USER })
    } catch (e) {
      // Sin agente la app funciona igual: el panel dirá que este servidor no puede abrir túneles.
      console.error('[wireguard] no se pudo iniciar el agente:', e.message)
    }
  }
  const child = spawn(process.execPath, ['--openssl-legacy-provider', 'server.js'], {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
    ...(ids ? { uid: ids.uid, gid: ids.gid } : {}),
  })
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => child.kill(sig))
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
