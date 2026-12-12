import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";

// Database access for the email-verification sweep worker.
// The worker lives under modules/gemini, which may not import prisma directly
// (pnpm lint:agent-boundary), so its queries live here. The worker decides
// WHICH leads are eligible (the `where`); this file only runs the queries.

const SWEEP_CANDIDATE_SELECT = {
  id: true,
  enrichmentData: true,
  qualificationScore: true,
  recommendedAction: true,
  campaign: {
    select: { qualificationThreshold: true, linkedInAccountId: true },
  },
} as const satisfies Prisma.LeadSelect;

export type SweepCandidate = Prisma.LeadGetPayload<{
  select: typeof SWEEP_CANDIDATE_SELECT;
}>;

export type SweepDb = {
  lead: {
    findMany: typeof prisma.lead.findMany;
    updateMany: typeof prisma.lead.updateMany;
  };
};

/** Oldest-first candidates matching `where`. */
export function findSweepCandidates(
  where: Prisma.LeadWhereInput,
  take: number,
  db: SweepDb = prisma,
) {
  return db.lead.findMany({
    where,
    orderBy: { createdAt: "asc" },
    take,
    select: SWEEP_CANDIDATE_SELECT,
  });
}

/**
 * Atomically moves one lead to `pendingStatus` if it still matches `where`.
 * Returns the number of rows claimed (0 or 1), so concurrent workers cannot
 * both verify the same lead.
 */
export function claimLeadForVerification(
  leadId: string,
  where: Prisma.LeadWhereInput,
  pendingStatus: NonNullable<Prisma.LeadUpdateManyMutationInput["emailStatus"]>,
  db: SweepDb = prisma,
) {
  return db.lead.updateMany({
    where: { id: leadId, ...where },
    data: { emailStatus: pendingStatus },
  });
}
