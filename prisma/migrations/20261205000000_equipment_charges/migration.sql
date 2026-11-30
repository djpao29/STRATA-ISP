-- CreateEnum
CREATE TYPE "EquipmentChargeStatus" AS ENUM ('PENDING', 'INVOICED', 'CANCELLED');

-- CreateTable
CREATE TABLE "equipment_charges" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "equipment" TEXT NOT NULL,
    "cost" DECIMAL(10,2),
    "amount" DECIMAL(10,2) NOT NULL,
    "changedAt" TIMESTAMP(3) NOT NULL,
    "notes" TEXT,
    "status" "EquipmentChargeStatus" NOT NULL DEFAULT 'PENDING',
    "invoiceId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "equipment_charges_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "equipment_charges_tenantId_status_idx" ON "equipment_charges"("tenantId", "status");

-- CreateIndex
CREATE INDEX "equipment_charges_customerId_status_idx" ON "equipment_charges"("customerId", "status");

-- CreateIndex
CREATE INDEX "equipment_charges_invoiceId_idx" ON "equipment_charges"("invoiceId");

-- AddForeignKey
ALTER TABLE "equipment_charges" ADD CONSTRAINT "equipment_charges_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "equipment_charges" ADD CONSTRAINT "equipment_charges_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "equipment_charges" ADD CONSTRAINT "equipment_charges_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "equipment_charges" ADD CONSTRAINT "equipment_charges_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

