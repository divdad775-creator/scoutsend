-- ============================================================================
-- Migration: 20261121190000_phase1_send_intent_reply_campaign_contracts
-- Purpose:   Phase 1 schema contracts for unified delivery pipeline & Autopilot:
--              1. SendIntent target polymorphism (OUTREACH_MESSAGE | REPLY),
--                 organizationId, attemptGeneration, scheduledFor, relational
--                 FKs (ON DELETE RESTRICT), XOR check constraint, and active-
--                 intent partial unique indexes (allowing retries after FAILED).
--              2. Reply delivery tracking (draftDeliveryState, draftLastError,
--                 CAS version) and backfill of existing draft states.
--              3. Campaign explicit OutreachApprovalMode enum
--                 (AUTO | REVIEW_ALL | REVIEW_BORDERLINE).
--
-- SAFETY GUARANTEES (Non-Destructive / Additive Only):
--   - Inspects historical SendIntent rows BEFORE adding FKs or partial unique
--     indexes. Raises a clear diagnostic error rather than deleting or mutating
--     historical sending records if orphans or duplicate active intents exist.
--   - Preserves ALL 9 existing SendIntentStatus enum values untouched.
--   - Backfills SendIntent.organizationId deterministically from linked
--     Campaign / OutreachMessage / Lead rows; leaves unresolvable legacy rows
--     NULL instead of writing a hardcoded "org_default" fallback.
--   - Does NOT apply to production; intended for controlled Phase 1 review.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 0. Pre-Flight Historical Data Inspection (Read-Only Checks, Zero Deletions)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_orphaned_outreach_refs INTEGER := 0;
  v_dup_active_outreach    INTEGER := 0;
BEGIN
  SELECT COUNT(*)
  INTO   v_orphaned_outreach_refs
  FROM   "SendIntent" si
  WHERE  si."outreachMessageId" IS NOT NULL
    AND  NOT EXISTS (
      SELECT 1 FROM "OutreachMessage" om WHERE om."id" = si."outreachMessageId"
    );

  IF v_orphaned_outreach_refs > 0 THEN
    RAISE EXCEPTION
      '[Phase 1 Migration Aborted] Found % SendIntent row(s) referencing non-existent OutreachMessage records. Resolve or archive orphaned references manually before enforcing foreign key.',
      v_orphaned_outreach_refs;
  END IF;

  SELECT COUNT(*)
  INTO   v_dup_active_outreach
  FROM (
    SELECT "outreachMessageId"
    FROM   "SendIntent"
    WHERE  "outreachMessageId" IS NOT NULL
      AND  "status" <> 'FAILED'
    GROUP BY "outreachMessageId"
    HAVING COUNT(*) > 1
  ) dup;

  IF v_dup_active_outreach > 0 THEN
    RAISE EXCEPTION
      '[Phase 1 Migration Aborted] Found % OutreachMessage(s) with multiple non-FAILED SendIntent rows. Reconcile duplicate active intents manually before adding SendIntent_active_outreachMessageId_key.',
      v_dup_active_outreach;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 1. Additive Enums (Preserve existing 9 SendIntentStatus values untouched)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'OutreachApprovalMode') THEN
    CREATE TYPE "OutreachApprovalMode" AS ENUM (
      'AUTO',
      'REVIEW_ALL',
      'REVIEW_BORDERLINE'
    );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'SendTargetType') THEN
    CREATE TYPE "SendTargetType" AS ENUM (
      'OUTREACH_MESSAGE',
      'REPLY'
    );
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. Campaign: Explicit Autopilot Outreach Approval Mode
-- ----------------------------------------------------------------------------
ALTER TABLE "Campaign"
  ADD COLUMN IF NOT EXISTS "outreachApprovalMode" "OutreachApprovalMode" NOT NULL DEFAULT 'REVIEW_BORDERLINE';

-- ----------------------------------------------------------------------------
-- 3. Reply: Explicit Delivery State, Error & CAS Version
-- ----------------------------------------------------------------------------
ALTER TABLE "Reply"
  ADD COLUMN IF NOT EXISTS "draftDeliveryState" "DeliveryState",
  ADD COLUMN IF NOT EXISTS "draftLastError"     TEXT,
  ADD COLUMN IF NOT EXISTS "version"            INTEGER NOT NULL DEFAULT 1;

-- Non-destructive state initialization for historical drafts that lack draftDeliveryState
UPDATE "Reply"
SET    "draftDeliveryState" = 'SENT'
WHERE  "draftDeliveryState" IS NULL
  AND  "draftSentAt" IS NOT NULL;

UPDATE "Reply"
SET    "draftDeliveryState" = 'DRAFT'
WHERE  "draftDeliveryState" IS NULL
  AND  "draftSentAt" IS NULL
  AND  "draftBody" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "Reply_draftDeliveryState_idx"
  ON "Reply"("draftDeliveryState");

-- ----------------------------------------------------------------------------
-- 4. SendIntent: Polymorphism, Org Ownership, Retry Generation & Scheduling
-- ----------------------------------------------------------------------------
ALTER TABLE "SendIntent"
  ADD COLUMN IF NOT EXISTS "organizationId"    TEXT,
  ADD COLUMN IF NOT EXISTS "targetType"        "SendTargetType" NOT NULL DEFAULT 'OUTREACH_MESSAGE',
  ADD COLUMN IF NOT EXISTS "replyId"           TEXT,
  ADD COLUMN IF NOT EXISTS "attemptGeneration" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "scheduledFor"      TIMESTAMP(3);

ALTER TABLE "SendIntent"
  ALTER COLUMN "outreachMessageId" DROP NOT NULL,
  ALTER COLUMN "sequenceStep"      DROP NOT NULL;

-- Pre-flight inspection for replyId in case column already existed in target DB
DO $$
DECLARE
  v_orphaned_reply_refs INTEGER := 0;
  v_dup_active_reply    INTEGER := 0;
BEGIN
  SELECT COUNT(*)
  INTO   v_orphaned_reply_refs
  FROM   "SendIntent" si
  WHERE  si."replyId" IS NOT NULL
    AND  NOT EXISTS (
      SELECT 1 FROM "Reply" r WHERE r."id" = si."replyId"
    );

  IF v_orphaned_reply_refs > 0 THEN
    RAISE EXCEPTION
      '[Phase 1 Migration Aborted] Found % SendIntent row(s) referencing non-existent Reply records.',
      v_orphaned_reply_refs;
  END IF;

  SELECT COUNT(*)
  INTO   v_dup_active_reply
  FROM (
    SELECT "replyId"
    FROM   "SendIntent"
    WHERE  "replyId" IS NOT NULL
      AND  "status" <> 'FAILED'
    GROUP BY "replyId"
    HAVING COUNT(*) > 1
  ) dup;

  IF v_dup_active_reply > 0 THEN
    RAISE EXCEPTION
      '[Phase 1 Migration Aborted] Found % Reply row(s) with multiple non-FAILED SendIntent rows.',
      v_dup_active_reply;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 5. Deterministic Backfill (No "org_default" fallback)
-- ----------------------------------------------------------------------------
-- Backfill campaignId when missing from Lead.campaignId
UPDATE "SendIntent" si
SET    "campaignId" = l."campaignId"
FROM   "Lead" l
WHERE  si."campaignId" IS NULL
  AND  si."leadId" = l."id";

-- Backfill organizationId from authoritative Campaign.orgId
UPDATE "SendIntent" si
SET    "organizationId" = c."orgId"
FROM   "Campaign" c
WHERE  si."organizationId" IS NULL
  AND  si."campaignId" = c."id"
  AND  c."orgId" IS NOT NULL;

UPDATE "SendIntent" si
SET    "organizationId" = c."orgId"
FROM   "OutreachMessage" om
JOIN   "Lead" l ON l."id" = om."leadId"
JOIN   "Campaign" c ON c."id" = l."campaignId"
WHERE  si."organizationId" IS NULL
  AND  si."outreachMessageId" = om."id"
  AND  c."orgId" IS NOT NULL;

UPDATE "SendIntent" si
SET    "organizationId" = c."orgId"
FROM   "Lead" l
JOIN   "Campaign" c ON c."id" = l."campaignId"
WHERE  si."organizationId" IS NULL
  AND  si."leadId" = l."id"
  AND  c."orgId" IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 6. Replace Global outreachMessageId Unique Index with Partial Unique Indexes
-- ----------------------------------------------------------------------------
DROP INDEX IF EXISTS "SendIntent_outreachMessageId_key";

CREATE INDEX IF NOT EXISTS "SendIntent_outreachMessageId_idx"
  ON "SendIntent"("outreachMessageId");

CREATE INDEX IF NOT EXISTS "SendIntent_replyId_idx"
  ON "SendIntent"("replyId");

CREATE INDEX IF NOT EXISTS "SendIntent_organizationId_status_idx"
  ON "SendIntent"("organizationId", "status");

CREATE INDEX IF NOT EXISTS "SendIntent_targetType_status_scheduledFor_idx"
  ON "SendIntent"("targetType", "status", "scheduledFor");

-- Partial unique indexes guarantee at most ONE active/non-FAILED SendIntent per
-- target while preserving historical FAILED attempt rows for bounded retries.
CREATE UNIQUE INDEX IF NOT EXISTS "SendIntent_active_outreachMessageId_key"
  ON "SendIntent"("outreachMessageId")
  WHERE "outreachMessageId" IS NOT NULL AND "status" <> 'FAILED';

CREATE UNIQUE INDEX IF NOT EXISTS "SendIntent_active_replyId_key"
  ON "SendIntent"("replyId")
  WHERE "replyId" IS NOT NULL AND "status" <> 'FAILED';

-- ----------------------------------------------------------------------------
-- 7. Referential Foreign Keys & Polymorphic Target XOR Check Constraint
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'SendIntent_outreachMessageId_fkey'
      AND conrelid = '"SendIntent"'::regclass
  ) THEN
    ALTER TABLE "SendIntent"
      ADD CONSTRAINT "SendIntent_outreachMessageId_fkey"
      FOREIGN KEY ("outreachMessageId") REFERENCES "OutreachMessage"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'SendIntent_replyId_fkey'
      AND conrelid = '"SendIntent"'::regclass
  ) THEN
    ALTER TABLE "SendIntent"
      ADD CONSTRAINT "SendIntent_replyId_fkey"
      FOREIGN KEY ("replyId") REFERENCES "Reply"("id")
      ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'SendIntent_target_xor_chk'
      AND conrelid = '"SendIntent"'::regclass
  ) THEN
    ALTER TABLE "SendIntent"
      ADD CONSTRAINT "SendIntent_target_xor_chk"
      CHECK (
        ("targetType" = 'OUTREACH_MESSAGE' AND "outreachMessageId" IS NOT NULL AND "replyId" IS NULL)
        OR
        ("targetType" = 'REPLY' AND "replyId" IS NOT NULL AND "outreachMessageId" IS NULL)
      );
  END IF;
END $$;

