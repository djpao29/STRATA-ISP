import { randomUUID } from 'crypto'
import { prisma } from '@/lib/prisma'

/**
 * Propiedad de la conexión de cada empresa: un bloqueo en job_locks que se renueva cada pocos segundos.
 * Dos procesos con la misma sesión abierta se expulsan mutuamente y dañan la vinculación.
 */
export const LOCK_TTL_MS = 30_000

export class TenantLock {
  private until = 0
  private readonly name: string
  constructor(
    tenantId: string,
    private readonly owner: string = randomUUID(),
    /** Qué se bloquea: la conexión de WhatsApp (por defecto) o el bot de Telegram. */
    kind: 'whatsapp' | 'telegram' = 'whatsapp'
  ) {
    this.name = `${kind}:${tenantId}`
  }

  /** Toma o renueva el bloqueo. */
  async acquire() {
    const start = Date.now()
    const rows = await prisma.$queryRaw<Array<{ owner: string }>>`
      INSERT INTO job_locks (name, owner, "lockedUntil")
      VALUES (${this.name}, ${this.owner}, now() + make_interval(secs => ${LOCK_TTL_MS / 1000}))
      ON CONFLICT (name) DO UPDATE SET owner = EXCLUDED.owner, "lockedUntil" = EXCLUDED."lockedUntil"
      WHERE job_locks."lockedUntil" < now() OR job_locks.owner = ${this.owner}
      RETURNING owner`
    this.until = rows.length ? start + LOCK_TTL_MS : 0
    return rows.length > 0
  }

  /** ¿Sigue siendo nuestro? Se mide con el reloj local: sin base de datos se considera perdido al caducar. */
  get held() {
    return Date.now() < this.until - 2000
  }

  async release() {
    this.until = 0
    await prisma.$executeRaw`UPDATE job_locks SET "lockedUntil" = now() - interval '1 second' WHERE name = ${this.name} AND owner = ${this.owner}`
  }
}
