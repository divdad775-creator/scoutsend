-- Add address-bound evidence for mailbox verification.
-- Additive only: no historical emailVerified values are promoted to trusted proof.
-- No existing Lead rows are modified.

ALTER TABLE "Lead"
  ADD COLUMN IF NOT EXISTS "emailVerifiedAddress" TEXT,
  ADD COLUMN IF NOT EXISTS "emailVerifiedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "emailVerificationProvider" TEXT;
