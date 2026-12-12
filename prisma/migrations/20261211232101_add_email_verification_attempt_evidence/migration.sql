-- Record address-bound verification attempts separately from positive proof.
-- These fields never establish that an email address is valid.

ALTER TABLE "Lead"
  ADD COLUMN IF NOT EXISTS "emailVerificationAttemptedAddress" TEXT,
  ADD COLUMN IF NOT EXISTS "emailVerificationAttemptedAt" TIMESTAMP(3);
