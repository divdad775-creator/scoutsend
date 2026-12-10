-- Default requireVerifiedEmailForGeneration to true for newly created campaigns.
-- Additive column-default change only: no existing Campaign, Lead, SenderMailbox,
-- or Suppression rows are modified.

ALTER TABLE "Campaign"
  ALTER COLUMN "requireVerifiedEmailForGeneration" SET DEFAULT true;

