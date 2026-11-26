/**
 * enqueueCampaignRun — shared, idempotent, Redis-locked enqueue helper.
 *
 * Both launch entry points (campaigns.service.ts and orchestration.controller.ts)
 * must call this function instead of calling campaignQueue.add() directly.
 *
 * Safety guarantees:
 *  1. Redis lock `lock:campaign-enqueue:<campaignId>` prevents concurrent enqueues.
 *     Key is intentionally distinct from the worker-side launch lock
 *     (`lock:campaign-launch:<campaignId>`) to avoid collisions.
 *  2. Deterministic BullMQ job ID `run-pipeline-<campaignId>` is preserved.
 *  3. Any existing job in a live state → HTTP 409 (fail-closed).
 *  4. Terminal jobs (failed/completed) are removed and re-enqueued.
 *  5. Post-enqueue verification confirms the job ID and enqueueToken match.
 *  6. Sequence steps are validated before the job is added.
 *  7. Lock release uses a Lua compare-and-delete to avoid deleting another
 *     request's lock token.
 *  8. Lock is extended mid-operation to prevent expiry during valid work.
 */

import { randomUUID } from "crypto";
import { Channel, StepTrigger } from "@prisma/client";
import { redis } from "../../lib/ioredis";
import { campaignQueue } from "../gemini/campaign.queue";
import { prisma } from "../../lib/prisma";
import { validateSequenceSteps, SequenceStepInput } from "../sequences/sequence.service";
import { ConflictError, ValidationError } from "../../lib/errors";
import { logger } from "../../lib/logger";

// ---------------------------------------------------------------------------
// Constants (exported for test assertions)
// ---------------------------------------------------------------------------

export const LOCK_TTL_MS = 30_000;
export const LOCK_EXTEND_MS = 15_000;

/** Lua compare-and-delete: only deletes the key if the stored value equals ARGV[1]. */
export const RELEASE_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
else
  return 0
end
`;

/** Lua compare-and-extend: extends TTL only if the stored value equals ARGV[1]. */
export const EXTEND_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('pexpire', KEYS[1], ARGV[2])
else
  return 0
end
`;

/** BullMQ states that indicate a live (not yet terminal) job. */
export const LIVE_STATES = new Set([
  "waiting",
  "active",
  "delayed",
  "paused",
  "waiting-children",
  "prioritized",
]);

/** BullMQ states that are terminal and can be removed before re-enqueueing. */
export const TERMINAL_STATES = new Set(["failed", "completed"]);

// ---------------------------------------------------------------------------
// Dependency injection interface
// ---------------------------------------------------------------------------

/** Minimal Redis operations needed by the enqueue helper. */
export interface EnqueueRedis {
  set(
    key: string,
    value: string,
    expiryMode: string,
    time: number,
    setMode: string,
  ): Promise<"OK" | null>;
  eval(
    script: string,
    numKeys: number,
    ...args: (string | number)[]
  ): Promise<unknown>;
}

/** Minimal BullMQ job shape. */
export interface EnqueueJob {
  id: string | undefined;
  data: Record<string, unknown>;
  getState(): Promise<string>;
  remove(): Promise<void>;
}

/** Minimal BullMQ queue operations. */
export interface EnqueueQueue {
  getJob(id: string): Promise<EnqueueJob | undefined | null>;
  add(
    name: string,
    data: Record<string, unknown>,
    opts: Record<string, unknown>,
  ): Promise<EnqueueJob>;
}

/** Minimal Prisma operations (sequenceStep.findMany). */
export interface EnqueuePrisma {
  sequenceStep: {
    findMany(args: {
      where: { campaignId: string };
      orderBy: { stepIndex: "asc" };
      select: {
        stepIndex: true;
        channel: true;
        trigger: true;
        delayDays: true;
        messageTemplate: true;
        subjectTemplate: true;
      };
    }): Promise<
      Array<{
        stepIndex: number;
        channel: Channel;
        trigger: StepTrigger | null;
        delayDays: number;
        messageTemplate: string | null;
        subjectTemplate: string | null;
      }>
    >;
  };
}

/** Minimal logger. */
export interface EnqueueLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

/** Validation function signature (matches validateSequenceSteps). */
export type ValidateStepsFn = (steps: SequenceStepInput[]) => string | null;

/** All injectable dependencies for the core enqueue logic. */
export interface EnqueueDeps {
  redis: EnqueueRedis;
  queue: EnqueueQueue;
  prisma: EnqueuePrisma;
  logger: EnqueueLogger;
  validateSequenceSteps: ValidateStepsFn;
  generateToken?: () => string;
}

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

export interface EnqueueResult {
  jobId: string;
  state: string;
  enqueueToken: string;
}

// ---------------------------------------------------------------------------
// Core implementation — injectable, testable
// ---------------------------------------------------------------------------

/**
 * Core enqueue logic. Accepts all dependencies via `deps` so that:
 *  - The public `enqueueCampaignRun` wires it to real infrastructure.
 *  - Tests inject fakes and call this exact code path.
 */
export async function _enqueueCampaignRunCore(
  campaignId: string,
  triggeredBy: string,
  deps: EnqueueDeps,
): Promise<EnqueueResult> {
  const lockKey = `lock:campaign-enqueue:${campaignId}`;
  const lockToken = (deps.generateToken ?? randomUUID)();
  const enqueueToken = (deps.generateToken ?? randomUUID)();

  // -------------------------------------------------------------------------
  // 1. Acquire Redis lock
  // -------------------------------------------------------------------------
  const acquired = await deps.redis.set(lockKey, lockToken, "PX", LOCK_TTL_MS, "NX");
  if (!acquired) {
    throw new ConflictError(
      "Another enqueue operation is already in progress for this campaign. Please try again shortly.",
    );
  }

  try {
    // -----------------------------------------------------------------------
    // 2. Load & validate sequence steps
    // -----------------------------------------------------------------------
    const steps = await deps.prisma.sequenceStep.findMany({
      where: { campaignId },
      orderBy: { stepIndex: "asc" },
      select: {
        stepIndex: true,
        channel: true,
        trigger: true,
        delayDays: true,
        messageTemplate: true,
        subjectTemplate: true,
      },
    });

    const stepsAsInput: SequenceStepInput[] = steps.map((s) => ({
      stepIndex: s.stepIndex,
      channel: s.channel,
      trigger: s.trigger ?? undefined,
      delayDays: s.delayDays,
      messageTemplate: s.messageTemplate ?? undefined,
      subjectTemplate: s.subjectTemplate ?? undefined,
    }));

    const validationError = deps.validateSequenceSteps(stepsAsInput);
    if (validationError) {
      throw new ValidationError(`Sequence validation failed: ${validationError}`);
    }

    // -----------------------------------------------------------------------
    // 3. Extend lock — we're past validation, about to touch the queue
    // -----------------------------------------------------------------------
    await deps.redis
      .eval(EXTEND_LUA, 1, lockKey, lockToken, LOCK_EXTEND_MS)
      .catch((err) =>
        deps.logger.warn({ err, lockKey }, "[enqueue] Lock extend failed"),
      );

    // -----------------------------------------------------------------------
    // 4. Inspect any existing job
    // -----------------------------------------------------------------------
    const jobId = `run-pipeline-${campaignId}`;
    const existingJob = await deps.queue.getJob(jobId);

    if (existingJob) {
      const state = await existingJob.getState();

      if (LIVE_STATES.has(state)) {
        throw new ConflictError(
          `A pipeline job is already ${state} for this campaign (jobId: ${jobId}). ` +
            "Cannot enqueue a duplicate.",
        );
      }

      if (TERMINAL_STATES.has(state)) {
        // Remove the terminal job before re-enqueueing.
        await existingJob.remove();

        // Verify it is actually gone before proceeding.
        const stillThere = await deps.queue.getJob(jobId);
        if (stillThere) {
          throw new ConflictError(
            `Could not remove terminal job ${jobId} (state: ${state}) before re-enqueueing. ` +
              "Please retry.",
          );
        }

        deps.logger.info(
          { campaignId, jobId, previousState: state },
          "[enqueue] Removed terminal job before re-enqueueing",
        );
      } else {
        // Unknown state — fail closed.
        throw new ConflictError(
          `BullMQ job ${jobId} is in an unexpected state "${state}". ` +
            "Cannot enqueue safely.",
        );
      }
    }

    // -----------------------------------------------------------------------
    // 5. Extend lock again before add
    // -----------------------------------------------------------------------
    await deps.redis
      .eval(EXTEND_LUA, 1, lockKey, lockToken, LOCK_EXTEND_MS)
      .catch((err) =>
        deps.logger.warn({ err, lockKey }, "[enqueue] Lock extend failed"),
      );

    // -----------------------------------------------------------------------
    // 6. Add the job with a unique enqueueToken in the payload
    // -----------------------------------------------------------------------
    const addedJob = await deps.queue.add(
      "run-pipeline",
      { campaignId, triggeredBy, enqueueToken, enqueuedAt: Date.now() },
      {
        jobId,
        removeOnComplete: { age: 300 },
        removeOnFail: { age: 3600 },
      },
    );

    // -----------------------------------------------------------------------
    // 7. Post-enqueue verification — confirm the job is ours
    // -----------------------------------------------------------------------
    const verifiedJob = await deps.queue.getJob(jobId);
    if (
      !verifiedJob ||
      verifiedJob.data.enqueueToken !== enqueueToken
    ) {
      throw new ConflictError(
        `Could not verify that a fresh campaign job was created (jobId: ${jobId}). ` +
          "The stored job does not match this enqueue request.",
      );
    }

    const finalState = await verifiedJob.getState();
    const finalId = addedJob.id ?? jobId;

    deps.logger.info(
      { campaignId, jobId: finalId, state: finalState, triggeredBy, enqueueToken },
      "[enqueue] Campaign run-pipeline job enqueued successfully",
    );

    return { jobId: finalId, state: finalState, enqueueToken };
  } finally {
    // -----------------------------------------------------------------------
    // 8. Release lock — only if we still own it (Lua CAS delete)
    // -----------------------------------------------------------------------
    await deps.redis
      .eval(RELEASE_LUA, 1, lockKey, lockToken)
      .catch((err) =>
        deps.logger.warn({ err, lockKey }, "[enqueue] Lock release script failed"),
      );
  }
}

// ---------------------------------------------------------------------------
// Production export — wires the core to real dependencies
// ---------------------------------------------------------------------------

/**
 * Safely enqueues a `run-pipeline-<campaignId>` BullMQ job.
 *
 * @param campaignId  - The campaign to run.
 * @param triggeredBy - User ID of the caller (for the job payload).
 * @returns           - The actual job ID, BullMQ state, and enqueueToken.
 *
 * @throws ConflictError   - 409 if a live job already exists, or unknown state.
 * @throws ValidationError - 422 if sequence validation fails.
 */
export async function enqueueCampaignRun(
  campaignId: string,
  triggeredBy: string,
): Promise<EnqueueResult> {
  return _enqueueCampaignRunCore(campaignId, triggeredBy, {
    redis: redis as unknown as EnqueueRedis,
    queue: campaignQueue as unknown as EnqueueQueue,
    prisma: prisma as unknown as EnqueuePrisma,
    logger,
    validateSequenceSteps,
  });
}
