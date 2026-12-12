import { prisma } from "../../lib/prisma";

// Database access for the verify-existing-leads batch job.
// That job lives under modules/gemini, which may not import prisma directly
// (pnpm lint:agent-boundary), so its queries live here. The job keeps all
// decisions (batching, credit-failure pause, locking); this file only runs queries.

const ACTIVE_STATUSES = ["RESEARCHING", "GENERATING", "REVIEW", "QUEUED", "SENDING"] as const;

export type VerifyDb = {
  lead: {
    findMany: typeof prisma.lead.findMany;
    findUnique: typeof prisma.lead.findUnique;
    updateMany: typeof prisma.lead.updateMany;
  };
  campaign: {
    findMany: typeof prisma.campaign.findMany;
  };
};

/** Non-LinkedIn campaigns that are currently active, least recently updated first. */
export function findActiveCampaignsForVerification(db: VerifyDb = prisma) {
  return db.campaign.findMany({
    where: { deletedAt: null, linkedInAccountId: null, status: { in: [...ACTIVE_STATUSES] } },
    select: { id: true, qualificationThreshold: true },
    orderBy: { updatedAt: "asc" },
  });
}

/** Qualified leads in a campaign that still need a verification attempt. */
export function findLeadsNeedingVerification(
  params: { campaignId: string; qualificationThreshold: number; staleBefore: Date; take: number },
  db: VerifyDb = prisma,
) {
  const { campaignId, qualificationThreshold, staleBefore, take } = params;
  return db.lead.findMany({
    where: {
      campaignId,
      deletedAt: null,
      email: { not: null },
      recommendedAction: { not: "DISQUALIFY" },
      qualificationScore: { gte: qualificationThreshold },
      outreachMessages: { none: {} },
      OR: [
        { emailStatus: "FOUND", emailVerificationProvider: null },
        { emailStatus: "PENDING_VERIFICATION", updatedAt: { lt: staleBefore } },
      ],
    },
    select: { id: true, emailStatus: true },
    orderBy: [{ qualificationScore: "desc" }, { id: "asc" }],
    take,
  });
}

/** FOUND -> PENDING_VERIFICATION, only if still unverified. count 0 means someone else got it. */
export function claimFoundLead(leadId: string, db: VerifyDb = prisma) {
  return db.lead.updateMany({
    where: { id: leadId, emailStatus: "FOUND", emailVerificationProvider: null },
    data: { emailStatus: "PENDING_VERIFICATION" },
  });
}

/** PENDING_VERIFICATION -> FOUND (undo a claim). */
export function restorePendingToFound(leadId: string, db: VerifyDb = prisma) {
  return db.lead.updateMany({
    where: { id: leadId, emailStatus: "PENDING_VERIFICATION" },
    data: { emailStatus: "FOUND" },
  });
}

/** Current status and enrichment data, to read the last verification failure. */
export function findVerificationState(leadId: string, db: VerifyDb = prisma) {
  return db.lead.findUnique({
    where: { id: leadId },
    select: { emailStatus: true, enrichmentData: true },
  });
}
