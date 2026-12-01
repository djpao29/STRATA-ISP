import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes } from 'crypto'
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { createWriteStream } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { pipeline } from 'stream/promises'
import yazl from 'yazl'
import { RowsHash, addPassword, entryWriter, newManifest, openDek, openZip, parseManifest, readLines, rewriteManifest, writeZip, type Manifest } from './format'

const KEY = randomBytes(32).toString('base64')
const OTHER = randomBytes(32).toString('base64')
const PASS = 'contraseña-larga-ñ'
const ID = 'abcdef0123456789abcdef01'
let dir: string
const p = (n: string) => join(dir, n)
const lines = ['{"a":9007199254740993,"b":"ñ\\n}{"}', '{"a":"' + 'x'.repeat(200_000) + '"}', '{}']

async function build(password: string | undefined, dest: string) {
  const { manifest, dek } = await newManifest({ id: ID, password, encryptionKey: KEY })
  const w = await entryWriter(p('t.bin'), dek, ID, 'data/t.bin')
  for (const l of lines) await w.write(l + '\n')
  await w.close()
  await writeZip(p(dest), manifest, [{ name: 'data/t.bin', path: p('t.bin') }])
  return manifest
}

async function read(file: string, opts: { password?: string; encryptionKey: string }) {
  const zip = await openZip(p(file))
  try {
    const dek = await openDek(zip.manifest, opts)
    const out: string[] = []
    for await (const l of readLines(zip, dek, 'data/t.bin')) out.push(l)
    return out
  } finally {
    zip.close()
  }
}

async function rawZip(dest: string, files: Array<[string, Buffer, boolean?]>) {
  const z = new yazl.ZipFile()
  for (const [n, b, c] of files) z.addBuffer(b, n, { compress: c ?? false })
  z.end()
  await pipeline(z.outputStream as NodeJS.ReadableStream, createWriteStream(p(dest)))
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bk-'))
  await build(PASS, 'ok.zip')
})
afterAll(() => rm(dir, { recursive: true, force: true }))

describe('formato del respaldo', () => {
  it('se lee igual con la contraseña en otro servidor, o sin ella en el mismo', async () => {
    expect(await read('ok.zip', { password: PASS, encryptionKey: OTHER })).toEqual(lines)
    expect(await read('ok.zip', { encryptionKey: KEY })).toEqual(lines)
  })

  it('no se abre con otra contraseña ni sin ella en otro servidor', async () => {
    await expect(read('ok.zip', { password: 'otra-contraseña', encryptionKey: KEY })).rejects.toThrow(/no es correcta/)
    await expect(read('ok.zip', { encryptionKey: OTHER })).rejects.toThrow(/Escribe la contraseña/)
  })

  it('los datos no quedan legibles en el archivo', async () => {
    expect((await readFile(p('ok.zip'))).includes('xxxxxxxxxx')).toBe(false)
  })

  it('detecta cualquier byte alterado en los datos', async () => {
    const z = await readFile(p('ok.zip'))
    const start = z.indexOf('data/t.bin') + 'data/t.bin'.length
    for (const at of [start + 2, start + 30, start + 120]) {
      const bad = Buffer.from(z)
      bad[at] ^= 1
      await writeFile(p('bad.zip'), bad)
      await expect(read('bad.zip', { password: PASS, encryptionKey: KEY })).rejects.toThrow()
    }
  })

  it('rechaza truncados, archivos que no son ZIP, rutas peligrosas, extras y entradas comprimidas', async () => {
    const z = await readFile(p('ok.zip'))
    await writeFile(p('cut.zip'), z.subarray(0, z.length - 60))
    await expect(openZip(p('cut.zip'))).rejects.toThrow(/ZIP/)
    await writeFile(p('no.zip'), 'hola que tal')
    await expect(openZip(p('no.zip'))).rejects.toThrow(/no es un ZIP/)
    const { manifest } = await newManifest({ id: ID, encryptionKey: KEY })
    const m = Buffer.from(JSON.stringify(manifest))
    await rawZip('extra.zip', [['manifest.json', m], ['data/evil.sh', Buffer.from('x')]])
    await expect(openZip(p('extra.zip'))).rejects.toThrow(/no reconocidos/)
    await rawZip('bomb.zip', [['manifest.json', m], ['data/t.bin', Buffer.alloc(1_000_000), true]])
    await expect(openZip(p('bomb.zip'))).rejects.toThrow()
    await rawZip('slip.zip', [['manifest.json', m], ['data/aaaaaaaaa.bin', Buffer.from('x')]])
    const slip = (await readFile(p('slip.zip'))).toString('latin1').replaceAll('data/aaaaaaaaa.bin', '../../../../etc/pw')
    await writeFile(p('slip.zip'), Buffer.from(slip, 'latin1'))
    await expect(openZip(p('slip.zip'))).rejects.toThrow()
  })

  it('rechaza manifiestos ajenos, de otra versión o con parámetros abusivos', async () => {
    const { manifest } = await newManifest({ id: ID, password: PASS, encryptionKey: KEY })
    const bad = (o: Partial<Manifest> | Record<string, unknown>) => () => parseManifest(JSON.stringify({ ...manifest, ...o }))
    expect(bad({ format: 'x' })).toThrow()
    expect(bad({ version: 2 })).toThrow(/más nueva/)
    expect(bad({ id: '../../x' })).toThrow()
    await expect(openDek({ ...manifest, kdf: { ...manifest.kdf, N: 2 ** 24 } }, { password: PASS, encryptionKey: OTHER })).rejects.toThrow(/no admitidos/)
  })

  it('a un respaldo automático se le puede poner contraseña para llevarlo a otro servidor', async () => {
    const m = await build(undefined, 'auto.zip')
    await expect(read('auto.zip', { password: PASS, encryptionKey: OTHER })).rejects.toThrow(/solo se puede abrir/)
    const dek = await openDek(m, { encryptionKey: KEY })
    await rewriteManifest(p('auto.zip'), p('auto2.zip'), await addPassword(m, dek, PASS), dir)
    expect(await read('auto2.zip', { password: PASS, encryptionKey: OTHER })).toEqual(lines)
  })

  it('la huella no depende del orden pero sí del contenido y de los repetidos', () => {
    const h = (a: string[]) => {
      const x = new RowsHash()
      a.forEach((l) => x.add(l))
      return x.digest()
    }
    expect(h(['a', 'b'])).toBe(h(['b', 'a']))
    expect(h(['a', 'b'])).not.toBe(h(['a', 'c']))
    expect(h(['a', 'a'])).not.toBe(h([]))
  })
})
