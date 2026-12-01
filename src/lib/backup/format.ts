import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'crypto'
import { createReadStream, createWriteStream } from 'fs'
import { open, stat, unlink } from 'fs/promises'
import { pipeline } from 'stream/promises'
import { PassThrough, Transform, type Readable } from 'stream'
import { createGunzip, createGzip } from 'zlib'
import yauzl from 'yauzl'
import yazl from 'yazl'

/**
 * Formato del respaldo (.zip):
 *   manifest.json   metadatos no sensibles y la clave del respaldo, envuelta (con contraseña y/o clave del servidor)
 *   LEEME.txt       explicación para quien lo abra
 *   contents.bin    lista de tablas, columnas, filas y huellas (cifrado y autenticado)
 *   data/<tabla>.bin filas en NDJSON + gzip (cifrado y autenticado)
 *
 * Cada .bin es: iv[12] | AES-256-GCM(datos) | tag[16]. El nombre y el id del respaldo se autentican (AAD),
 * así que no se puede alterar, intercambiar ni mezclar una parte sin que la apertura falle.
 */
export const FORMAT = 'wispx-backup'
export const FORMAT_VERSION = 1
export const MIN_PASSWORD = 10
const MAX_MANIFEST = 1024 * 1024
const MAX_ENTRIES = 500
const MAX_LINE = 64 * 1024 * 1024
const ENTRY = /^(manifest\.json|LEEME\.txt|contents\.bin|data\/[a-z][a-z0-9_]{0,62}\.bin)$/

export class BackupError extends Error {}

type Wrapped = { iv: string; tag: string; data: string }
export type Manifest = {
  format: typeof FORMAT
  version: number
  id: string
  createdAt: string
  kdf: { salt: string; N: number; r: number; p: number }
  password: Wrapped | null
  server: (Wrapped & { keyId: string }) | null
}

const scryptAsync = (pw: string, salt: Buffer, len: number, o: ScryptOptions) =>
  new Promise<Buffer>((ok, ko) => scrypt(pw, salt, len, o, (e, k) => (e ? ko(e) : ok(k))))

const KDF = { N: 2 ** 16, r: 8, p: 1 }

async function passwordKey(password: string, kdf: Manifest['kdf']) {
  // Límites fijos: un archivo manipulado no puede pedir una cantidad absurda de memoria.
  if (kdf.N !== KDF.N || kdf.r !== KDF.r || kdf.p !== KDF.p) throw new BackupError('Parámetros de seguridad del respaldo no admitidos.')
  return scryptAsync(password.normalize('NFC'), Buffer.from(kdf.salt, 'base64'), 32, { ...KDF, maxmem: 160 * 1024 * 1024 })
}

function serverKey(encryptionKey: string) {
  const raw = Buffer.from(encryptionKey, 'base64')
  const key = Buffer.from(hkdfSync('sha256', raw, '', 'wispx-backup-wrap', 32))
  return { key, keyId: createHmac('sha256', key).update('id').digest('hex').slice(0, 16) }
}

function wrap(dek: Buffer, key: Buffer, aad: string): Wrapped {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(Buffer.from(aad))
  const data = Buffer.concat([c.update(dek), c.final()])
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') }
}

function unwrap(w: Wrapped, key: Buffer, aad: string) {
  const tag = Buffer.from(w.tag, 'base64')
  if (tag.length !== 16) throw new Error('tag')
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(w.iv, 'base64'), { authTagLength: 16 })
  d.setAAD(Buffer.from(aad))
  d.setAuthTag(tag)
  return Buffer.concat([d.update(Buffer.from(w.data, 'base64')), d.final()])
}

export async function newManifest(opts: { id: string; password?: string; encryptionKey: string }) {
  const dek = randomBytes(32)
  const manifest: Manifest = {
    format: FORMAT,
    version: FORMAT_VERSION,
    id: opts.id,
    createdAt: new Date().toISOString(),
    kdf: { salt: randomBytes(16).toString('base64'), ...KDF },
    password: null,
    server: null,
  }
  if (opts.password) manifest.password = wrap(dek, await passwordKey(opts.password, manifest.kdf), `${opts.id}:password`)
  const s = serverKey(opts.encryptionKey)
  manifest.server = { ...wrap(dek, s.key, `${opts.id}:server`), keyId: s.keyId }
  return { manifest, dek }
}

/** Abre la clave del respaldo: con la contraseña o, si se creó en este mismo servidor, con su clave. */
export async function openDek(m: Manifest, opts: { password?: string; encryptionKey: string }) {
  if (opts.password && m.password) {
    try {
      return unwrap(m.password, await passwordKey(opts.password, m.kdf), `${m.id}:password`)
    } catch (e) {
      if (e instanceof BackupError) throw e
      throw new BackupError('La contraseña del respaldo no es correcta o el archivo está dañado.')
    }
  }
  const s = serverKey(opts.encryptionKey)
  if (m.server && m.server.keyId === s.keyId) {
    try {
      return unwrap(m.server, s.key, `${m.id}:server`)
    } catch {
      throw new BackupError('El archivo está dañado.')
    }
  }
  throw new BackupError(m.password ? 'Escribe la contraseña del respaldo.' : 'Este respaldo solo se puede abrir en el servidor donde se creó.')
}

export async function addPassword(m: Manifest, dek: Buffer, password: string): Promise<Manifest> {
  const kdf = { salt: randomBytes(16).toString('base64'), ...KDF }
  return { ...m, kdf, password: wrap(dek, await passwordKey(password, kdf), `${m.id}:password`) }
}

// ── Escritura ───────────────────────────────────────────────

/** Escribe un .bin por partes: líneas de texto → gzip → AES-256-GCM → archivo. */
export async function entryWriter(path: string, dek: Buffer, backupId: string, name: string) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', dek, iv)
  cipher.setAAD(Buffer.from(`${backupId}:${name}`))
  const out = createWriteStream(path, { mode: 0o600 })
  out.write(iv)
  const gzip = createGzip({ level: 6 })
  const withTag = new Transform({
    transform: (chunk, _e, cb) => cb(null, chunk),
    flush(cb) {
      cb(null, cipher.getAuthTag())
    },
  })
  // Una sola promesa para toda la cadena: si el disco se llena, todo el que espera recibe el error.
  const done = pipeline(gzip, cipher, withTag, out)
  done.catch(() => undefined)
  return {
    async write(text: string) {
      if (!gzip.write(text)) await Promise.race([new Promise<void>((ok) => gzip.once('drain', ok)), done])
    },
    async close() {
      gzip.end()
      await done
    },
  }
}

const README = `Respaldo de ISP Manager Cloud

Los datos de este archivo estan cifrados (AES-256-GCM). No se pueden leer sin la contrasena
que se eligio al crearlo: guardala, nadie puede recuperarla.

Para restaurarlo: Configuracion > Backup y Restauracion > Importar.
`

export async function writeZip(dest: string, manifest: Manifest, entries: Array<{ name: string; path: string }>) {
  const zip = new yazl.ZipFile()
  zip.addBuffer(Buffer.from(JSON.stringify(manifest, null, 2)), 'manifest.json', { compress: false })
  zip.addBuffer(Buffer.from(README), 'LEEME.txt', { compress: false })
  for (const e of entries) zip.addFile(e.path, e.name, { compress: false })
  zip.end()
  // zip.outputStream no propaga los errores de lectura de los archivos: se escuchan aparte.
  const failed = new Promise<never>((_, ko) => zip.on('error', ko))
  const writing = pipeline(zip.outputStream as Readable, createWriteStream(dest, { mode: 0o600 }))
  failed.catch(() => undefined)
  await Promise.race([writing, failed])
}

export async function sha256File(path: string) {
  const h = createHash('sha256')
  await pipeline(createReadStream(path), h)
  return h.digest('hex')
}

// ── Lectura ─────────────────────────────────────────────────

export type BackupZip = { manifest: Manifest; names: string[]; stream: (name: string) => Promise<Readable>; close: () => void }

/** Abre y valida la estructura del ZIP. No extrae nada a disco: solo lee entradas con nombres conocidos. */
export async function openZip(path: string): Promise<BackupZip> {
  const size = (await stat(path)).size
  const head = Buffer.alloc(4)
  const fh = await open(path, 'r')
  await fh.read(head, 0, 4, 0).finally(() => fh.close())
  if (!head.equals(Buffer.from([0x50, 0x4b, 3, 4]))) throw new BackupError('El archivo no es un ZIP.')
  const zip = await new Promise<yauzl.ZipFile>((ok, ko) =>
    yauzl.open(path, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true }, (e, z) => (e || !z ? ko(new BackupError('El ZIP está dañado o incompleto.')) : ok(z)))
  )
  try {
    const entries = new Map<string, yauzl.Entry>()
    await new Promise<void>((ok, ko) => {
      zip.on('error', () => ko(new BackupError('El ZIP está dañado.')))
      zip.on('end', ok)
      zip.on('entry', (e: yauzl.Entry) => {
        if (entries.size >= MAX_ENTRIES) return ko(new BackupError('El ZIP tiene demasiados archivos.'))
        if (!ENTRY.test(e.fileName) || entries.has(e.fileName)) return ko(new BackupError('El ZIP no es un respaldo de este sistema (contiene archivos no reconocidos).'))
        // Las entradas van sin comprimir: así un ZIP no puede expandirse más allá de su propio tamaño.
        if (e.compressionMethod !== 0 || e.uncompressedSize > size) return ko(new BackupError('El ZIP no tiene el formato de un respaldo de este sistema.'))
        entries.set(e.fileName, e)
        zip.readEntry()
      })
      zip.readEntry()
    })
    const stream = (name: string) =>
      new Promise<Readable>((ok, ko) => {
        const e = entries.get(name)
        if (!e) return ko(new BackupError(`Al respaldo le falta ${name}.`))
        zip.openReadStream(e, (err, s) => (err || !s ? ko(new BackupError('El ZIP está dañado.')) : ok(s)))
      })
    const me = entries.get('manifest.json')
    if (!me || me.uncompressedSize > MAX_MANIFEST) throw new BackupError('El ZIP no es un respaldo de este sistema.')
    const chunks: Buffer[] = []
    for await (const c of await stream('manifest.json')) chunks.push(c as Buffer)
    const manifest = parseManifest(Buffer.concat(chunks).toString('utf8'))
    return { manifest, names: [...entries.keys()], stream, close: () => zip.close() }
  } catch (e) {
    zip.close()
    throw e instanceof BackupError ? e : new BackupError('El ZIP está dañado.')
  }
}

function isWrapped(w: unknown): w is Wrapped {
  const o = w as Wrapped | null
  return !!o && typeof o.iv === 'string' && typeof o.tag === 'string' && typeof o.data === 'string'
}

export function parseManifest(text: string): Manifest {
  let m: Manifest
  try {
    m = JSON.parse(text)
  } catch {
    throw new BackupError('El manifiesto del respaldo está dañado.')
  }
  if (m?.format !== FORMAT) throw new BackupError('El ZIP no es un respaldo de este sistema.')
  if (m.version !== FORMAT_VERSION) throw new BackupError('El respaldo es de una versión más nueva. Actualiza este servidor antes de importarlo.')
  const ok =
    typeof m.id === 'string' && /^[a-z0-9]{10,40}$/.test(m.id) && typeof m.createdAt === 'string' && !Number.isNaN(Date.parse(m.createdAt)) &&
    !!m.kdf && typeof m.kdf.salt === 'string' && (m.password === null || isWrapped(m.password)) && (m.server === null || isWrapped(m.server))
  if (!ok) throw new BackupError('El manifiesto del respaldo está dañado.')
  return m
}

/** Descifra una entrada reteniendo los últimos 16 bytes (tag), que se comprueban al terminar. */
function decryptStream(dek: Buffer, backupId: string, name: string) {
  let iv: Buffer | null = null
  let buf = Buffer.alloc(0)
  let d: ReturnType<typeof createDecipheriv> | null = null
  return new Transform({
    transform(chunk: Buffer, _e, cb) {
      try {
        buf = Buffer.concat([buf, chunk])
        if (!iv) {
          if (buf.length < 12) return cb()
          iv = buf.subarray(0, 12)
          buf = buf.subarray(12)
          const dec = createDecipheriv('aes-256-gcm', dek, iv, { authTagLength: 16 })
          dec.setAAD(Buffer.from(`${backupId}:${name}`))
          d = dec
        }
        if (buf.length <= 16) return cb()
        const part = buf.subarray(0, buf.length - 16)
        buf = Buffer.from(buf.subarray(buf.length - 16))
        cb(null, d!.update(part))
      } catch (e) {
        cb(e as Error)
      }
    },
    flush(cb) {
      try {
        if (!d || buf.length !== 16) throw new Error('corto')
        ;(d as unknown as { setAuthTag(t: Buffer): void }).setAuthTag(buf)
        cb(null, d.final())
      } catch {
        cb(new BackupError(`El respaldo está dañado o fue modificado (${name}).`))
      }
    },
  })
}

/** Lee las líneas de una entrada cifrada. El error de autenticación salta al terminar de leerla. */
export async function* readLines(zip: BackupZip, dek: Buffer, name: string): AsyncGenerator<string> {
  const out = new PassThrough()
  const done = pipeline(await zip.stream(name), decryptStream(dek, zip.manifest.id, name), createGunzip(), out).then(
    () => null,
    (e: Error) => e
  )
  let rest: Buffer[] = []
  let restLen = 0
  try {
    for await (const c of out) {
      let chunk = c as Buffer
      for (let i = chunk.indexOf(10); i >= 0; i = chunk.indexOf(10)) {
        yield Buffer.concat([...rest, chunk.subarray(0, i)]).toString('utf8')
        rest = []
        restLen = 0
        chunk = chunk.subarray(i + 1)
      }
      restLen += chunk.length
      if (restLen > MAX_LINE) throw new BackupError('El respaldo contiene un registro demasiado grande.')
      if (chunk.length) rest.push(chunk)
    }
  } catch (e) {
    if (e instanceof BackupError) throw e
    const cause = await done
    throw cause instanceof BackupError ? cause : new BackupError(`El respaldo está dañado o fue modificado (${name}).`)
  }
  const error = await done
  if (error) throw error instanceof BackupError ? error : new BackupError(`El respaldo está dañado o fue modificado (${name}).`)
  if (restLen) throw new BackupError(`El respaldo está incompleto (${name}).`)
}

/** Copia un respaldo cambiando solo su manifiesto (para ponerle contraseña). */
export async function rewriteManifest(src: string, dest: string, manifest: Manifest, tmpDir: string) {
  const zip = await openZip(src)
  const entries: Array<{ name: string; path: string }> = []
  try {
    for (const [i, name] of zip.names.filter((n) => n.endsWith('.bin')).entries()) {
      const path = `${tmpDir}/${manifest.id}-${i}.part`
      entries.push({ name, path })
      await pipeline(await zip.stream(name), createWriteStream(path, { mode: 0o600 }))
    }
    await writeZip(dest, manifest, entries)
  } finally {
    zip.close()
    await Promise.all(entries.map((e) => unlink(e.path).catch(() => undefined)))
  }
}

/** Huella de un conjunto de filas sin importar el orden: suma de los SHA-256 de cada fila. */
export class RowsHash {
  private acc = BigInt(0)
  rows = 0
  add(line: string) {
    this.acc = BigInt.asUintN(256, this.acc + BigInt('0x' + createHash('sha256').update(line).digest('hex')))
    this.rows++
  }
  digest() {
    return this.acc.toString(16).padStart(64, '0')
  }
}

export function sameText(a: string, b: string) {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}
