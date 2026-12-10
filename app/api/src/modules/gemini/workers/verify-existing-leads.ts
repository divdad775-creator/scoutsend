import { prisma } from "../../../lib/prisma";
import { redis } from "../../../lib/ioredis";
import { logger } from "../../../lib/logger";
import { retryEmailVerification } from "../email-enrichment.agent";

const PAUSE_KEY = "email-verification:paused";
const LOCK_KEY = "email-verification:existing-leads:lock";
const LOCK_SECONDS = 540;
const CREDIT_FAILURE = /http_40[12]|:account(?:,|$)/;
const ACTIVE_STATUSES = ["RESEARCHING", "GENERATING", "REVIEW", "QUEUED", "SENDING"] as const;

export interface VerifyExistingLeadsResult {
  processed: number;
  paused: boolean;
  skipped?: "paused" | "locked";
}

function positiveInt(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function lastFailureReason(enrichmentData: unknown): string {
  if (typeof enrichmentData !== "object" || enrichmentData === null) return "";
  const state = (enrichmentData as { emailVerification?: unknown }).emailVerification;
  if (typeof state !== "object" || state === null) return "";
  const reason = (state as { lastFailureReason?: unknown }).lastFailureReason;
  return typeof reason === "string" ? reason : "";
}

async function restoreFound(leadId: string): Promise<void> {
  await prisma.lead.updateMany({
    where: { id: leadId, emailStatus: "PENDING_VERIFICATION" },
    data: { emailStatus: "FOUND" },
  });
}

async function verifyBatch(): Promise<VerifyExistingLeadsResult> {
  const batchSize = positiveInt("VERIFY_EXISTING_BATCH_SIZE", 40);
  const pauseSeconds = positiveInt("VERIFY_PAUSE_SECONDS", 900);
  const staleBefore = new Date(
    Date.now() - positiveInt("VERIFY_RETRY_COOLDOWN_HOURS", 6) * 3_600_000,
  );

  const campaigns = await prisma.campaign.findMany({
    where: { deletedAt: null, linkedInAccountId: null, status: { in: [...ACTIVE_STATUSES] } },
    select: { id: true, qualificationThreshold: true },
    orderBy: { updatedAt: "asc" },
  });

  let processed = 0;
  for (const campaign of campaigns) {
    if (processed >= batchSize) break;

    const leads = await prisma.lead.findMany({
      where: {
        campaignId: campaign.id,
        deletedAt: null,
        email: { not: null },
        recommendedAction: { not: "DISQUALIFY" },
        qualificationScore: { gte: campaign.qualificationThreshold ?? 0.5 },
        outreachMessages: { none: {} },
        OR: [
          { emailStatus: "FOUND", emailVerificationProvider: null },
          { emailStatus: "PENDING_VERIFICATION", updatedAt: { lt: staleBefore } },
        ],
      },
      select: { id: true, emailStatus: true },
      orderBy: [{ qualificationScore: "desc" }, { id: "asc" }],
      take: batchSize - processed,
    });

    for (const lead of leads) {
      const fromFound = lead.emailStatus === "FOUND";

      if (fromFound) {
        const claimed = await prisma.lead.updateMany({
          where: { id: lead.id, emailStatus: "FOUND", emailVerificationProvider: null },
          data: { emailStatus: "PENDING_VERIFICATION" },
        });
        if (claimed.count === 0) continue;
      }

      processed++;

      try {
        await retryEmailVerification(lead.id);
      } catch (error) {
        logger.error({ leadId: lead.id, error }, "[verify-existing-leads] verification threw");
        if (fromFound) await restoreFound(lead.id);
        continue;
      }

      const after = await prisma.lead.findUnique({
        where: { id: lead.id },
        select: { emailStatus: true, enrichmentData: true },
      });
      if (after?.emailStatus !== "PENDING_VERIFICATION") continue;

      const reason = lastFailureReason(after.enrichmentData);
      if (!CREDIT_FAILURE.test(reason)) continue;

      if (fromFound) await restoreFound(lead.id);
      await redis.set(PAUSE_KEY, reason, "EX", pauseSeconds);
      logger.warn(
        { leadId: lead.id, reason, pauseSeconds, processed },
        "[verify-existing-leads] provider credits exhausted — verification paused",
      );
      return { processed, paused: true };
    }
  }

  return { processed, paused: false };
}

export async function runVerifyExistingLeads(): Promise<VerifyExistingLeadsResult> {
  if (await redis.get(PAUSE_KEY)) return { processed: 0, paused: true, skipped: "paused" };

  const locked = await redis.set(LOCK_KEY, "1", "EX", LOCK_SECONDS, "NX");
  if (locked !== "OK") return { processed: 0, paused: false, skipped: "locked" };

  try {
    return await verifyBatch();
  } finally {
    await redis.del(LOCK_KEY);
  }
}
