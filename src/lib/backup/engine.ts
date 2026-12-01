import { randomUUID } from 'crypto'
import { mkdir, rm } from 'fs/promises'
import { join } from 'path'
import { prisma } from '@/lib/prisma'
import { decrypt, encrypt } from '@/lib/crypto'
import { env } from '@/lib/env'
import { EXCLUDED, loadCatalog, q, type Table, type Tx } from './catalog'
import { BackupError, RowsHash, entryWriter, newManifest, openDek, openZip, readLines, sameText, writeZip, type BackupZip } from './format'

export type Contents = {
  tenant: { id: string; name: string }
  createdAt: string
  migrations: string[]
  /** Ajustes del servidor, sin secretos: informativos (cada servidor conserva los suyos). */
  settings: Record<string, string>
  unreadable: number
  tables: Array<{ name: string; columns: string[]; secrets: string[]; rows: number; hash: string }>
}

const TX = { maxWait: 30_000, timeout: 60 * 60_000 }
const SETTINGS = ['NEXTAUTH_URL', 'JOBS_ENABLED', 'MONITORING_ENABLED', 'DEFAULT_COUNTRY', 'DEFAULT_CURRENCY', 'DEFAULT_TIMEZONE']

type Dump = Pick<Table, 'name' | 'columns' | 'secrets' | 'hasFiles' | 'scope'>

/**
 * Recorre las filas de una tabla de la empresa con un cursor (sin cargarla entera en memoria).
 * El JSON lo arma PostgreSQL y no se reinterpreta aquí: enteros grandes, decimales y archivos no pierden precisión.
 * Los secretos salen descifrados (el archivo del respaldo va cifrado) para poder recifrarlos en otro servidor.
 */
async function dumpTable(tx: Tx, t: Dump, tenantId: string, onRow: (line: string) => unknown) {
  const cur = `bk_${randomUUID().replace(/-/g, '')}`
  const plain = t.columns.filter((c) => !t.secrets.includes(c))
  const json = `jsonb_build_object(${plain.length > 50 ? '' : plain.map((c) => `'${c.replace(/'/g, "''")}', to_jsonb(r.${q(c)})`).join(', ')})`
  const row = plain.length > 50 ? `(SELECT jsonb_object_agg(k, v) FROM jsonb_each(to_jsonb(r)) AS e(k, v) WHERE k = ANY (ARRAY[${plain.map((c) => `'${c.replace(/'/g, "''")}'`).join(',')}]::text[]))` : json
  // Los identificadores salen del catálogo de la base; el id de la empresa se valida antes de interpolarlo
  // (DECLARE CURSOR no admite parámetros preparados en todas las versiones).
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(tenantId)) throw new BackupError('Identificador de empresa inválido.')
  const secrets = t.secrets.map((c, i) => `, r.${q(c)} AS s${i}`).join('')
  await tx.$executeRawUnsafe(
    `DECLARE ${cur} NO SCROLL CURSOR FOR SELECT ${row}::text AS j${secrets} FROM ${q(t.name)} r WHERE ${t.scope.replace(/\$1/g, `'${tenantId}'`)}`
  )
  let unreadable = 0
  for (;;) {
    const rows = await tx.$queryRawUnsafe<Array<Record<string, string | null>>>(`FETCH ${t.hasFiles ? 4 : 500} FROM ${cur}`)
    if (rows.length === 0) break
    for (const r of rows) {
      let line = r.j as string
      if (t.secrets.length) {
        const s: Record<string, { p: string } | { raw: string } | null> = {}
        t.secrets.forEach((c, i) => {
          const v = r[`s${i}`]
          if (v === null) s[c] = null
          else
            try {
              s[c] = { p: decrypt(v) }
            } catch {
              // Cifrado con otra clave: ya era ilegible en este servidor. Se conserva tal cual.
              s[c] = { raw: v }
              unreadable++
            }
        })
        line = `{"r":${line},"s":${JSON.stringify(s)}}`
      }
      await onRow(line)
    }
  }
  await tx.$executeRawUnsafe(`CLOSE ${cur}`)
  return unreadable
}

async function migrations(tx: Tx) {
  const rows = await tx.$queryRawUnsafe<Array<{ n: string }>>(`SELECT migration_name::text n FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY 1`)
  return rows.map((r) => r.n)
}

/** Genera el ZIP con todos los datos de la empresa, de una foto consistente de la base. */
export async function exportBackup(opts: { tenantId: string; id: string; dest: string; password?: string }) {
  const { manifest, dek } = await newManifest({ id: opts.id, password: opts.password, encryptionKey: env().ENCRYPTION_KEY })
  const tmp = join(opts.dest, '..', `.tmp-${opts.id}`)
  await mkdir(tmp, { recursive: true, mode: 0o700 })
  try {
    const contents = await prisma.$transaction(
      async (tx): Promise<Contents> => {
        const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: opts.tenantId }, select: { id: true, name: true } })
        const out: Contents = {
          tenant,
          createdAt: manifest.createdAt,
          migrations: await migrations(tx),
          settings: Object.fromEntries(SETTINGS.filter((k) => process.env[k]).map((k) => [k, process.env[k]!])),
          unreadable: 0,
          tables: [],
        }
        for (const t of await loadCatalog(tx)) {
          const name = `data/${t.name}.bin`
          const w = await entryWriter(join(tmp, `${t.name}.bin`), dek, manifest.id, name)
          const hash = new RowsHash()
          out.unreadable += await dumpTable(tx, t, opts.tenantId, async (line) => {
            hash.add(line)
            await w.write(line + '\n')
          })
          await w.close()
          out.tables.push({ name: t.name, columns: t.columns, secrets: t.secrets, rows: hash.rows, hash: hash.digest() })
        }
        return out
      },
      { ...TX, isolationLevel: 'RepeatableRead' }
    )
    const w = await entryWriter(join(tmp, 'contents.bin'), dek, manifest.id, 'contents.bin')
    await w.write(JSON.stringify(contents) + '\n')
    await w.close()
    await writeZip(opts.dest, manifest, [
      { name: 'contents.bin', path: join(tmp, 'contents.bin') },
      ...contents.tables.map((t) => ({ name: `data/${t.name}.bin`, path: join(tmp, `${t.name}.bin`) })),
    ])
    // Un respaldo que no se puede leer no sirve: se vuelve a abrir y se comprueba entero antes de darlo por bueno.
    const check = await openBackup(opts.dest, opts.password)
    try {
      await verifyArchive(check)
    } finally {
      check.zip.close()
    }
    return contents
  } catch (e) {
    await rm(opts.dest, { force: true })
    throw e
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

export type OpenBackup = { zip: BackupZip; dek: Buffer; contents: Contents }

export async function openBackup(path: string, password?: string): Promise<OpenBackup> {
  const zip = await openZip(path)
  try {
    const dek = await openDek(zip.manifest, { password, encryptionKey: env().ENCRYPTION_KEY })
    let text = ''
    for await (const l of readLines(zip, dek, 'contents.bin')) text = text || l
    const contents = JSON.parse(text) as Contents
    const ok = contents?.tenant?.id && Array.isArray(contents.tables) && Array.isArray(contents.migrations)
    const expected = new Set(['manifest.json', 'LEEME.txt', 'contents.bin', ...(contents.tables ?? []).map((t) => `data/${t.name}.bin`)])
    if (!ok || zip.names.length !== expected.size || zip.names.some((n) => !expected.has(n))) throw new BackupError('El contenido del respaldo no coincide con su índice.')
    return { zip, dek, contents }
  } catch (e) {
    zip.close()
    throw e instanceof BackupError ? e : new BackupError('El respaldo está dañado.')
  }
}

/** Lee el respaldo completo y comprueba filas y huellas, sin tocar la base de datos. */
export async function verifyArchive(b: OpenBackup) {
  for (const t of b.contents.tables) {
    const h = new RowsHash()
    for await (const line of readLines(b.zip, b.dek, `data/${t.name}.bin`)) h.add(line)
    if (h.rows !== t.rows || !sameText(h.digest(), t.hash)) throw new BackupError(`El respaldo está dañado (${t.name}).`)
  }
}

/** Comprueba que este servidor puede recibir el respaldo. Devuelve el catálogo actual. */
export async function checkCompatible(tx: Tx, c: Contents, tenantId: string) {
  const here = new Set(await migrations(tx))
  if (c.migrations.some((m) => !here.has(m))) throw new BackupError('El respaldo es de una versión más nueva del sistema. Actualiza este servidor antes de restaurarlo.')
  const catalog = await loadCatalog(tx)
  for (const t of c.tables) {
    const table = catalog.find((x) => x.name === t.name)
    if (EXCLUDED.includes(t.name) || !table) throw new BackupError(`Este servidor no tiene la tabla "${t.name}" del respaldo.`)
    if (t.columns.some((col) => !table.columns.includes(col)) || t.secrets.some((s) => !table.secrets.includes(s)) || table.required.some((r) => !t.columns.includes(r)) || table.secrets.some((s) => t.columns.includes(s) && !t.secrets.includes(s))) {
      throw new BackupError(`La estructura de "${t.name}" cambió y no es compatible con este respaldo.`)
    }
  }
  if (c.tenant.id !== tenantId && (await tx.tenant.findUnique({ where: { id: c.tenant.id }, select: { id: true } }))) {
    throw new BackupError('La empresa de este respaldo ya existe en este servidor con otra cuenta. Entra con un administrador de esa empresa para restaurarla.')
  }
  return catalog
}

/** Deja los secretos de una línea cifrados con la clave de este servidor y devuelve la fila como JSON. */
function toInsert(line: string, secrets: string[]) {
  if (!secrets.length) return line
  // La fila se toma como texto (sin reinterpretar números); solo se analizan los secretos, que van al final.
  const at = line.lastIndexOf(',"s":{')
  if (!line.startsWith('{"r":{') || at < 0) throw new BackupError('El respaldo está dañado.')
  const [row, tail] = splitSecrets(line)
  const s = JSON.parse(tail) as Record<string, { p: string } | { raw: string } | null>
  const enc = Object.fromEntries(secrets.map((c) => [c, s[c] == null ? null : 'p' in s[c]! ? encrypt((s[c] as { p: string }).p) : (s[c] as { raw: string }).raw]))
  const rest = JSON.stringify(enc).slice(1)
  return row === '{}' ? `{${rest}` : `${row.slice(0, -1)},${rest}`
}

/** Separa {"r":{…},"s":{…}} recorriendo el primer objeto, sin confundirse con textos que contengan llaves. */
function splitSecrets(line: string): [string, string] {
  let depth = 0
  let str = false
  for (let i = 5; i < line.length; i++) {
    const ch = line[i]
    if (str) {
      if (ch === '\\') i++
      else if (ch === '"') str = false
    } else if (ch === '"') str = true
    else if (ch === '{') depth++
    else if (ch === '}' && --depth === 0) {
      if (line.slice(i + 1, i + 6) !== ',"s":') break
      return [line.slice(5, i + 1), line.slice(i + 6, -1)]
    }
  }
  throw new BackupError('El respaldo está dañado.')
}

/**
 * Reemplaza los datos de la empresa por los del respaldo, en una sola transacción:
 * bloquea las escrituras → `beforeReplace` (respaldo previo) → borra → inserta → vuelve a leer todo y
 * compara filas y huellas. Si algo no coincide o falla, se deshace y no se pierde nada.
 */
export async function restoreBackup(opts: { backup: OpenBackup; tenantId: string; beforeReplace: () => Promise<void> }) {
  const { contents, zip, dek } = opts.backup
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '60s'`)
    await tx.$queryRawUnsafe(`SELECT 1 FROM pg_advisory_xact_lock(hashtext('wispx-restore'))`)
    const catalog = await checkCompatible(tx, contents, opts.tenantId)
    // EXCLUSIVE: nadie escribe mientras tanto (se puede seguir leyendo, que es lo que necesita el respaldo previo).
    await tx.$executeRawUnsafe(`LOCK TABLE ${catalog.map((t) => q(t.name)).join(', ')} IN EXCLUSIVE MODE`)
    await opts.beforeReplace()

    for (const t of [...catalog].reverse()) await tx.$executeRawUnsafe(`DELETE FROM ${q(t.name)} WHERE ${t.scope}`, opts.tenantId)

    for (const table of catalog) {
      const t = contents.tables.find((x) => x.name === table.name)
      if (!t) continue // tabla más nueva que el respaldo: queda vacía
      const list = t.columns.map(q).join(', ')
      const sql = `INSERT INTO ${q(t.name)} (${list}) SELECT ${list} FROM jsonb_populate_recordset(NULL::${q(t.name)}, $1::jsonb)`
      let batch: string[] = []
      let bytes = 0
      const flush = async () => {
        if (batch.length) await tx.$executeRawUnsafe(sql, `[${batch.join(',')}]`)
        batch = []
        bytes = 0
      }
      for await (const line of readLines(zip, dek, `data/${t.name}.bin`)) {
        const row = toInsert(line, t.secrets)
        batch.push(row)
        bytes += row.length
        if (batch.length >= 1000 || bytes > 4_000_000) await flush()
      }
      await flush()
    }

    for (const table of catalog) {
      const t = contents.tables.find((x) => x.name === table.name)
      if (!t) continue
      const h = new RowsHash()
      await dumpTable(tx, { ...table, columns: t.columns, secrets: t.secrets }, contents.tenant.id, (line) => h.add(line))
      if (h.rows !== t.rows || !sameText(h.digest(), t.hash)) throw new BackupError(`La comprobación de "${t.name}" no coincidió con el respaldo. No se cambió nada.`)
    }
    if (contents.tenant.id !== opts.tenantId) {
      await tx.backupRecord.updateMany({ where: { tenantId: opts.tenantId }, data: { tenantId: contents.tenant.id } })
    }
    await tx.backupState.deleteMany({ where: { tenantId: { in: [opts.tenantId, contents.tenant.id] } } })
    await tx.backupState.create({
      data: { tenantId: contents.tenant.id, pausedAt: new Date(), reason: `Se restauró el respaldo del ${new Date(contents.createdAt).toISOString().slice(0, 16).replace('T', ' ')} UTC` },
    })
  }, TX)
}
