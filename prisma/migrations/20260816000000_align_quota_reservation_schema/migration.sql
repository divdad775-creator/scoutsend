ALTER TABLE "QuotaReservation" RENAME COLUMN "targetId" TO "scopeId";

ALTER TABLE "QuotaReservation"
  ADD COLUMN "operationId" TEXT NOT NULL,
  ADD COLUMN "windowStart" TIMESTAMP(3) NOT NULL,
  ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;

DROP INDEX "QuotaReservation_scope_targetId_status_idx";
DROP INDEX "QuotaReservation_expiresAt_idx";

ALTER TABLE "QuotaReservation" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "QuotaReservation" ALTER COLUMN "status" TYPE TEXT;
DROP TYPE "QuotaReservationStatus";
CREATE TYPE "QuotaReservationStatus" AS ENUM ('RESERVED', 'CONSUMED', 'RELEASED', 'HELD');
ALTER TABLE "QuotaReservation"
  ALTER COLUMN "status" TYPE "QuotaReservationStatus" USING "status"::"QuotaReservationStatus";
ALTER TABLE "QuotaReservation" ALTER COLUMN "status" SET DEFAULT 'RESERVED';

CREATE UNIQUE INDEX "QuotaReservation_operationId_scope_scopeId_key"
  ON "QuotaReservation"("operationId", "scope", "scopeId");
CREATE INDEX "QuotaReservation_scope_scopeId_status_idx"
  ON "QuotaReservation"("scope", "scopeId", "status");
CREATE INDEX "QuotaReservation_status_expiresAt_idx"
  ON "QuotaReservation"("status", "expiresAt");
CREATE INDEX "QuotaReservation_operationId_idx"
  ON "QuotaReservation"("operationId");
