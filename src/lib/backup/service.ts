import { randomBytes } from 'crypto'
import { createWriteStream } from 'fs'
import { mkdir, readdir, rename, rm, stat, statfs } from 'fs/promises'
import { basename, join, resolve } from 'path'
import { Readable, Transform } from 'stream'
import { pipeline } from 'stream/promises'
import bcrypt from 'bcryptjs'
import { RateLimiterMemory } from 'rate-limiter-flexible'
import type { BackupKind, BackupRecord } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { audit } from '@/lib/audit'
import { env } from '@/lib/env'
import { modulesSummary } from './catalog'
import { checkCompatible, exportBackup, openBackup, restoreBackup, verifyArchive, type Contents } from './engine'
import { BackupError, MIN_PASSWORD, addPassword, openDek, openZip, rewriteManifest, sha256File } from './format'

export type BackupUser = { id: string; tenantId: string; name: string }

export const backupDir = () => resolve(process.env.BACKUP_DIR || 'backups')
const maxUpload = () => (Number(process.env.BACKUP_MAX_MB) || 2048) * 1024 * 1024
const MIN_FREE = 500 * 1024 * 1024

type State = { busy: boolean; results: Map<string, { record: string; expires: number }> }
const g = globalThis as unknown as { __wispxBackup?: State }
const state = (g.__wispxBackup ??= { busy: false, results: new Map() })

const reauth = new RateLimiterMemory({ points: 5, duration: 15 * 60 })

async function ensureDir() {
  await mkdir(backupDir(), { recursive: true, mode: 0o700 })
  const fs = await statfs(backupDir())
  if (fs.bavail * fs.bsize < MIN_FREE) throw new BackupError('Queda muy poco espacio en el disco del servidor. Libera espacio o borra respaldos antiguos.')
}

/** Confirma que quien pide la operación conoce la contraseña de su cuenta (no basta con una sesión abierta). */
export async function confirmPassword(userId: string, password: string) {
  const limit = await reauth.get(userId)
  if (limit && limit.consumedPoints >= 5) throw new BackupError('Demasiados intentos. Espera 15 minutos.')
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { password: true, isActive: true } })
  if (!user?.isActive || !(await bcrypt.compare(password, user.password))) {
    await reauth.consume(userId).catch(() => undefined)
    throw new BackupError('La contraseña de tu cuenta no es correcta.')
  }
  await reauth.delete(userId)
}

export function checkBackupPassword(password: string) {
  if (password.length < MIN_PASSWORD) throw new BackupError(`La contraseña del respaldo debe tener al menos ${MIN_PASSWORD} caracteres.`)
  if (password.length > 200) throw new BackupError('La contraseña del respaldo es demasiado larga.')
}

const newId = () => randomBytes(12).toString('hex')

/** Los nombres de archivo los pone el servidor; aun así se comprueba que no salgan de la carpeta. */
function filePath(file: string) {
  if (file !== basename(file) || !/^[a-z0-9]+\.zip$/.test(file)) throw new BackupError('Archivo inválido.')
  return join(backupDir(), file)
}

export async function getRecord(tenantId: string, id: string) {
  const r = await prisma.backupRecord.findFirst({ where: { id, tenantId } })
  if (!r) throw new BackupError('El respaldo no existe.')
  return r
}

export function recordPath(r: BackupRecord) {
  if (!r.file || r.status !== 'READY') throw new BackupError('Este respaldo no tiene un archivo disponible.')
  return filePath(r.file)
}

function stamp(d = new Date()) {
  return d.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')
}

const message = (e: unknown) => {
  if (e instanceof BackupError) return e.message
  console.error('[respaldo]', e)
  const text = e instanceof Error ? e.message : ''
  if (/lock timeout|55P03/.test(text)) return 'El sistema está ocupado y no se pudieron bloquear los datos. No se cambió nada: inténtalo de nuevo.'
  if (/Unique constraint|23505|duplicate key/.test(text)) return 'Algún dato del respaldo (por ejemplo, el correo de un usuario) ya lo usa otra empresa de este servidor. No se cambió nada.'
  if (/ENOSPC/.test(text)) return 'Se acabó el espacio en el disco del servidor. No se cambió nada.'
  return 'Error inesperado; no se cambió nada. El detalle quedó en el registro del servidor.'
}

/** Una sola operación pesada a la vez en el servidor. */
function claim() {
  if (state.busy) throw new BackupError('Ya hay un respaldo o una restauración en curso. Espera a que termine.')
  state.busy = true
}

async function runExport(record: BackupRecord, password?: string) {
  const file = `${record.id}.zip`
  try {
    const c = await exportBackup({ tenantId: record.tenantId, id: record.id, dest: filePath(file), password })
    await prisma.backupRecord.update({
      where: { id: record.id },
      data: {
        status: 'READY',
        file,
        size: (await stat(filePath(file))).size,
        rows: c.tables.reduce((s, t) => s + t.rows, 0),
        sha256: await sha256File(filePath(file)),
        detail: c.unreadable ? `${c.unreadable} credencial(es) ya eran ilegibles en este servidor` : null,
        finishedAt: new Date(),
      },
    })
    return c
  } catch (e) {
    await prisma.backupRecord.update({ where: { id: record.id }, data: { status: 'FAILED', detail: message(e), finishedAt: new Date() } })
    throw e
  }
}

async function newRecord(user: BackupUser, kind: BackupKind, name: string, portable: boolean) {
  return prisma.backupRecord.create({ data: { id: newId(), tenantId: user.tenantId, kind, name, portable, userName: user.name } })
}

/** Empieza un respaldo en segundo plano y devuelve su registro. */
export async function startExport(user: BackupUser, password: string) {
  checkBackupPassword(password)
  claim()
  try {
    await ensureDir()
    const record = await newRecord(user, 'MANUAL', `respaldo-${stamp()}.zip`, true)
    void runExport(record, password)
      .then((c) => audit({ tenantId: user.tenantId, userId: user.id, action: 'backup.create', entity: 'Backup', entityId: record.id, details: { rows: c.tables.reduce((s, t) => s + t.rows, 0) } }))
      .catch(() => undefined)
      .finally(() => (state.busy = false))
    return record.id
  } catch (e) {
    state.busy = false
    throw e
  }
}

/** Guarda en disco un ZIP subido (sin cargarlo en memoria) y comprueba que sea un respaldo. */
export async function saveUpload(user: BackupUser, body: ReadableStream<Uint8Array>, originalName: string) {
  claim()
  const id = newId()
  const part = join(backupDir(), `.tmp-${id}.part`)
  try {
    await ensureDir()
    let size = 0
    const max = maxUpload()
    const counter = new Transform({
      transform(chunk: Buffer, _e, cb) {
        size += chunk.length
        cb(size > max ? new BackupError(`El archivo supera el máximo permitido (${Math.round(max / 1024 / 1024)} MB).`) : null, chunk)
      },
    })
    await pipeline(Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]), counter, createWriteStream(part, { mode: 0o600 }))
    const zip = await openZip(part)
    const portable = !!zip.manifest.password
    zip.close()
    await rename(part, filePath(`${id}.zip`))
    const name = originalName.replace(/[^\w.\- ]+/g, '_').slice(0, 100) || 'respaldo.zip'
    await prisma.backupRecord.create({
      data: { id, tenantId: user.tenantId, kind: 'UPLOADED', status: 'READY', name, portable, file: `${id}.zip`, size, sha256: await sha256File(filePath(`${id}.zip`)), userName: user.name, finishedAt: new Date() },
    })
    await audit({ tenantId: user.tenantId, userId: user.id, action: 'backup.upload', entity: 'Backup', entityId: id, details: { name, size } })
    return id
  } catch (e) {
    await rm(join(backupDir(), `${id}.zip`), { force: true })
    throw e
  } finally {
    await rm(part, { force: true })
    state.busy = false
  }
}

function summary(c: Contents) {
  return {
    tenant: c.tenant.name,
    createdAt: c.createdAt,
    rows: c.tables.reduce((s, t) => s + t.rows, 0),
    unreadable: c.unreadable,
    users: c.tables.find((t) => t.name === 'users')?.rows ?? 0,
    modules: modulesSummary(c.tables),
  }
}

/** Abre un respaldo, lo comprueba entero y dice qué contiene, sin cambiar nada. */
export async function inspect(user: BackupUser, id: string, password?: string) {
  const record = await getRecord(user.tenantId, id)
  claim()
  try {
    const b = await openBackup(recordPath(record), password)
    try {
      await verifyArchive(b)
      await prisma.$transaction((tx) => checkCompatible(tx, b.contents, user.tenantId))
      const s = summary(b.contents)
      await prisma.backupRecord.update({ where: { id }, data: { rows: s.rows } })
      return { ...s, sameTenant: b.contents.tenant.id === user.tenantId }
    } finally {
      b.zip.close()
    }
  } finally {
    state.busy = false
  }
}

/** Empieza la restauración. Devuelve un pase de un solo uso para seguirla aunque la sesión deje de valer. */
export async function startRestore(user: BackupUser, id: string, password?: string) {
  const record = await getRecord(user.tenantId, id)
  const path = recordPath(record)
  claim()
  try {
    await ensureDir()
    const backup = await openBackup(path, password)
    const op = await newRecord(user, 'RESTORE', `Restauración de ${record.name}`, false).catch((e) => {
      backup.zip.close()
      throw e
    })
    const token = randomBytes(24).toString('base64url')
    const now = Date.now()
    for (const [k, v] of state.results) if (v.expires < now) state.results.delete(k)
    state.results.set(token, { record: op.id, expires: now + 2 * 60 * 60_000 })
    void (async () => {
      try {
        await verifyArchive(backup)
        await restoreBackup({
          backup,
          tenantId: user.tenantId,
          beforeReplace: async () => {
            // Con la misma contraseña, para que este respaldo también se pueda abrir en otro servidor.
            const pre = await newRecord(user, 'PRE_RESTORE', `antes-de-restaurar-${stamp()}.zip`, !!password)
            await runExport(pre, password)
          },
        })
        const tenantId = backup.contents.tenant.id
        const s = summary(backup.contents)
        await prisma.backupRecord.update({ where: { id: op.id }, data: { status: 'READY', rows: s.rows, detail: `${s.rows} registros recuperados y comprobados`, finishedAt: new Date() } })
        const still = await prisma.user.findFirst({ where: { id: user.id, tenantId }, select: { id: true } })
        await audit({ tenantId, userId: still?.id, action: 'backup.restore', entity: 'Backup', entityId: id, details: { rows: s.rows, by: user.name, backupDate: backup.contents.createdAt } })
      } catch (e) {
        await prisma.backupRecord.update({ where: { id: op.id }, data: { status: 'FAILED', detail: message(e), finishedAt: new Date() } }).catch(() => undefined)
      } finally {
        backup.zip.close()
        state.busy = false
      }
    })()
    return token
  } catch (e) {
    state.busy = false
    throw e
  }
}

export async function restoreStatus(token: string) {
  const r = state.results.get(token)
  if (!r || r.expires < Date.now()) return null
  return prisma.backupRecord.findUnique({ where: { id: r.record }, select: { status: true, detail: true } })
}

/** Pone contraseña a un respaldo automático para poder descargarlo y abrirlo en otro servidor. */
export async function protect(user: BackupUser, id: string, password: string) {
  checkBackupPassword(password)
  const record = await getRecord(user.tenantId, id)
  const path = recordPath(record)
  if (record.portable) throw new BackupError('Este respaldo ya tiene contraseña.')
  claim()
  const part = join(backupDir(), `.tmp-${record.id}.part`)
  try {
    await ensureDir()
    const zip = await openZip(path)
    const manifest = zip.manifest
    zip.close()
    const dek = await openDek(manifest, { encryptionKey: env().ENCRYPTION_KEY })
    await rewriteManifest(path, part, await addPassword(manifest, dek, password), backupDir())
    await rename(part, path)
    await prisma.backupRecord.update({ where: { id }, data: { portable: true, sha256: await sha256File(path), size: (await stat(path)).size } })
  } finally {
    await rm(part, { force: true })
    state.busy = false
  }
}

export async function removeBackup(user: BackupUser, id: string) {
  const record = await getRecord(user.tenantId, id)
  if (record.status === 'RUNNING') throw new BackupError('Todavía está en curso.')
  claim()
  try {
    if (record.file) await rm(filePath(record.file), { force: true })
    await prisma.backupRecord.delete({ where: { id } })
    await audit({ tenantId: user.tenantId, userId: user.id, action: 'backup.delete', entity: 'Backup', entityId: id, details: { name: record.name } })
  } finally {
    state.busy = false
  }
}

/** Al arrancar: lo que quedó a medias por un reinicio se marca como fallido (la base ya lo deshizo sola). */
export async function recoverBackups() {
  await prisma.backupRecord.updateMany({
    where: { status: 'RUNNING' },
    data: { status: 'FAILED', detail: 'El servidor se reinició durante la operación. No se cambió ningún dato.', finishedAt: new Date() },
  })
  for (const f of await readdir(backupDir()).catch(() => [] as string[])) {
    if (f.startsWith('.tmp-') || f.endsWith('.part')) await rm(join(backupDir(), f), { recursive: true, force: true })
  }
}
