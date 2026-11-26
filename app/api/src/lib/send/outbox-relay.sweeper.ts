/**
 * Outbox Relay Sweeper (Phase 3 Wired)
 *
 * Polls PENDING / retryable-FAILED / lease-expired PROCESSING OutboxEvents
 * and publishes them durably to BullMQ:
 *   SEND_INTENT_DISPATCH_REQUESTED -> sendQueue (`dispatch-send-intent`, honoring `scheduledFor` delay)
 *   SEND_INTENT_SENT / RECONCILED_SENT -> maintenanceQueue (`handle-send-intent-sent`)
 *   SEND_INTENT_FAILED / RECONCILED_FAILED -> maintenanceQueue (`handle-send-intent-failed`)
 *   SEND_INTENT_UNKNOWN -> maintenanceQueue (`sweep-unknown-intents`)
 *   SEND_INTENT_HUMAN_REVIEW_REQUIRED -> maintenanceQueue (`handle-send-intent-human-review`)
 *
 * Legacy isolation: `EMAIL_SEND_REQUESTED` is NEVER claimed, published, marked
 * SUCCEEDED/PUBLISHED, or routed into `dispatchSendIntent()` / `sendQueue`.
 */

import { createHash, randomUUID } from "node:crypto";
import { prisma } from "../prisma";
import { logger } from "../logger";
import { sendQueue, maintenanceQueue } from "../../modules/gemini/campaign.queue";

const RELAY_BATCH_SIZE = 100;
const MAX_RELAY_ATTEMPTS = 5;
const RELAY_LEASE_TTL_MS = 5 * 60 * 1000;
const RELAY_BASE_BACKOFF_MS = 5_000;
const RELAY_MAX_BACKOFF_MS = 10 * 60 * 1000;

export interface RelayQueueLike {
  add: (
    name: string,
    data: Record<string, unknown>,
    opts?: {
      jobId?: string;
      delay?: number;
      attempts?: number;
      backoff?: { type: "exponential" | "fixed"; delay: number };
      removeOnComplete?: boolean | { age: number };
      removeOnFail?: boolean | { age: number };
      priority?: number;
    },
  ) => Promise<unknown>;
}

export interface SweepOutboxOptions {
  sendQueue?: RelayQueueLike;
  maintenanceQueue?: RelayQueueLike;
  now?: Date;
}

export interface OutboxRelaySweepResult {
  scanned: number;
  published: number;
  failed: number;
  dead: number;
  skippedLegacy: number;
}

/**
 * Produces a BullMQ v5-safe deterministic jobId (no `:` characters, non-numeric,
 * zero collisions across event generations).
 */
export function buildOutboxBullMqJobId(
  eventType: string,
  idempotencyKey: string,
  payload?: unknown,
): string {
  const hash = createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 16);
  if (eventType === "SEND_INTENT_DISPATCH_REQUESTED" && payload && typeof payload === "object") {
    const rec = payload as Record<string, unknown>;
    const intentId =
      typeof rec.sendIntentId === "string"
        ? rec.sendIntentId.replace(/[^a-zA-Z0-9_-]/g, "")
        : "unknown";
    const gen =
      typeof rec.attemptGeneration === "number" && Number.isInteger(rec.attemptGeneration)
        ? rec.attemptGeneration
        : 1;
    return `dispatch-send-intent_${intentId}_g${gen}_${hash}`;
  }
  return `outbox_${hash}`;
}

export function calculateRelayBackoffMs(nextAttempt: number): number {
  const safeAttempt = Math.max(0, nextAttempt - 1);
  return Math.min(RELAY_BASE_BACKOFF_MS * Math.pow(2, safeAttempt), RELAY_MAX_BACKOFF_MS);
}

/**
 * Relay PENDING / due-retry / expired-lease OutboxEvents to BullMQ.
 * Strictly isolates legacy `EMAIL_SEND_REQUESTED` events without mutating or routing them.
 */
export async function sweepOutboxEvents(
  opts?: SweepOutboxOptions,
): Promise<OutboxRelaySweepResult> {
  const now = opts?.now ?? new Date();
  const targetSendQueue: RelayQueueLike = opts?.sendQueue ?? sendQueue;
  const targetMaintenanceQueue: RelayQueueLike = opts?.maintenanceQueue ?? maintenanceQueue;

  const events = await prisma.outboxEvent.findMany({
    where: {
      eventType: { not: "EMAIL_SEND_REQUESTED" },
      attempts: { lt: MAX_RELAY_ATTEMPTS },
      OR: [
        { status: "PENDING" },
        { status: "FAILED", OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }] },
        { status: "PROCESSING", leaseExpiresAt: { lte: now } },
      ],
    },
    select: {
      id: true,
      aggregateType: true,
      aggregateId: true,
      aggregateVersion: true,
      eventType: true,
      payload: true,
      idempotencyKey: true,
      operationId: true,
      attempts: true,
    },
    orderBy: { createdAt: "asc" },
    take: RELAY_BATCH_SIZE,
  });

  const result: OutboxRelaySweepResult = {
    scanned: events.length,
    published: 0,
    failed: 0,
    dead: 0,
    skippedLegacy: 0,
  };

  if (events.length === 0) {
    const deadOnly = await markDeadLetterRelayEvents();
    result.dead += deadOnly;
    return result;
  }

  logger.info(
    { count: events.length },
    "[outbox-relay] Starting relay batch",
  );

  for (const event of events) {
    await relayEvent(event, now, targetSendQueue, targetMaintenanceQueue, result);
  }

  result.dead += await markDeadLetterRelayEvents();

  logger.info(result, "[outbox-relay] Relay batch complete");
  return result;
}

async function markDeadLetterRelayEvents(): Promise<number> {
  const deadCount = await prisma.outboxEvent.updateMany({
    where: {
      eventType: { not: "EMAIL_SEND_REQUESTED" },
      status: "FAILED",
      attempts: { gte: MAX_RELAY_ATTEMPTS },
    },
    data: {
      status: "DEAD_LETTER",
      nextRetryAt: null,
      leaseToken: null,
      leaseExpiresAt: null,
    },
  });

  if (deadCount.count > 0) {
    logger.error(
      { dead: deadCount.count },
      "[outbox-relay] OutboxEvents exceeded max relay attempts — marked DEAD_LETTER",
    );
  }

  return deadCount.count;
}

type OutboxEventRow = {
  id: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  eventType: string;
  payload: unknown;
  idempotencyKey: string;
  operationId: string | null;
  attempts: number;
};

interface RouteSpec {
  queue: "send" | "maintenance";
  jobName: string;
  delayMs: number;
  attempts: number;
  backoffDelayMs: number;
}

function resolveRouteSpec(event: OutboxEventRow, now: Date): RouteSpec {
  if (event.eventType === "SEND_INTENT_DISPATCH_REQUESTED") {
    let delayMs = 0;
    if (event.payload && typeof event.payload === "object") {
      const scheduledFor = (event.payload as Record<string, unknown>).scheduledFor;
      if (typeof scheduledFor === "string") {
        const scheduledMs = new Date(scheduledFor).getTime();
        if (Number.isFinite(scheduledMs) && scheduledMs > now.getTime()) {
          delayMs = scheduledMs - now.getTime();
        }
      }
    }
    return {
      queue: "send",
      jobName: "dispatch-send-intent",
      delayMs,
      attempts: 3,
      backoffDelayMs: 5_000,
    };
  }

  return {
    queue: "maintenance",
    jobName: mapMaintenanceJobName(event.eventType),
    delayMs: 0,
    attempts: 3,
    backoffDelayMs: 30_000,
  };
}

async function relayEvent(
  event: OutboxEventRow,
  now: Date,
  targetSendQueue: RelayQueueLike,
  targetMaintenanceQueue: RelayQueueLike,
  result: OutboxRelaySweepResult,
): Promise<void> {
  // Defense-in-depth isolation for legacy EMAIL_SEND_REQUESTED
  if (event.eventType === "EMAIL_SEND_REQUESTED") {
    result.skippedLegacy++;
    return;
  }

  const leaseToken = randomUUID();
  const leaseExpiresAt = new Date(now.getTime() + RELAY_LEASE_TTL_MS);

  const claimed = await prisma.outboxEvent.updateMany({
    where: {
      id: event.id,
      attempts: { lt: MAX_RELAY_ATTEMPTS },
      OR: [
        { status: "PENDING" },
        { status: "FAILED", OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }] },
        { status: "PROCESSING", leaseExpiresAt: { lte: now } },
      ],
    },
    data: {
      status: "PROCESSING",
      leaseToken,
      leaseExpiresAt,
    },
  });

  if (claimed.count === 0) return;

  const route = resolveRouteSpec(event, now);
  const jobId = buildOutboxBullMqJobId(event.eventType, event.idempotencyKey, event.payload);
  const jobData: Record<string, unknown> = {
    outboxEventId: event.id,
    eventType: event.eventType,
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    aggregateVersion: event.aggregateVersion,
    operationId: event.operationId,
    payload: event.payload,
  };

  const targetQueue = route.queue === "send" ? targetSendQueue : targetMaintenanceQueue;

  try {
    await targetQueue.add(route.jobName, jobData, {
      jobId,
      ...(route.delayMs > 0 ? { delay: route.delayMs } : {}),
      attempts: route.attempts,
      backoff: { type: "exponential", delay: route.backoffDelayMs },
      removeOnComplete: { age: 300 },
      removeOnFail: { age: route.queue === "send" ? 7 * 86_400 : 86_400 },
    });

    const fencedResult = await prisma.outboxEvent.updateMany({
      where: { id: event.id, status: "PROCESSING", leaseToken },
      data: {
        status: "PUBLISHED",
        publishedAt: new Date(),
        nextRetryAt: null,
        leaseToken: null,
        leaseExpiresAt: null,
        lastError: null,
        attempts: { increment: 1 },
      },
    });

    if (fencedResult.count === 0) {
      logger.warn(
        { outboxEventId: event.id, leaseToken },
        "[outbox-relay] Fencing breach — relay lost lease before PUBLISHED update",
      );
      return;
    }

    result.published++;

    logger.debug(
      { outboxEventId: event.id, eventType: event.eventType, queue: route.queue, jobName: route.jobName, jobId },
      "[outbox-relay] Event published to BullMQ",
    );
  } catch (err) {
    const errorMsg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    const nextAttempt = event.attempts + 1;
    const nextRetryAt = new Date(now.getTime() + calculateRelayBackoffMs(nextAttempt));

    await prisma.outboxEvent.updateMany({
      where: { id: event.id, status: "PROCESSING", leaseToken },
      data: {
        status: "FAILED",
        lastError: errorMsg,
        nextRetryAt,
        leaseToken: null,
        leaseExpiresAt: null,
        attempts: { increment: 1 },
      },
    }).catch((dbErr) => {
      logger.error(
        { outboxEventId: event.id, dbErr },
        "[outbox-relay] Failed to update event status to FAILED — DB error",
      );
    });

    logger.warn(
      { outboxEventId: event.id, eventType: event.eventType, attempt: nextAttempt, nextRetryAt, error: errorMsg },
      "[outbox-relay] Failed to relay event — scheduled backoff retry",
    );

    result.failed++;
  }
}

function mapMaintenanceJobName(eventType: string): string {
  switch (eventType) {
    case "SEND_INTENT_SENT":
    case "SEND_INTENT_RECONCILED_SENT":
      return "handle-send-intent-sent";

    case "SEND_INTENT_FAILED":
    case "SEND_INTENT_RECONCILED_FAILED":
      return "handle-send-intent-failed";

    case "SEND_INTENT_UNKNOWN":
      return "sweep-unknown-intents";

    case "SEND_INTENT_HUMAN_REVIEW_REQUIRED":
      return "handle-send-intent-human-review";

    case "REPLY_INTENT_CLASSIFIED":
      return "handle-reply-classified";

    case "CRM_SYNC_REQUESTED":
      return "handle-crm-sync-requested";

    default:
      return "handle-outbox-event";
  }
}
