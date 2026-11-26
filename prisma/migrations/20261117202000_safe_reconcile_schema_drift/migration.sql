-- ============================================================================
-- Migration: 20261117202000_safe_reconcile_schema_drift
-- Purpose:   Safely reconcile live PostgreSQL schema with prisma/schema.prisma
--            while preserving ALL existing tables, columns, enum values, and data.
--
-- DESIGN PRINCIPLES (Non-Destructive):
--   1. NO existing columns are dropped or renamed (e.g., CampaignRun.startedAt,
--      CampaignRun.completedAt, CampaignRunLease.expiresAt,
--      CampaignRunLease.leaseToken, and SenderMailbox.dkimPublicKey are kept).
--   2. Legacy NOT NULL columns omitted by newer Prisma Client writes
--      (CampaignRunLease.expiresAt, CampaignRunLease.leaseToken) have NOT NULL
--      relaxed so new writes do not fail with SQLSTATE 23502.
--   3. New required columns on existing tables are added nullable first,
--      backfilled deterministically from existing rows, and only then locked
--      with NOT NULL constraints.
--   4. Enum types are only extended additively; existing values on QuotaScope
--      (ORGANIZATION, GLOBAL) and orphan QuotaReservationStatus_new are
--      retained pending explicit cleanup approval.
--   5. Unique index Lead_campaignId_domain_key is relaxed to non-unique
--      Lead_campaignId_domain_idx AFTER verifying schema multi-stakeholder
--      requirement, and CampaignRunLease_campaignRunId_key is replaced by
--      (campaignRunId, fencingEpoch) so multi-epoch takeovers succeed.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Enums (Additive Only)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'WarmupState') THEN
    CREATE TYPE "WarmupState" AS ENUM (
      'NOT_STARTED',
      'OBSERVATION',
      'RAMPING',
      'STABLE',
      'COOLDOWN',
      'PAUSED',
      'RECOVERY'
    );
  END IF;
END $$;

ALTER TYPE "Channel" ADD VALUE IF NOT EXISTS 'LINKEDIN_POST_CONNECT';

ALTER TYPE "DeliverabilityEventType" ADD VALUE IF NOT EXISTS 'HEALTH_WARNING';
ALTER TYPE "DeliverabilityEventType" ADD VALUE IF NOT EXISTS 'HEALTH_DEGRADED';
ALTER TYPE "DeliverabilityEventType" ADD VALUE IF NOT EXISTS 'HEALTH_BLOCKED';

ALTER TYPE "OperationStatus" ADD VALUE IF NOT EXISTS 'LEASE_EXPIRED';

-- ----------------------------------------------------------------------------
-- 2. SenderDomain (Add missing warmup columns + index; backfill baseDailyLimit)
-- ----------------------------------------------------------------------------
ALTER TABLE "SenderDomain"
  ADD COLUMN IF NOT EXISTS "baseDailyLimit"           INTEGER,
  ADD COLUMN IF NOT EXISTS "warmupState"              "WarmupState" NOT NULL DEFAULT 'NOT_STARTED',
  ADD COLUMN IF NOT EXISTS "warmupFenceVersion"       INTEGER       NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "warmupDay"                INTEGER       NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "consecutiveHealthyEvals"  INTEGER       NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "consecutiveDegradedEvals" INTEGER       NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "warmupStartedAt"          TIMESTAMP(3);

-- Preserve each domain's configured dailyLimit when initializing baseDailyLimit
UPDATE "SenderDomain"
SET "baseDailyLimit" = COALESCE("dailyLimit", 50)
WHERE "baseDailyLimit" IS NULL;

ALTER TABLE "SenderDomain"
  ALTER COLUMN "baseDailyLimit" SET DEFAULT 50,
  ALTER COLUMN "baseDailyLimit" SET NOT NULL;

CREATE INDEX IF NOT EXISTS "SenderDomain_warmupState_idx"
  ON "SenderDomain"("warmupState");

-- ----------------------------------------------------------------------------
-- 3. SenderMailbox (Add missing warmup columns; preserve dkimPublicKey)
-- ----------------------------------------------------------------------------
ALTER TABLE "SenderMailbox"
  ADD COLUMN IF NOT EXISTS "warmupState"              "WarmupState" NOT NULL DEFAULT 'NOT_STARTED',
  ADD COLUMN IF NOT EXISTS "warmupFenceVersion"       INTEGER       NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "warmupDay"                INTEGER       NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "consecutiveHealthyEvals"  INTEGER       NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "consecutiveDegradedEvals" INTEGER       NOT NULL DEFAULT 0;

ALTER TABLE "SenderMailbox"
  ALTER COLUMN "dkimSelector" SET DEFAULT 'default';

CREATE INDEX IF NOT EXISTS "SenderMailbox_warmupState_idx"
  ON "SenderMailbox"("warmupState");

-- ----------------------------------------------------------------------------
-- 4. CampaignRun (Add CAS/fencing columns; preserve startedAt & completedAt)
-- ----------------------------------------------------------------------------
ALTER TABLE "CampaignRun"
  ADD COLUMN IF NOT EXISTS "fencingEpoch"   INTEGER,
  ADD COLUMN IF NOT EXISTS "version"        INTEGER,
  ADD COLUMN IF NOT EXISTS "logicalVersion" INTEGER;

UPDATE "CampaignRun"
SET
  "fencingEpoch"   = COALESCE("fencingEpoch", 1),
  "version"        = COALESCE("version", 1),
  "logicalVersion" = COALESCE("logicalVersion", 1)
WHERE "fencingEpoch" IS NULL
   OR "version" IS NULL
   OR "logicalVersion" IS NULL;

ALTER TABLE "CampaignRun"
  ALTER COLUMN "fencingEpoch"   SET DEFAULT 1,
  ALTER COLUMN "fencingEpoch"   SET NOT NULL,
  ALTER COLUMN "version"        SET DEFAULT 1,
  ALTER COLUMN "version"        SET NOT NULL,
  ALTER COLUMN "logicalVersion" SET DEFAULT 1,
  ALTER COLUMN "logicalVersion" SET NOT NULL;

CREATE INDEX IF NOT EXISTS "CampaignRun_campaignId_status_idx"
  ON "CampaignRun"("campaignId", "status");

-- ----------------------------------------------------------------------------
-- 5. CampaignRunLease (Add multi-epoch lease columns + backfill; keep legacy cols)
-- ----------------------------------------------------------------------------
-- Allow legacy columns omitted by current Prisma writes to be NULL on new inserts
ALTER TABLE "CampaignRunLease"
  ALTER COLUMN "expiresAt"  DROP NOT NULL,
  ALTER COLUMN "leaseToken" DROP NOT NULL;

ALTER TABLE "CampaignRunLease"
  ADD COLUMN IF NOT EXISTS "workerId"       TEXT,
  ADD COLUMN IF NOT EXISTS "fencingEpoch"   INTEGER,
  ADD COLUMN IF NOT EXISTS "leaseVersion"   INTEGER,
  ADD COLUMN IF NOT EXISTS "leaseExpiresAt" TIMESTAMP(3);

-- Deterministic backfill from linked CampaignRun + legacy leaseToken/expiresAt
UPDATE "CampaignRunLease" l
SET
  "workerId"       = COALESCE(l."workerId", 'legacy:' || COALESCE(NULLIF(l."leaseToken", ''), l.id)),
  "fencingEpoch"   = COALESCE(l."fencingEpoch", cr."fencingEpoch", 1),
  "leaseVersion"   = COALESCE(l."leaseVersion", 1),
  "leaseExpiresAt" = COALESCE(l."leaseExpiresAt", l."expiresAt", l."createdAt", CURRENT_TIMESTAMP)
FROM "CampaignRun" cr
WHERE l."campaignRunId" = cr.id
  AND (
    l."workerId" IS NULL
    OR l."fencingEpoch" IS NULL
    OR l."leaseVersion" IS NULL
    OR l."leaseExpiresAt" IS NULL
  );

-- Safety pass in case any row was missed
UPDATE "CampaignRunLease"
SET
  "workerId"       = COALESCE("workerId", 'legacy:' || COALESCE(NULLIF("leaseToken", ''), id)),
  "fencingEpoch"   = COALESCE("fencingEpoch", 1),
  "leaseVersion"   = COALESCE("leaseVersion", 1),
  "leaseExpiresAt" = COALESCE("leaseExpiresAt", "expiresAt", "createdAt", CURRENT_TIMESTAMP)
WHERE "workerId" IS NULL
   OR "fencingEpoch" IS NULL
   OR "leaseVersion" IS NULL
   OR "leaseExpiresAt" IS NULL;

ALTER TABLE "CampaignRunLease"
  ALTER COLUMN "workerId"       SET NOT NULL,
  ALTER COLUMN "fencingEpoch"   SET NOT NULL,
  ALTER COLUMN "leaseVersion"   SET DEFAULT 1,
  ALTER COLUMN "leaseVersion"   SET NOT NULL,
  ALTER COLUMN "leaseExpiresAt" SET NOT NULL;

-- Replace 1-per-run unique index with per-(campaignRunId, fencingEpoch) unique index
-- so epoch takeovers can insert new lease rows without unique-constraint failure.
DROP INDEX IF EXISTS "CampaignRunLease_campaignRunId_key";

CREATE UNIQUE INDEX IF NOT EXISTS "CampaignRunLease_campaignRunId_fencingEpoch_key"
  ON "CampaignRunLease"("campaignRunId", "fencingEpoch");

CREATE INDEX IF NOT EXISTS "CampaignRunLease_workerId_leaseExpiresAt_idx"
  ON "CampaignRunLease"("workerId", "leaseExpiresAt");

CREATE INDEX IF NOT EXISTS "CampaignRunLease_leaseExpiresAt_idx"
  ON "CampaignRunLease"("leaseExpiresAt");

-- ----------------------------------------------------------------------------
-- 6. Lead (Add missing research/sequence columns; relax domain uniqueness)
-- ----------------------------------------------------------------------------
ALTER TABLE "Lead"
  ADD COLUMN IF NOT EXISTS "researchCard"            JSONB,
  ADD COLUMN IF NOT EXISTS "researchCardGeneratedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "sequenceInitError"       TEXT;

-- Multiple stakeholder leads per domain per campaign are allowed by schema.prisma
CREATE INDEX IF NOT EXISTS "Lead_campaignId_domain_idx"
  ON "Lead"("campaignId", "domain");

DROP INDEX IF EXISTS "Lead_campaignId_domain_key";

CREATE INDEX IF NOT EXISTS "Lead_campaignId_leadState_deletedAt_idx"
  ON "Lead"("campaignId", "leadState", "deletedAt");

-- ----------------------------------------------------------------------------
-- 7. Remaining Table Drift (BrandSettings, Company, Operation, OutreachMessage,
--    QuotaReservation, Reply, WarmupInteraction)
-- ----------------------------------------------------------------------------
ALTER TABLE "BrandSettings"
  ADD COLUMN IF NOT EXISTS "provenStats" JSONB;

ALTER TABLE "Company"
  ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "Operation"
  ADD COLUMN IF NOT EXISTS "leaseVersion" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "QuotaReservation"
  ALTER COLUMN "amount" SET DEFAULT 1;

ALTER TABLE "Reply"
  ADD COLUMN IF NOT EXISTS "isRead"       BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "snoozedUntil" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "Reply_isRead_idx"
  ON "Reply"("isRead");

CREATE INDEX IF NOT EXISTS "Reply_snoozedUntil_idx"
  ON "Reply"("snoozedUntil");

CREATE INDEX IF NOT EXISTS "Reply_intent_createdAt_idx"
  ON "Reply"("intent", "createdAt");

-- Normalize OutreachMessage.claimExpiresAt from timestamptz -> TIMESTAMP(3) UTC
-- Explicitly converts via AT TIME ZONE 'UTC' to avoid session timezone (+03) shift.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'OutreachMessage'
      AND column_name = 'claimExpiresAt'
      AND data_type = 'timestamp with time zone'
  ) THEN
    ALTER TABLE "OutreachMessage"
      ALTER COLUMN "claimExpiresAt" TYPE TIMESTAMP(3)
      USING ("claimExpiresAt" AT TIME ZONE 'UTC');
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "OutreachMessage_claimExpiresAt_idx"
  ON "OutreachMessage"("claimExpiresAt");

CREATE INDEX IF NOT EXISTS "OutreachMessage_channel_idx"
  ON "OutreachMessage"("channel");

CREATE INDEX IF NOT EXISTS "WarmupInteraction_senderMailboxId_createdAt_idx"
  ON "WarmupInteraction"("senderMailboxId", "createdAt");

-- ----------------------------------------------------------------------------
-- 8. New Tables: WarmupDecisionLog & _CampaignMailboxes (with M:N Backfill)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "WarmupDecisionLog" (
  "id"                       TEXT         NOT NULL,
  "scope"                    TEXT         NOT NULL,
  "entityId"                 TEXT         NOT NULL,
  "policyVersion"            TEXT         NOT NULL,
  "inputHash"                TEXT         NOT NULL,
  "action"                   TEXT         NOT NULL,
  "previousState"            TEXT         NOT NULL,
  "nextState"                TEXT         NOT NULL,
  "previousLimit"            INTEGER      NOT NULL,
  "effectiveLimit"           INTEGER      NOT NULL,
  "targetLimit"              INTEGER      NOT NULL,
  "health"                   TEXT         NOT NULL,
  "reasons"                  JSONB        NOT NULL,
  "insufficientData"         BOOLEAN      NOT NULL DEFAULT false,
  "consecutiveHealthyEvals"  INTEGER      NOT NULL DEFAULT 0,
  "consecutiveDegradedEvals" INTEGER      NOT NULL DEFAULT 0,
  "fenceVersion"             INTEGER      NOT NULL DEFAULT 0,
  "warmupDay"                INTEGER      NOT NULL DEFAULT 0,
  "senderMailboxId"          TEXT,
  "senderDomainId"           TEXT,
  "createdAt"                TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "WarmupDecisionLog_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "WarmupDecisionLog_entityId_idx"
  ON "WarmupDecisionLog"("entityId");

CREATE INDEX IF NOT EXISTS "WarmupDecisionLog_scope_entityId_idx"
  ON "WarmupDecisionLog"("scope", "entityId");

CREATE INDEX IF NOT EXISTS "WarmupDecisionLog_senderMailboxId_idx"
  ON "WarmupDecisionLog"("senderMailboxId");

CREATE INDEX IF NOT EXISTS "WarmupDecisionLog_senderDomainId_idx"
  ON "WarmupDecisionLog"("senderDomainId");

CREATE INDEX IF NOT EXISTS "WarmupDecisionLog_createdAt_idx"
  ON "WarmupDecisionLog"("createdAt");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_schema = 'public'
      AND table_name = 'WarmupDecisionLog'
      AND constraint_name = 'WarmupDecisionLog_senderMailboxId_fkey'
  ) THEN
    ALTER TABLE "WarmupDecisionLog"
      ADD CONSTRAINT "WarmupDecisionLog_senderMailboxId_fkey"
      FOREIGN KEY ("senderMailboxId") REFERENCES "SenderMailbox"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_schema = 'public'
      AND table_name = 'WarmupDecisionLog'
      AND constraint_name = 'WarmupDecisionLog_senderDomainId_fkey'
  ) THEN
    ALTER TABLE "WarmupDecisionLog"
      ADD CONSTRAINT "WarmupDecisionLog_senderDomainId_fkey"
      FOREIGN KEY ("senderDomainId") REFERENCES "SenderDomain"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "_CampaignMailboxes" (
  "A" TEXT NOT NULL,
  "B" TEXT NOT NULL,

  CONSTRAINT "_CampaignMailboxes_AB_pkey" PRIMARY KEY ("A", "B")
);

CREATE INDEX IF NOT EXISTS "_CampaignMailboxes_B_index"
  ON "_CampaignMailboxes"("B");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_schema = 'public'
      AND table_name = '_CampaignMailboxes'
      AND constraint_name = '_CampaignMailboxes_A_fkey'
  ) THEN
    ALTER TABLE "_CampaignMailboxes"
      ADD CONSTRAINT "_CampaignMailboxes_A_fkey"
      FOREIGN KEY ("A") REFERENCES "Campaign"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_schema = 'public'
      AND table_name = '_CampaignMailboxes'
      AND constraint_name = '_CampaignMailboxes_B_fkey'
  ) THEN
    ALTER TABLE "_CampaignMailboxes"
      ADD CONSTRAINT "_CampaignMailboxes_B_fkey"
      FOREIGN KEY ("B") REFERENCES "SenderMailbox"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Preserve any existing Campaign.senderMailboxId assignment in the M:N pool
INSERT INTO "_CampaignMailboxes" ("A", "B")
SELECT c."id", c."senderMailboxId"
FROM "Campaign" c
WHERE c."senderMailboxId" IS NOT NULL
ON CONFLICT ("A", "B") DO NOTHING;
