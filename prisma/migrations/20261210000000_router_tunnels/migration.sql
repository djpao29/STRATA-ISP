-- CreateEnum
CREATE TYPE "TunnelStatus" AS ENUM ('PENDING', 'UP', 'DOWN', 'REVOKED');

-- CreateTable
CREATE TABLE "router_tunnels" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "routerId" TEXT NOT NULL,
    "slot" INTEGER,
    "privateKeyEnc" TEXT,
    "publicKey" TEXT NOT NULL,
    "peerPublicKey" TEXT NOT NULL,
    "presharedKeyEnc" TEXT,
    "address" TEXT NOT NULL,
    "addresses" TEXT NOT NULL,
    "dns" TEXT,
    "endpointHost" TEXT NOT NULL,
    "endpointPort" INTEGER NOT NULL,
    "allowedIPs" TEXT,
    "keepalive" INTEGER,
    "listenPort" INTEGER,
    "routerAddress" TEXT NOT NULL,
    "status" "TunnelStatus" NOT NULL DEFAULT 'PENDING',
    "lastHandshakeAt" TIMESTAMP(3),
    "rxBytes" BIGINT NOT NULL DEFAULT 0,
    "txBytes" BIGINT NOT NULL DEFAULT 0,
    "currentEndpoint" TEXT,
    "lastCheckedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "routerPeerName" TEXT,
    "routerInterface" TEXT,
    "routerPeerDynamic" BOOLEAN,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "router_tunnels_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "router_tunnels_routerId_key" ON "router_tunnels"("routerId");

-- CreateIndex
CREATE UNIQUE INDEX "router_tunnels_slot_key" ON "router_tunnels"("slot");

-- CreateIndex
CREATE INDEX "router_tunnels_tenantId_peerPublicKey_idx" ON "router_tunnels"("tenantId", "peerPublicKey");

-- CreateIndex
CREATE INDEX "router_tunnels_publicKey_idx" ON "router_tunnels"("publicKey");

-- AddForeignKey
ALTER TABLE "router_tunnels" ADD CONSTRAINT "router_tunnels_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "router_tunnels" ADD CONSTRAINT "router_tunnels_routerId_fkey" FOREIGN KEY ("routerId") REFERENCES "routers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
