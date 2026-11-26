/**
 * Stale-Lease Recovery Sweeper  (Sprint 4 — Phase 3 Polymorphic Update)
 *
 * Scans SendIntents that are stuck in DISPATCHING with an expired lease.
 * Safely re-claims pre-wire stalls, and routes ambiguous mid-flight stalls
 * to UNKNOWN while preserving QuotaReservations in RESERVED state.
 */

import { prisma } from "../prisma";
import { logger } from "../logger";
import { transitionState } from "../state/transition-state";
import { isExpiredLeaseSafelyRetryable } from "./send-intent.service";
import { createOutboxEvent } from "../../modules/outbox/outbox.service";
import type { SendTargetType } from "../../modules/outbox/outbox.types";

const SWEEP_BATCH_SIZE = 50;
const SWEEPER_WORKER_ID = "stale-lease-sweeper";

export interface StaleLeaseSweepResult {
  scanned: number;
  reclaimed: number;
  routedToUnknown: number;
  skipped: number;
}

export async function sweepStaleLeases(): Promise<StaleLeaseSweepResult> {
  const now = new Date();

  const stale = await prisma.sendIntent.findMany({
    where: {
      status: "DISPATCHING",
      leaseExpiresAt: { lt: now },
    },
    select: {
      id: true,
      organizationId: true,
      operationId: true,
      leadId: true,
      campaignId: true,
      mailboxId: true,
      targetType: true,
      outreachMessageId: true,
      replyId: true,
      idempotencyKey: true,
      attemptGeneration: true,
      scheduledFor: true,
      traceId: true,
      version: true,
      fencingEpoch: true,
      leaseVersion: true,
      leaseExpiresAt: true,
      lastAttemptAt: true,
      attemptCount: true,
    },
    orderBy: { leaseExpiresAt: "asc" },
    take: SWEEP_BATCH_SIZE,
  });

  const result: StaleLeaseSweepResult = {
    scanned: stale.length,
    reclaimed: 0,
    routedToUnknown: 0,
    skipped: 0,
  };

  if (stale.length === 0) return result;

  logger.info(
    { count: stale.length },
    "[stale-lease-sweeper] Starting sweep batch",
  );

  for (const intent of stale) {
    try {
      await processStaleLease(intent, result);
    } catch (err) {
      logger.error(
        { sendIntentId: intent.id, err },
        "[stale-lease-sweeper] Unexpected error processing intent — skipping",
      );
      result.skipped++;
    }
  }

  logger.info(result, "[stale-lease-sweeper] Sweep batch complete");
  return result;
}

type StaleIntent = {
  id: string;
  organizationId: string | null;
  operationId: string;
  leadId: string;
  campaignId: string | null;
  mailboxId: string | null;
  targetType: SendTargetType;
  outreachMessageId: string | null;
  replyId: string | null;
  idempotencyKey: string;
  attemptGeneration: number;
  scheduledFor: Date | null;
  traceId: string | null;
  version: number;
  fencingEpoch: number;
  leaseVersion: number;
  leaseExpiresAt: Date | null;
  lastAttemptAt: Date | null;
  attemptCount: number;
};

async function resolveEffectiveOrgId(
  intent: Pick<StaleIntent, "organizationId" | "campaignId" | "leadId" | "mailboxId">,
): Promise<string> {
  if (intent.organizationId) return intent.organizationId;
  if (intent.campaignId) {
    const camp = await prisma.campaign.findUnique({
      where: { id: intent.campaignId },
      select: { orgId: true },
    });
    if (camp?.orgId) return camp.orgId;
  }
  if (intent.leadId) {
    const lead = await prisma.lead.findUnique({
      where: { id: intent.leadId },
      select: { campaign: { select: { orgId: true } } },
    });
    if (lead?.campaign?.orgId) return lead.campaign.orgId;
  }
  if (intent.mailboxId) {
    const mailbox = await prisma.senderMailbox.findUnique({
      where: { id: intent.mailboxId },
      select: { orgId: true },
    });
    if (mailbox?.orgId) return mailbox.orgId;
  }
  return "org_default";
}

async function processStaleLease(
  intent: StaleIntent,
  result: StaleLeaseSweepResult,
): Promise<void> {
  const safelyRetryable = isExpiredLeaseSafelyRetryable(
    intent.lastAttemptAt,
    intent.leaseExpiresAt,
  );
  const effectiveOrgId = await resolveEffectiveOrgId(intent);

  if (safelyRetryable) {
    // Pre-wire stall: worker crashed before reaching provider.
    // Reset SendIntent back to PENDING, bump fencingEpoch + attemptGeneration,
    // clear stale lease fields, and re-emit SEND_INTENT_DISPATCH_REQUESTED cleanly.
    const nextFencingEpoch = intent.fencingEpoch + 1;
    const nextAttemptGeneration = intent.attemptGeneration + 1;

    const outcome = await prisma.$transaction(async (tx) => {
      const resetTransition = await transitionState(tx, {
        model: "SendIntent",
        entityId: intent.id,
        expectedState: "DISPATCHING",
        expectedVersion: intent.version,
        nextState: "PENDING",
        authority: {
          actorType: "SYSTEM",
          actorId: SWEEPER_WORKER_ID,
          operationId: intent.operationId,
        },
        fencing: {
          fencingEpoch: intent.fencingEpoch,
          leaseVersion: intent.leaseVersion,
        },
      });

      if (!resetTransition.success) {
        return { kind: "skipped" as const, reason: resetTransition.reason };
      }

      const nextVersion = resetTransition.newVersion + 1;
      const updatedCount = await tx.$executeRaw`
        UPDATE "SendIntent"
        SET    "claimedBy"         = NULL,
               "fencingEpoch"      = ${nextFencingEpoch},
               "leaseVersion"      = 1,
               "leaseExpiresAt"    = NULL,
               "lastAttemptAt"     = NULL,
               "attemptGeneration" = ${nextAttemptGeneration},
               "version"           = ${nextVersion},
               "updatedAt"         = NOW() AT TIME ZONE 'utc'
        WHERE  "id"                = ${intent.id}
          AND  "version"           = ${resetTransition.newVersion}
      `;

      if (Number(updatedCount) !== 1) {
        throw new Error("STALE_LEASE_CAS_CONFLICT");
      }

      const outboxKey = `${intent.operationId}:RECLAIM_DISPATCH:g${nextAttemptGeneration}`;
      const existing = await tx.outboxEvent.findUnique({
        where: { idempotencyKey: outboxKey },
        select: { id: true },
      });

      if (!existing) {
        await createOutboxEvent(tx, {
          organizationId: effectiveOrgId,
          aggregateType: "SendIntent",
          aggregateId: intent.id,
          aggregateVersion: nextVersion,
          eventType: "SEND_INTENT_DISPATCH_REQUESTED",
          idempotencyKey: outboxKey,
          operationId: intent.operationId,
          payload: {
            sendIntentId: intent.id,
            operationId: intent.operationId,
            organizationId: effectiveOrgId,
            targetType: intent.targetType,
            ...(intent.outreachMessageId ? { outreachMessageId: intent.outreachMessageId } : {}),
            ...(intent.replyId ? { replyId: intent.replyId } : {}),
            leadId: intent.leadId,
            ...(intent.campaignId ? { campaignId: intent.campaignId } : {}),
            mailboxId: intent.mailboxId ?? "",
            idempotencyKey: intent.idempotencyKey,
            attemptGeneration: nextAttemptGeneration,
            ...(intent.scheduledFor ? { scheduledFor: intent.scheduledFor.toISOString() } : {}),
            ...(intent.traceId ? { traceId: intent.traceId } : {}),
          },
        });
      }

      return { kind: "reclaimed" as const };
    });

    if (outcome.kind === "reclaimed") {
      logger.info(
        {
          sendIntentId: intent.id,
          newFencingEpoch: nextFencingEpoch,
          attemptGeneration: nextAttemptGeneration,
        },
        "[stale-lease-sweeper] Pre-wire stale lease reset to PENDING and re-queued for dispatch",
      );
      result.reclaimed++;
    } else {
      logger.info(
        { sendIntentId: intent.id, reason: outcome.reason },
        "[stale-lease-sweeper] Re-claim lost race — intent already handled",
      );
      result.skipped++;
    }
    return;
  }

  // Ambiguous: worker held active lease long enough to potentially transmit to provider.
  // Transition DISPATCHING -> UNKNOWN, preserve RESERVED quota, emit UNKNOWN outbox event atomically.
  const unknownOutcome = await prisma.$transaction(async (tx) => {
    const unknownTransition = await transitionState(tx, {
      model: "SendIntent",
      entityId: intent.id,
      expectedState: "DISPATCHING",
      expectedVersion: intent.version,
      nextState: "UNKNOWN",
      authority: {
        actorType: "SYSTEM",
        actorId: SWEEPER_WORKER_ID,
        operationId: intent.operationId,
      },
      fencing: {
        fencingEpoch: intent.fencingEpoch,
        leaseVersion: intent.leaseVersion,
      },
    });

    if (!unknownTransition.success) {
      return { kind: "skipped" as const, reason: unknownTransition.reason };
    }

    await tx.sendIntent.update({
      where: { id: intent.id },
      data: {
        errorMessage: "Stale lease: provider contact ambiguous — routed to reconciliation",
      },
      select: { id: true },
    });

    const idempotencyKey = `${intent.operationId}:STALE_LEASE_UNKNOWN`;
    const existing = await tx.outboxEvent.findUnique({
      where: { idempotencyKey },
      select: { id: true },
    });

    if (!existing) {
      await createOutboxEvent(tx, {
        organizationId: effectiveOrgId,
        aggregateType: "SendIntent",
        aggregateId: intent.id,
        aggregateVersion: unknownTransition.newVersion,
        eventType: "SEND_INTENT_UNKNOWN",
        idempotencyKey,
        operationId: intent.operationId,
        payload: {
          sendIntentId: intent.id,
          operationId: intent.operationId,
          organizationId: effectiveOrgId,
          targetType: intent.targetType,
          ...(intent.outreachMessageId ? { outreachMessageId: intent.outreachMessageId } : {}),
          ...(intent.replyId ? { replyId: intent.replyId } : {}),
          error: "Stale worker lease expired after possible provider transmission",
          reason: "STALE_LEASE",
        },
      });
    }

    return { kind: "routedToUnknown" as const };
  });

  if (unknownOutcome.kind === "skipped") {
    logger.info(
      { sendIntentId: intent.id, reason: unknownOutcome.reason },
      "[stale-lease-sweeper] UNKNOWN transition lost race — intent already settled",
    );
    result.skipped++;
    return;
  }

  logger.warn(
    { sendIntentId: intent.id, fencingEpoch: intent.fencingEpoch, targetType: intent.targetType },
    "[stale-lease-sweeper] Intent routed to UNKNOWN — quota RESERVED, awaiting reconciliation",
  );
  result.routedToUnknown++;
}
