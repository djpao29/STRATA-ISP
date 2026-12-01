-- CreateEnum
CREATE TYPE "SyncState" AS ENUM ('SYNCED', 'PENDING', 'ERROR');

-- CreateTable
CREATE TABLE "service_syncs" (
    "serviceId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "state" "SyncState" NOT NULL,
    "detail" TEXT NOT NULL,
    "notes" TEXT,
    "fingerprint" TEXT NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL,
    "syncedAt" TIMESTAMP(3),

    CONSTRAINT "service_syncs_pkey" PRIMARY KEY ("serviceId")
);

-- CreateTable
CREATE TABLE "mikrotik_sync_logs" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "serviceId" TEXT,
    "customer" TEXT,
    "router" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "detail" TEXT NOT NULL,
    "userName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mikrotik_sync_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "service_syncs_tenantId_state_idx" ON "service_syncs"("tenantId", "state");

-- CreateIndex
CREATE INDEX "mikrotik_sync_logs_tenantId_createdAt_idx" ON "mikrotik_sync_logs"("tenantId", "createdAt");

-- AddForeignKey
ALTER TABLE "service_syncs" ADD CONSTRAINT "service_syncs_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "services"("id") ON DELETE CASCADE ON UPDATE CASCADE;

