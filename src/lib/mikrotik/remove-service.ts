import type { Router, Service } from '@prisma/client'
import { connectionFor } from './connection'
import { rosGet, rosWrite, RouterOSError, type RouterConnection } from './client'
import type { RosRecord } from './parse'

/**
 * Borra del MikroTik lo que corresponde a un servicio de cliente, solo cuando el usuario lo pide al
 * eliminar al cliente:
 * - PPPoE: el usuario de /ppp/secret con ese nombre exacto (y se cierra su sesión activa).
 * - IP fija / DHCP: la cola simple cuyo target es exactamente esa IP (/32) y la IP en la lista de cortes.
 * Nunca borra perfiles, colas de grupo ni nada que no coincida exactamente. Después vuelve a leer el
 * router para confirmar que ya no está.
 */
export async function removeServiceFromRouter(service: Pick<Service, 'mode' | 'pppoeUser' | 'ipAddress'>, router: Router) {
  const conn = connectionFor(router, 15)
  const done: string[] = []
  if (service.mode === 'PPPoE' && service.pppoeUser) {
    const user = service.pppoeUser
    const active = await rosGet<RosRecord[]>(conn, '/ppp/active', ['.id', 'name'], { name: user })
    for (const s of active.filter((a) => a.name === user && a['.id'])) await rosWrite(conn, 'DELETE', `/ppp/active/${s['.id']}`)
    const secrets = (await rosGet<RosRecord[]>(conn, '/ppp/secret', ['.id', 'name'], { name: user })).filter((s) => s.name === user && s['.id'])
    for (const s of secrets) await rosWrite(conn, 'DELETE', `/ppp/secret/${s['.id']}`)
    const left = (await rosGet<RosRecord[]>(conn, '/ppp/secret', ['.id', 'name'], { name: user })).filter((s) => s.name === user)
    if (left.length) throw new RouterOSError(`el router no confirmó que se borrara el usuario PPPoE «${user}»`, 'protocol')
    done.push(secrets.length ? `usuario PPPoE «${user}» borrado` : `el usuario PPPoE «${user}» ya no existía`)
  }
  if (service.ipAddress && service.mode !== 'PPPoE') {
    const ip = service.ipAddress
    const target = `${ip}/32`
    const queues = await simpleQueuesFor(conn, ip)
    for (const q of queues) await rosWrite(conn, 'DELETE', `/queue/simple/${q['.id']}`)
    const listed = (await rosGet<RosRecord[]>(conn, '/ip/firewall/address-list', ['.id', 'list', 'address'], { list: router.suspendList, address: ip })).filter(
      (r) => r.list === router.suspendList && r.address === ip && r['.id']
    )
    for (const r of listed) await rosWrite(conn, 'DELETE', `/ip/firewall/address-list/${r['.id']}`)
    if ((await simpleQueuesFor(conn, ip)).length) throw new RouterOSError(`el router no confirmó que se borrara la cola de ${target}`, 'protocol')
    done.push(queues.length ? `cola simple de ${ip} borrada` : `no había cola simple de ${ip}`)
  }
  return done
}

/** Colas simples estáticas cuyo único target es esta IP (las dinámicas de PPPoE no se tocan). */
async function simpleQueuesFor(conn: RouterConnection, ip: string) {
  const rows = await rosGet<RosRecord[]>(conn, '/queue/simple', ['.id', 'name', 'target', 'dynamic'])
  return rows.filter((q) => q['.id'] && q.dynamic !== 'true' && (q.target === ip || q.target === `${ip}/32`))
}
