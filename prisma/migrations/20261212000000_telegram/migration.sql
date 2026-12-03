-- CreateEnum
CREATE TYPE "MsgChannel" AS ENUM ('WHATSAPP', 'TELEGRAM');

-- CreateEnum
CREATE TYPE "ChannelMode" AS ENUM ('WHATSAPP_FIRST', 'WHATSAPP_ONLY', 'TELEGRAM_ONLY');

-- CreateEnum
CREATE TYPE "TgStatus" AS ENUM ('CONNECTED', 'DISCONNECTED', 'ERROR');

-- CreateEnum
CREATE TYPE "AttemptOutcome" AS ENUM ('ACCEPTED', 'RETRY', 'FAILED', 'FALLBACK', 'SKIPPED');

-- AlterTable
ALTER TABLE "whatsapp_messages" ADD COLUMN     "channel" "MsgChannel" NOT NULL DEFAULT 'WHATSAPP',
ADD COLUMN     "fallback" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "tgAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "tgMessageId" TEXT;

-- AlterTable
ALTER TABLE "whatsapp_settings" ADD COLUMN     "autoRetry" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "channelMode" "ChannelMode" NOT NULL DEFAULT 'WHATSAPP_FIRST',
ADD COLUMN     "fallbackEnabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "fallbackStuckMin" INTEGER NOT NULL DEFAULT 60,
ADD COLUMN     "fallbackUndeliveredMin" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "tgMaxAttempts" INTEGER NOT NULL DEFAULT 3,
ADD COLUMN     "tgRetryDelayMin" INTEGER NOT NULL DEFAULT 5;

-- CreateTable
CREATE TABLE "telegram_bots" (
    "tenantId" TEXT NOT NULL,
    "tokenEnc" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "TgStatus" NOT NULL DEFAULT 'CONNECTED',
    "lastError" TEXT,
    "updateOffset" BIGINT NOT NULL DEFAULT 0,
    "connectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastPollAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "telegram_bots_pkey" PRIMARY KEY ("tenantId")
);

-- CreateTable
CREATE TABLE "telegram_links" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "chatIdEnc" TEXT NOT NULL,
    "chatHash" TEXT NOT NULL,
    "username" TEXT,
    "name" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "linkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "unlinkedAt" TIMESTAMP(3),
    "unlinkReason" TEXT,

    CONSTRAINT "telegram_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "telegram_link_codes" (
    "code" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "telegram_link_codes_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "message_attempts" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "channel" "MsgChannel" NOT NULL,
    "outcome" "AttemptOutcome" NOT NULL,
    "error" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "message_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "telegram_links_customerId_key" ON "telegram_links"("customerId");

-- CreateIndex
CREATE INDEX "telegram_links_tenantId_chatHash_idx" ON "telegram_links"("tenantId", "chatHash");

-- CreateIndex
CREATE INDEX "telegram_link_codes_customerId_idx" ON "telegram_link_codes"("customerId");

-- CreateIndex
CREATE INDEX "message_attempts_messageId_at_idx" ON "message_attempts"("messageId", "at");

-- CreateIndex
CREATE INDEX "message_attempts_tenantId_at_idx" ON "message_attempts"("tenantId", "at");

-- CreateIndex
CREATE INDEX "whatsapp_messages_tenantId_channel_status_idx" ON "whatsapp_messages"("tenantId", "channel", "status");

-- AddForeignKey
ALTER TABLE "telegram_bots" ADD CONSTRAINT "telegram_bots_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "telegram_links" ADD CONSTRAINT "telegram_links_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "telegram_links" ADD CONSTRAINT "telegram_links_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "telegram_link_codes" ADD CONSTRAINT "telegram_link_codes_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "telegram_link_codes" ADD CONSTRAINT "telegram_link_codes_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "message_attempts" ADD CONSTRAINT "message_attempts_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "message_attempts" ADD CONSTRAINT "message_attempts_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "whatsapp_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

