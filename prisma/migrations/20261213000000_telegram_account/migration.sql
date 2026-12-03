-- CreateEnum
CREATE TYPE "TgAccountStatus" AS ENUM ('DISCONNECTED', 'WAITING_CODE', 'WAITING_PASSWORD', 'CONNECTED', 'ERROR');

-- AlterEnum
ALTER TYPE "ChannelMode" ADD VALUE 'BOTH';

-- AlterTable
ALTER TABLE "whatsapp_messages" ADD COLUMN     "tgVia" TEXT;

-- AlterTable
ALTER TABLE "whatsapp_settings" ADD COLUMN     "tgAccountMaxPerDay" INTEGER NOT NULL DEFAULT 80,
ADD COLUMN     "tgAccountMaxPerHour" INTEGER NOT NULL DEFAULT 20,
ADD COLUMN     "tgAccountMinDelaySec" INTEGER NOT NULL DEFAULT 60;

-- CreateTable
CREATE TABLE "telegram_accounts" (
    "tenantId" TEXT NOT NULL,
    "apiId" INTEGER NOT NULL,
    "apiHashEnc" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "sessionEnc" TEXT,
    "phoneCodeHash" TEXT,
    "status" "TgAccountStatus" NOT NULL DEFAULT 'DISCONNECTED',
    "userId" TEXT,
    "username" TEXT,
    "name" TEXT,
    "lastError" TEXT,
    "floodUntil" TIMESTAMP(3),
    "nextSendAt" TIMESTAMP(3),
    "lastSentAt" TIMESTAMP(3),
    "connectedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "telegram_accounts_pkey" PRIMARY KEY ("tenantId")
);

-- CreateTable
CREATE TABLE "telegram_peers" (
    "customerId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "found" BOOLEAN NOT NULL,
    "userIdEnc" TEXT,
    "accessHashEnc" TEXT,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "telegram_peers_pkey" PRIMARY KEY ("customerId")
);

-- CreateIndex
CREATE INDEX "telegram_peers_tenantId_idx" ON "telegram_peers"("tenantId");

-- AddForeignKey
ALTER TABLE "telegram_accounts" ADD CONSTRAINT "telegram_accounts_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "telegram_peers" ADD CONSTRAINT "telegram_peers_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "telegram_peers" ADD CONSTRAINT "telegram_peers_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

