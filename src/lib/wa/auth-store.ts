import type { AuthenticationCreds, SignalDataSet, SignalDataTypeMap, SignalKeyStore } from 'baileys'
import { prisma } from '@/lib/prisma'
import { decrypt, encrypt } from '@/lib/crypto'

type Baileys = typeof import('baileys')

/**
 * Guarda la sesión en la base de datos, siempre cifrada con ENCRYPTION_KEY (nunca en archivos ni en texto plano).
 * `owned` evita que un proceso que ya perdió la conexión sobrescriba las claves del nuevo propietario.
 */
export async function loadAuth(tenantId: string, b: Pick<Baileys, 'initAuthCreds' | 'BufferJSON' | 'proto'>, owned: () => boolean) {
  const row = await prisma.waSession.findUnique({ where: { tenantId }, select: { credsEnc: true } })
  const creds: AuthenticationCreds = row?.credsEnc ? JSON.parse(decrypt(row.credsEnc), b.BufferJSON.reviver) : b.initAuthCreds()

  const keys: SignalKeyStore = {
    async get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
      const rows = await prisma.waKey.findMany({ where: { tenantId, type, keyId: { in: ids } } })
      const out: { [id: string]: SignalDataTypeMap[T] } = {}
      for (const r of rows) {
        let value = JSON.parse(decrypt(r.valueEnc), b.BufferJSON.reviver)
        if (type === 'app-state-sync-key') value = b.proto.Message.AppStateSyncKeyData.fromObject(value)
        out[r.keyId] = value
      }
      return out
    },
    async set(data: SignalDataSet) {
      if (!owned()) throw new Error('Otro proceso posee la sesión de WhatsApp.')
      const save: Array<[string, string, string]> = []
      const drop = new Map<string, string[]>()
      for (const [type, entries] of Object.entries(data)) {
        for (const [id, value] of Object.entries(entries ?? {})) {
          if (value) save.push([type, id, encrypt(JSON.stringify(value, b.BufferJSON.replacer))])
          else drop.set(type, [...(drop.get(type) ?? []), id])
        }
      }
      await prisma.$transaction([
        ...[...drop].map(([type, ids]) => prisma.waKey.deleteMany({ where: { tenantId, type, keyId: { in: ids } } })),
        ...(save.length
          ? [
              prisma.$executeRaw`
                INSERT INTO whatsapp_keys ("tenantId", type, "keyId", "valueEnc")
                SELECT ${tenantId}, t, k, v FROM unnest(${save.map((s) => s[0])}::text[], ${save.map((s) => s[1])}::text[], ${save.map((s) => s[2])}::text[]) AS x(t, k, v)
                ON CONFLICT ("tenantId", type, "keyId") DO UPDATE SET "valueEnc" = EXCLUDED."valueEnc"`,
            ]
          : []),
      ])
    },
  }

  // Las escrituras van en fila: la última versión de las credenciales es siempre la que queda guardada.
  let chain: Promise<unknown> = Promise.resolve()
  const saveCreds = () => {
    const work = chain.then(async () => {
      if (!owned()) return
      const credsEnc = encrypt(JSON.stringify(creds, b.BufferJSON.replacer))
      await prisma.waSession.update({ where: { tenantId }, data: { credsEnc } })
    })
    chain = work.catch(() => undefined)
    return work
  }
  return { state: { creds, keys }, saveCreds, settled: () => chain }
}

/** Borra la sesión guardada (al desvincular o volver a vincular). */
export async function wipeAuth(tenantId: string) {
  await prisma.$transaction([
    prisma.waKey.deleteMany({ where: { tenantId } }),
    prisma.waSession.update({ where: { tenantId }, data: { credsEnc: null, qrEnc: null, qrAt: null, phone: null, pushName: null } }),
  ])
}
