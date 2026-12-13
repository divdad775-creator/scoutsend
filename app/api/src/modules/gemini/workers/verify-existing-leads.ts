import pLimit from "p-limit";
import {
  claimFoundLead,
  findActiveCampaignsForVerification,
  findLeadsNeedingVerification,
  findVerificationState,
  restorePendingToFound,
} from "../../leads/verify-existing-leads.service";
import { redis } from "../../../lib/ioredis";
import { logger } from "../../../lib/logger";
import { retryEmailVerification } from "../email-enrichment.agent";

const PAUSE_KEY = "email-verification:paused";
const LOCK_KEY = "email-verification:existing-leads:lock";
const LOCK_SECONDS = 540;
const START_WINDOW_MS = 390_000;
const CREDIT_FAILURE = /http_40[12]|:account(?:,|$)/;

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
  await restorePendingToFound(leadId);
}

type EligibleLead = Awaited<ReturnType<typeof findLeadsNeedingVerification>>[number];

async function verifyBatch(): Promise<VerifyExistingLeadsResult> {
  const batchSize = positiveInt("VERIFY_EXISTING_BATCH_SIZE", 40);
  const pauseSeconds = positiveInt("VERIFY_PAUSE_SECONDS", 900);
  const staleBefore = new Date(
    Date.now() - positiveInt("VERIFY_RETRY_COOLDOWN_HOURS", 6) * 3_600_000,
  );

  const limit = pLimit(positiveInt("VERIFY_EXISTING_CONCURRENCY", 5));
  const startDeadline = Date.now() + START_WINDOW_MS;
  let processed = 0;
  let paused = false;

  const canStart = (): boolean => !paused && Date.now() < startDeadline;

  async function verifyLead(lead: EligibleLead): Promise<void> {
    if (!canStart()) return;

    const fromFound = lead.emailStatus === "FOUND";

    if (fromFound) {
      const claimed = await claimFoundLead(lead.id);
      if (claimed.count === 0) return;
    }

    processed++;

    try {
      await retryEmailVerification(lead.id);
    } catch (error) {
      logger.error({ leadId: lead.id, error }, "[verify-existing-leads] verification threw");
      if (fromFound) await restoreFound(lead.id);
      return;
    }

    const after = await findVerificationState(lead.id);
    if (after?.emailStatus !== "PENDING_VERIFICATION") return;

    const reason = lastFailureReason(after.enrichmentData);
    if (!CREDIT_FAILURE.test(reason)) return;

    if (fromFound) await restoreFound(lead.id);
    paused = true;
    await redis.set(PAUSE_KEY, reason, "EX", pauseSeconds);
    logger.warn(
      { leadId: lead.id, reason, pauseSeconds, processed },
      "[verify-existing-leads] provider credits exhausted — verification paused",
    );
  }

  const campaigns = await findActiveCampaignsForVerification();

  for (const campaign of campaigns) {
    if (processed >= batchSize || !canStart()) break;

    const leads = await findLeadsNeedingVerification({
      campaignId: campaign.id,
      qualificationThreshold: campaign.qualificationThreshold ?? 0.5,
      staleBefore,
      take: batchSize - processed,
    });

    const results = await Promise.allSettled(leads.map((lead) => limit(() => verifyLead(lead))));
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failed) throw failed.reason;
  }

  return { processed, paused };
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
