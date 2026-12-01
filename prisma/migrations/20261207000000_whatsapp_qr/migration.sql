-- CreateEnum
CREATE TYPE "WaStatus" AS ENUM ('DISCONNECTED', 'WAITING_SCAN', 'CONNECTED', 'RECONNECTING', 'ERROR');

-- CreateEnum
CREATE TYPE "WaAutomationKind" AS ENUM ('PAYMENT_REMINDER', 'INVOICE_PENDING', 'PAYMENT_CONFIRMATION', 'DUE_NOTICE', 'SUSPENSION', 'REACTIVATION', 'MAINTENANCE', 'CUSTOM');

-- CreateEnum
CREATE TYPE "WaMessageKind" AS ENUM ('REPLY', 'MANUAL', 'BULK', 'AUTOMATION', 'PHONE', 'INBOUND');

-- CreateEnum
CREATE TYPE "WaMessageStatus" AS ENUM ('QUEUED', 'SENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'CANCELLED', 'EXPIRED', 'RECEIVED');

-- CreateTable
CREATE TABLE "whatsapp_sessions" (
    "tenantId" TEXT NOT NULL,
    "wanted" BOOLEAN NOT NULL DEFAULT false,
    "status" "WaStatus" NOT NULL DEFAULT 'DISCONNECTED',
    "command" TEXT,
    "credsEnc" TEXT,
    "qrEnc" TEXT,
    "qrAt" TIMESTAMP(3),
    "phone" TEXT,
    "pushName" TEXT,
    "waVersion" TEXT,
    "lastError" TEXT,
    "connectedAt" TIMESTAMP(3),
    "disconnectedAt" TIMESTAMP(3),
    "heartbeatAt" TIMESTAMP(3),
    "riskAcceptedAt" TIMESTAMP(3),
    "riskAcceptedBy" TEXT,
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "pausedAt" TIMESTAMP(3),
    "pausedReason" TEXT,
    "emergency" BOOLEAN NOT NULL DEFAULT false,
    "emergencyAt" TIMESTAMP(3),
    "consecutiveErrors" INTEGER NOT NULL DEFAULT 0,
    "nextSendAt" TIMESTAMP(3),
    "lastSentAt" TIMESTAMP(3),
    "sentInBatch" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "whatsapp_sessions_pkey" PRIMARY KEY ("tenantId")
);

-- CreateTable
CREATE TABLE "whatsapp_keys" (
    "tenantId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "valueEnc" TEXT NOT NULL,

    CONSTRAINT "whatsapp_keys_pkey" PRIMARY KEY ("tenantId","type","keyId")
);

-- CreateTable
CREATE TABLE "whatsapp_settings" (
    "tenantId" TEXT NOT NULL,
    "minDelaySec" INTEGER NOT NULL DEFAULT 20,
    "maxDelaySec" INTEGER NOT NULL DEFAULT 60,
    "randomDelay" BOOLEAN NOT NULL DEFAULT true,
    "batchSize" INTEGER NOT NULL DEFAULT 20,
    "batchPauseMin" INTEGER NOT NULL DEFAULT 10,
    "startMinute" INTEGER NOT NULL DEFAULT 480,
    "endMinute" INTEGER NOT NULL DEFAULT 1200,
    "days" INTEGER[] DEFAULT ARRAY[1, 2, 3, 4, 5, 6]::INTEGER[],
    "maxPerHour" INTEGER NOT NULL DEFAULT 60,
    "maxPerDay" INTEGER NOT NULL DEFAULT 300,
    "replyDelaySec" INTEGER NOT NULL DEFAULT 3,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "retryDelayMin" INTEGER NOT NULL DEFAULT 5,
    "autoPauseErrors" INTEGER NOT NULL DEFAULT 5,
    "duplicateHours" INTEGER NOT NULL DEFAULT 24,
    "expireHours" INTEGER NOT NULL DEFAULT 48,
    "optOutKeywords" TEXT NOT NULL DEFAULT 'BAJA,STOP,NO MOLESTAR,CANCELAR MENSAJES',
    "storeUnknown" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "whatsapp_settings_pkey" PRIMARY KEY ("tenantId")
);

-- CreateTable
CREATE TABLE "whatsapp_templates" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "whatsapp_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "whatsapp_automations" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "kind" "WaAutomationKind" NOT NULL,
    "name" TEXT NOT NULL,
    "templateId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "enabledAt" TIMESTAMP(3),
    "days" INTEGER NOT NULL DEFAULT 0,
    "audience" JSONB,
    "monthDay" INTEGER,
    "onDate" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "whatsapp_automations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "whatsapp_conversations" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "name" TEXT,
    "customerId" TEXT,
    "unread" INTEGER NOT NULL DEFAULT 0,
    "lastText" TEXT,
    "lastAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastInboundAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "whatsapp_conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "whatsapp_messages" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "customerId" TEXT,
    "kind" "WaMessageKind" NOT NULL,
    "status" "WaMessageStatus" NOT NULL,
    "body" TEXT NOT NULL,
    "waId" TEXT,
    "dedupeKey" TEXT,
    "automationId" TEXT,
    "refId" TEXT,
    "scheduledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "readAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),

    CONSTRAINT "whatsapp_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "whatsapp_opt_outs" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "customerId" TEXT,
    "source" TEXT NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "whatsapp_opt_outs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "whatsapp_events" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "level" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "detail" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "whatsapp_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_templates_tenantId_name_key" ON "whatsapp_templates"("tenantId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_automations_tenantId_name_key" ON "whatsapp_automations"("tenantId", "name");

-- CreateIndex
CREATE INDEX "whatsapp_conversations_tenantId_lastAt_idx" ON "whatsapp_conversations"("tenantId", "lastAt");

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_conversations_tenantId_address_key" ON "whatsapp_conversations"("tenantId", "address");

-- CreateIndex
CREATE INDEX "whatsapp_messages_tenantId_status_scheduledAt_idx" ON "whatsapp_messages"("tenantId", "status", "scheduledAt");

-- CreateIndex
CREATE INDEX "whatsapp_messages_tenantId_createdAt_idx" ON "whatsapp_messages"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "whatsapp_messages_conversationId_createdAt_idx" ON "whatsapp_messages"("conversationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_messages_tenantId_waId_key" ON "whatsapp_messages"("tenantId", "waId");

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_messages_tenantId_dedupeKey_key" ON "whatsapp_messages"("tenantId", "dedupeKey");

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_opt_outs_tenantId_address_key" ON "whatsapp_opt_outs"("tenantId", "address");

-- CreateIndex
CREATE INDEX "whatsapp_events_tenantId_createdAt_idx" ON "whatsapp_events"("tenantId", "createdAt");

-- AddForeignKey
ALTER TABLE "whatsapp_settings" ADD CONSTRAINT "whatsapp_settings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_templates" ADD CONSTRAINT "whatsapp_templates_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_automations" ADD CONSTRAINT "whatsapp_automations_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_automations" ADD CONSTRAINT "whatsapp_automations_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "whatsapp_templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_conversations" ADD CONSTRAINT "whatsapp_conversations_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_conversations" ADD CONSTRAINT "whatsapp_conversations_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "whatsapp_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_automationId_fkey" FOREIGN KEY ("automationId") REFERENCES "whatsapp_automations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_opt_outs" ADD CONSTRAINT "whatsapp_opt_outs_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_opt_outs" ADD CONSTRAINT "whatsapp_opt_outs_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_events" ADD CONSTRAINT "whatsapp_events_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

