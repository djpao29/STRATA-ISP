-- CreateEnum
CREATE TYPE "BackupKind" AS ENUM ('MANUAL', 'PRE_RESTORE', 'UPLOADED', 'RESTORE');

-- CreateEnum
CREATE TYPE "BackupStatus" AS ENUM ('RUNNING', 'READY', 'FAILED');

-- CreateTable
CREATE TABLE "backup_records" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "kind" "BackupKind" NOT NULL,
    "status" "BackupStatus" NOT NULL DEFAULT 'RUNNING',
    "file" TEXT,
    "name" TEXT NOT NULL,
    "size" BIGINT NOT NULL DEFAULT 0,
    "rows" INTEGER NOT NULL DEFAULT 0,
    "sha256" TEXT,
    "portable" BOOLEAN NOT NULL DEFAULT false,
    "detail" TEXT,
    "userName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "backup_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "backup_states" (
    "tenantId" TEXT NOT NULL,
    "pausedAt" TIMESTAMP(3) NOT NULL,
    "reason" TEXT NOT NULL,

    CONSTRAINT "backup_states_pkey" PRIMARY KEY ("tenantId")
);

-- CreateIndex
CREATE INDEX "backup_records_tenantId_createdAt_idx" ON "backup_records"("tenantId", "createdAt");

