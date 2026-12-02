import { describe, expect, it } from 'vitest'
import { createRequire } from 'module'
import QRCode from 'qrcode'
import jsQR from 'jsqr'
import { generateKeyPair } from '@/lib/wireguard'
import { guessRouterAddress, maskKey, parseWgConfig, publicKeyOf, WgConfigError } from './config'
import { freeTunnelAddress } from './tunnels'

const agent = createRequire(import.meta.url)('../../../docker/wg-agent.cjs')

const client = generateKeyPair()
const router = generateKeyPair()
const psk = generateKeyPair().publicKey

/** Mismo formato que «Client Config» de un peer en RouterOS 7 (Back To Home). */
const mikrotik = (over: Record<string, string> = {}) =>
  [
    '[Interface]',
    `ListenPort = ${over.listen ?? '51820'}`,
    `PrivateKey = ${over.priv ?? client.privateKey}`,
    `Address = ${over.address ?? '192.168.216.3/32, fc00:0:0:216::3/128'}`,
    `DNS = ${over.dns ?? '192.168.216.1'}`,
    '',
    '[Peer]',
    `PublicKey = ${over.pub ?? router.publicKey}`,
    'AllowedIPs = 0.0.0.0/0, ::/0',
    `Endpoint = ${over.endpoint ?? 'b8f40b4a0701.vpn.mynetname.net:24922'}`,
    'PersistentKeepalive = 30',
    '',
  ].join('\n')

describe('lectura del QR de WireGuard', () => {
  it('lee la configuración de cliente de MikroTik y deriva la clave pública', () => {
    const c = parseWgConfig(mikrotik())
    expect(c).toMatchObject({
      privateKey: client.privateKey,
      publicKey: client.publicKey,
      address: '192.168.216.3',
      prefix: 32,
      addresses: ['192.168.216.3/32', 'fc00:0:0:216::3/128'],
      dns: ['192.168.216.1'],
      listenPort: 51820,
      peerPublicKey: router.publicKey,
      presharedKey: null,
      allowedIPs: ['0.0.0.0/0', '::/0'],
      endpointHost: 'b8f40b4a0701.vpn.mynetname.net',
      endpointPort: 24922,
      keepalive: 30,
    })
    expect(guessRouterAddress(c)).toBe('192.168.216.1')
  })

  it('acepta CRLF, comentarios, mayúsculas distintas, PresharedKey e IPv6 en el endpoint', () => {
    const text = `# exportado\r\n[interface]\r\nprivatekey=${client.privateKey}\r\naddress = 10.10.0.5/24\r\n[PEER]\r\nPublicKey = ${router.publicKey}\r\nPresharedKey = ${psk}\r\nEndpoint = [2001:db8::1]:13231\r\n`
    const c = parseWgConfig(text)
    expect(c).toMatchObject({ presharedKey: psk, endpointHost: '2001:db8::1', endpointPort: 13231, keepalive: null, listenPort: null, prefix: 24 })
    expect(guessRouterAddress(c)).toBe('10.10.0.1')
  })

  it.each([
    ['texto cualquiera', 'https://example.com', /no es una configuración de WireGuard/],
    ['sin PrivateKey', mikrotik().replace(/PrivateKey = .*\n/, ''), /PrivateKey/],
    ['sin Endpoint', mikrotik().replace(/Endpoint = .*\n/, ''), /Endpoint/],
    ['sin Address', mikrotik().replace(/Address = .*\n/, ''), /Address/],
    ['clave rota', mikrotik({ priv: 'abc=' }), /PrivateKey del QR no es/],
    ['clave del router rota', mikrotik({ pub: client.privateKey.slice(0, 40) + '==' }), /PublicKey del \[Peer\]/],
    ['endpoint sin puerto', mikrotik({ endpoint: 'router.example.com' }), /Endpoint inválido/],
    ['puerto fuera de rango', mikrotik({ endpoint: 'router.example.com:70000' }), /puerto|Endpoint/],
    ['solo IPv6', mikrotik({ address: 'fc00::3/128' }), /IPv4/],
    ['dos peers', mikrotik() + `[Peer]\nPublicKey = ${router.publicKey}\nEndpoint = a.b:1\n`, /un solo \[Peer\]/],
    ['línea rota', mikrotik().replace('[Peer]', '[Peer]\nesto no vale'), /línea \d+/],
    ['el peer es el propio cliente', mikrotik({ pub: client.publicKey }), /propio cliente/],
  ])('rechaza: %s', (_, text, msg) => {
    expect(() => parseWgConfig(text)).toThrow(WgConfigError)
    expect(() => parseWgConfig(text)).toThrow(msg)
  })

  it('los mensajes de error nunca incluyen la clave privada', () => {
    const broken = mikrotik().replace('[Peer]', `[Peer]\nPrivateKey: ${client.privateKey}`)
    expect(() => parseWgConfig(broken)).toThrow()
    try {
      parseWgConfig(broken)
    } catch (e) {
      expect(String((e as Error).message)).not.toContain(client.privateKey.slice(0, 12))
    }
    expect(maskKey(client.privateKey)).toHaveLength(9)
  })

  it('deriva la clave pública igual que WireGuard', () => {
    for (let i = 0; i < 5; i++) {
      const k = generateKeyPair()
      expect(publicKeyOf(k.privateKey)).toBe(k.publicKey)
    }
  })

  it('lee un QR real en imagen (generado con el texto de MikroTik) con el mismo lector del navegador', async () => {
    // Imagen RGBA del QR (4 px por módulo y margen de 4 módulos), como la que dibuja el navegador en el canvas.
    const qr = QRCode.create(mikrotik(), { errorCorrectionLevel: 'L' })
    const n = qr.modules.size
    const s = 4
    const side = (n + 8) * s
    const px = new Uint8ClampedArray(side * side * 4).fill(255)
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++)
        if (qr.modules.get(y, x))
          for (let dy = 0; dy < s; dy++)
            for (let dx = 0; dx < s; dx++) {
              const i = (((y + 4) * s + dy) * side + (x + 4) * s + dx) * 4
              px[i] = px[i + 1] = px[i + 2] = 0
            }
    const code = jsQR(px, side, side)
    expect(code?.data).toBe(mikrotik())
    expect(parseWgConfig(code!.data).publicKey).toBe(client.publicKey)
  })
})

describe('IP libre para un peer nuevo en el router', () => {
  it('salta la del router y las de los peers', () => {
    expect(freeTunnelAddress('10.9.0.1/24', ['10.9.0.2/32', '10.9.0.3/32,10.9.0.4/32'])).toBe('10.9.0.5')
    expect(freeTunnelAddress('10.9.0.1/30', ['10.9.0.2/32'])).toBeNull()
    expect(freeTunnelAddress('10.9.0.1/32', [])).toBeNull()
  })
})

describe('agente WireGuard (comandos)', () => {
  const spec = {
    privateKey: client.privateKey,
    peerPublicKey: router.publicKey,
    presharedKey: psk,
    endpointHost: 'b8f40b4a0701.vpn.mynetname.net',
    endpointPort: 24922,
    keepalive: 30,
    address: '192.168.216.3',
    routerAddress: '192.168.216.1',
  }

  it('las claves nunca van en los argumentos: van en un archivo temporal', () => {
    const plan = agent.upPlan(7, agent.validate(7, spec))
    const args = JSON.stringify(plan.map((s: { args: string[] }) => s.args))
    expect(args).not.toContain(client.privateKey)
    expect(args).not.toContain(psk)
    expect(plan.filter((s: { stdin?: string }) => s.stdin).map((s: { stdin: string }) => s.stdin)).toEqual(['privateKey', 'presharedKey'])
  })

  it('solo enruta hacia la IP del router, con traducción desde 169.254.250.N, marca y tabla propias', () => {
    const plan = agent.upPlan(7, agent.validate(7, spec)).map((s: { cmd: string; args: string[] }) => `${s.cmd} ${s.args.join(' ')}`)
    expect(plan).toContain('wg set wgq7 peer ' + router.publicKey + ' preshared-key @clave endpoint b8f40b4a0701.vpn.mynetname.net:24922 persistent-keepalive 30 allowed-ips 192.168.216.1/32')
    expect(plan).toContain('ip route replace 169.254.250.7/32 dev wgq7 src 192.168.216.3')
    expect(plan).toContain('ip route replace 192.168.216.1/32 dev wgq7 src 192.168.216.3 table 5707')
    expect(plan).toContain('iptables -w -t nat -A OUTPUT -d 169.254.250.7/32 -m comment --comment wispx-wgq-7 -j DNAT --to-destination 192.168.216.1')
    expect(plan.join('\n')).not.toMatch(/0\.0\.0\.0\/0|default/)
  })

  it('valida todo lo que recibe', () => {
    expect(() => agent.validate(0, spec)).toThrow(/slot/)
    expect(() => agent.validate(251, spec)).toThrow(/slot/)
    expect(() => agent.validate(1, { ...spec, endpointHost: 'a;rm -rf /' })).toThrow(/endpoint/)
    expect(() => agent.validate(1, { ...spec, routerAddress: '192.168.216.1/24' })).toThrow(/router/)
    expect(() => agent.validate(1, { ...spec, privateKey: '--help' })).toThrow(/privada/)
    expect(agent.splitRule('-D OUTPUT -d 169.254.250.7/32 -m comment --comment "wispx-wgq-7" -j MARK')).toContain('wispx-wgq-7')
  })
})
