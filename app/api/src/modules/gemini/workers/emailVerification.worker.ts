import { Worker, type Job } from "bullmq";
import type { LeadState, Prisma } from "@prisma/client";
import { z } from "zod";
import { redisConnectionOptions } from "../../../lib/ioredis";
import { logger } from "../../../lib/logger";
import { parseJobData } from "../../../lib/job-validation";
import {
  claimLeadForVerification,
  findSweepCandidates,
} from "../../leads/email-verification-sweep.service";
import { emailVerificationQueue } from "../campaign.queue";
import {
  EMAIL_STATUS,
  retryEmailVerification,
  shouldAttemptPaidVerification,
} from "../email-enrichment.agent";
import {
  getSweepBatchSize,
  getSweepMode,
  selectSweepLeads,
} from "../email-verification-sweep";
import { JOB_PRIORITY, QUEUE_POLICY } from "../queue-policy";
import { wireWorkerEvents } from "../worker-runtime";

const policy = QUEUE_POLICY.emailVerification;

const SWEEP_CRON = "*/15 * * * *";
const SWEEP_REGISTER_ATTEMPTS = 8;
const STALE_AFTER_MS = 60 * 60 * 1000;

const ELIGIBLE_LEAD_STATES: LeadState[] = [
  "DISCOVERED",
  "ENRICHED",
  "SIGNALS_EVALUATED",
  "SCORED",
  "EMAIL_REVEALED",
  "CONTENT_PENDING",
  "CONTENT_READY",
  "COMPLIANCE_PENDING",
];

const verifyEmailSchema = z.object({
  leadId: z.string().min(1),
});

type JobLogger = typeof logger;

function neverAttemptedWhere(now: Date): Prisma.LeadWhereInput {
  return {
    deletedAt: null,
    email: { not: null },
    emailSource: { not: null },
    emailVerifiedAt: null,
    emailVerificationProvider: null,
    emailStatus: { in: [EMAIL_STATUS.NOT_ATTEMPTED, EMAIL_STATUS.FOUND] },
    emailValidationStatus: { in: ["UNKNOWN", "REVEALED"] },
    leadState: { in: ELIGIBLE_LEAD_STATES },
    updatedAt: { lt: new Date(now.getTime() - STALE_AFTER_MS) },
  };
}

async function runSweep(log: JobLogger) {
  const mode = getSweepMode();
  if (mode === "off") {
    log.info("[emailVerification.worker] sweep disabled (EMAIL_VERIFY_SWEEP_MODE=off)");
    return { mode, candidates: 0, eligible: 0, submitted: 0 };
  }

  const batchSize = getSweepBatchSize();
  const candidates = await findSweepCandidates(neverAttemptedWhere(new Date()), batchSize * 4);

  const eligible = selectSweepLeads(candidates, shouldAttemptPaidVerification, batchSize);

  if (mode === "dry-run") {
    log.info(
      {
        mode,
        candidates: candidates.length,
        eligible: eligible.length,
        sampleLeadIds: eligible.slice(0, 10).map((lead) => lead.id),
      },
      "[emailVerification.worker] sweep dry run, nothing enqueued",
    );
    return { mode, candidates: candidates.length, eligible: eligible.length, submitted: 0 };
  }

  let submitted = 0;
  for (const lead of eligible) {
    await emailVerificationQueue.add(
      "verify-email",
      { leadId: lead.id },
      { jobId: "verify-email-" + lead.id },
    );
    submitted += 1;
  }

  log.info(
    { mode, candidates: candidates.length, eligible: eligible.length, submitted },
    "[emailVerification.worker] sweep submitted verification jobs",
  );
  return { mode, candidates: candidates.length, eligible: eligible.length, submitted };
}

async function verifyLead(leadId: string, log: JobLogger) {
  const claimed = await claimLeadForVerification(
    leadId,
    neverAttemptedWhere(new Date()),
    EMAIL_STATUS.PENDING_VERIFICATION,
  );

  if (claimed.count === 0) {
    log.info({ leadId }, "[emailVerification.worker] lead no longer eligible, skipping");
    return { leadId, outcome: "skipped" as const };
  }

  log.info({ leadId }, "[emailVerification.worker] claimed lead, verifying");
  await retryEmailVerification(leadId);
  return { leadId, outcome: "handed_off" as const };
}

async function processJob(job: Job) {
  const log = logger.child({
    jobId: job.id,
    jobName: job.name,
    correlationId: job.data?.correlationId,
  });

  switch (job.name) {
    case "verify-sweep":
      return runSweep(log);

    case "verify-email": {
      const { leadId } = parseJobData(verifyEmailSchema, job);
      return verifyLead(leadId, log);
    }

    default:
      throw new Error("[emailVerification.worker] Unknown job type: " + job.name);
  }
}

async function registerSweep(): Promise<void> {
  await emailVerificationQueue.add(
    "verify-sweep",
    {},
    {
      repeat: { pattern: SWEEP_CRON },
      jobId: "verify-sweep-tick",
      priority: JOB_PRIORITY.LOW,
    },
  );
}

async function registerSweepWithRetry(): Promise<void> {
  for (let attempt = 1; attempt <= SWEEP_REGISTER_ATTEMPTS; attempt += 1) {
    try {
      await registerSweep();
      logger.info({ attempt, cron: SWEEP_CRON }, "[emailVerification.worker] Sweep registered");
      return;
    } catch (err) {
      const delayMs = Math.min(5_000 * 2 ** (attempt - 1), 60_000);
      logger.error({ err, attempt, delayMs }, "[emailVerification.worker] Sweep registration failed, retrying");
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs).unref();
      });
    }
  }
  logger.error("[emailVerification.worker] Sweep registration gave up; restart the worker to retry");
}

export const emailVerificationWorker = new Worker(policy.queueName, processJob, {
  connection: redisConnectionOptions,
  concurrency: policy.concurrency,
  lockDuration: policy.lockDuration,
  limiter: policy.limiter,
});

wireWorkerEvents(emailVerificationWorker, policy.queueName);

void registerSweepWithRetry();
