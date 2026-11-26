/**
 * UNKNOWN Reconciliation Sweeper (Phase 3 Polymorphic Update)
 *
 * Resolves SendIntents in UNKNOWN state for both OUTREACH_MESSAGE and REPLY targets:
 *
 *   UNKNOWN -> RECONCILING (CAS lock)
 *     ├── supportsLookup && FOUND            -> finalizeReconciledIntent(SENT + CONSUMED)
 *     ├── supportsLookup && NOT_FOUND:
 *     │     ├── STRONG consistency           -> finalizeReconciledIntent(FAILED + RELEASED)
 *     │     └── EVENTUAL consistency         -> retryUnknown / escalate HUMAN_REVIEW
 *     ├── supportsLookup && UNKNOWN / threw  -> retryUnknown / escalate HUMAN_REVIEW
 *     └── !supportsLookup (SMTP MANUAL_ONLY) -> retryUnknown until maxAttempts, then HUMAN_REVIEW
 */

import { prisma } from "../prisma";
import { logger } from "../logger";
import { transitionState } from "../state/transition-state";
import {
  createMailProvider,
  type CreateMailProviderOptions,
  type MailboxCredentials,
  type MailProvider,
} from "../mail";
import { decryptMailboxCredentials } from "../mail/crypto";
import { finalizeReconciledIntent } from "./send-finalize.service";
import { buildDeterministicMessageId } from "./send-dispatch.worker";
import { evaluateProviderEvidence } from "./provider-outcome-convergence.engine";
import { createOutboxEvent } from "../../modules/outbox/outbox.service";
import type { SendTargetType } from "../../modules/outbox/outbox.types";

const SWEEP_BATCH_SIZE = 50;
const DEFAULT_MAX_RECONCILIATION_ATTEMPTS = 5;

export interface ReconciliationSweepResult {
  scanned: number;
  resolvedSent: number;
  resolvedFailed: number;
  retried: number;
  escalatedToHumanReview: number;
  skipped: number;
}

export interface SweepUnknownOptions {
  maxAttempts?: number;
  createProvider?: (creds: MailboxCredentials, opts?: CreateMailProviderOptions) => MailProvider;
}

export async function sweepUnknownIntents(
  opts?: SweepUnknownOptions,
): Promise<ReconciliationSweepResult> {
  const maxAttempts = opts?.maxAttempts ?? DEFAULT_MAX_RECONCILIATION_ATTEMPTS;
  const providerFactory = opts?.createProvider ?? createMailProvider;

  const unknowns = await prisma.sendIntent.findMany({
    where: { status: "UNKNOWN" },
    select: {
      id: true,
      organizationId: true,
      operationId: true,
      campaignId: true,
      targetType: true,
      outreachMessageId: true,
      replyId: true,
      idempotencyKey: true,
      providerMessageId: true,
      mailboxId: true,
      provider: true,
      version: true,
      reconciliationAttempts: true,
    },
    orderBy: [
      { reconciliationAttempts: "asc" },
      { updatedAt: "asc" },
    ],
    take: SWEEP_BATCH_SIZE,
  });

  const result: ReconciliationSweepResult = {
    scanned: unknowns.length,
    resolvedSent: 0,
    resolvedFailed: 0,
    retried: 0,
    escalatedToHumanReview: 0,
    skipped: 0,
  };

  if (unknowns.length === 0) return result;

  logger.info(
    { count: unknowns.length },
    "[reconciliation-sweeper] Starting UNKNOWN sweep batch",
  );

  for (const intent of unknowns) {
    try {
      await processUnknownIntent(intent, maxAttempts, providerFactory, result);
    } catch (err) {
      logger.error(
        { sendIntentId: intent.id, err },
        "[reconciliation-sweeper] Unexpected error — skipping intent",
      );
      result.skipped++;
    }
  }

  logger.info(result, "[reconciliation-sweeper] UNKNOWN sweep batch complete");
  return result;
}

type UnknownIntent = {
  id: string;
  organizationId: string | null;
  operationId: string;
  campaignId: string | null;
  targetType: SendTargetType;
  outreachMessageId: string | null;
  replyId: string | null;
  idempotencyKey: string;
  providerMessageId: string | null;
  mailboxId: string | null;
  provider: string | null;
  version: number;
  reconciliationAttempts: number;
};

async function processUnknownIntent(
  intent: UnknownIntent,
  maxAttempts: number,
  providerFactory: (creds: MailboxCredentials, opts?: CreateMailProviderOptions) => MailProvider,
  result: ReconciliationSweepResult,
): Promise<void> {
  const lockResult = await transitionState(prisma, {
    model: "SendIntent",
    entityId: intent.id,
    expectedState: "UNKNOWN",
    expectedVersion: intent.version,
    nextState: "RECONCILING",
    authority: {
      actorType: "SYSTEM",
      actorId: "unknown-reconciliation-sweeper",
      operationId: intent.operationId,
    },
  });

  if (!lockResult.success) {
    logger.info(
      { sendIntentId: intent.id, reason: lockResult.reason },
      "[reconciliation-sweeper] Lock failed — intent already being processed",
    );
    result.skipped++;
    return;
  }

  const reconciledVersion = lockResult.newVersion;
  const newAttemptCount = intent.reconciliationAttempts + 1;

  await prisma.sendIntent.update({
    where: { id: intent.id },
    data: { reconciliationAttempts: newAttemptCount },
    select: { id: true },
  }).catch((err: Error) => {
    logger.warn(
      { sendIntentId: intent.id, err },
      "[reconciliation-sweeper] Failed to increment reconciliationAttempts — non-fatal",
    );
  });

  const hasValidTarget =
    (intent.targetType === "OUTREACH_MESSAGE" && Boolean(intent.outreachMessageId)) ||
    (intent.targetType === "REPLY" && Boolean(intent.replyId));

  if (!hasValidTarget) {
    await escalateToHumanReview(
      intent,
      reconciledVersion,
      newAttemptCount,
      "MISSING_TARGET_REFERENCE",
      result,
    );
    return;
  }

  if (!intent.mailboxId) {
    await handleNoLookup(intent, reconciledVersion, newAttemptCount, maxAttempts, result, "NO_MAILBOX");
    return;
  }

  const mailbox = await prisma.senderMailbox.findUnique({
    where: { id: intent.mailboxId },
    select: { id: true, emailAddress: true, credentials: true },
  });

  if (!mailbox) {
    await handleNoLookup(intent, reconciledVersion, newAttemptCount, maxAttempts, result, "MAILBOX_NOT_FOUND");
    return;
  }

  let rawCreds: MailboxCredentials;
  try {
    rawCreds = decryptMailboxCredentials<MailboxCredentials>(
      mailbox.credentials,
      `mailbox:${mailbox.id}`,
    );
  } catch {
    await handleNoLookup(intent, reconciledVersion, newAttemptCount, maxAttempts, result, "CRED_DECRYPT_FAILED");
    return;
  }

  const provider = providerFactory(rawCreds);
  try {
    const caps = provider.getCapabilities();

    if (!caps.supportsLookup || !provider.lookupMessage) {
      // Providers without a delivery lookup API (e.g. SMTP) cannot resolve via retries;
      // escalate immediately so operators can review without waiting on retry sweeps.
      await escalateToHumanReview(
        intent,
        reconciledVersion,
        newAttemptCount,
        `PROVIDER_NO_LOOKUP(${provider.type})`,
        result,
      );
      return;
    }

    const deterministicMessageId = buildDeterministicMessageId({
      idempotencyKey: intent.idempotencyKey,
      fromEmail: mailbox.emailAddress,
    });

    let lookupResult: Awaited<ReturnType<NonNullable<typeof provider.lookupMessage>>>;
    try {
      lookupResult = await provider.lookupMessage({
        externalId: intent.providerMessageId ?? undefined,
        idempotencyKey: intent.idempotencyKey,
        messageId: deterministicMessageId,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      logger.warn(
        { sendIntentId: intent.id, provider: provider.type, error },
        "[reconciliation-sweeper] Provider lookup threw — evaluating retry/escalation",
      );
      await handleNoLookup(
        intent,
        reconciledVersion,
        newAttemptCount,
        maxAttempts,
        result,
        `LOOKUP_ERROR:${error.slice(0, 100)}`,
      );
      return;
    }

    const mappedEvidence =
      lookupResult.status === "FOUND"
        ? "SENT"
        : lookupResult.status === "NOT_FOUND"
          ? "NOT_FOUND"
          : "UNAVAILABLE";

    const providerKey = (intent.provider ?? provider.type).toUpperCase();
    const decision = evaluateProviderEvidence({
      providerName: providerKey,
      lookupResult: mappedEvidence,
      attemptsCount: newAttemptCount,
      maxAttempts,
    });

    if (decision === "ACCEPTED") {
      const finalizeResult = await finalizeReconciledIntent({
        sendIntentId: intent.id,
        operationId: intent.operationId,
        targetType: intent.targetType,
        outreachMessageId: intent.outreachMessageId,
        replyId: intent.replyId,
        organizationId: intent.organizationId,
        expectedVersion: reconciledVersion,
        nextState: "SENT",
        quotaSettlement: "CONSUMED",
        providerMessageId: lookupResult.externalId ?? intent.providerMessageId ?? deterministicMessageId,
      });

      if (finalizeResult.success) {
        logger.info(
          { sendIntentId: intent.id, targetType: intent.targetType, providerMessageId: lookupResult.externalId },
          "[reconciliation-sweeper] FOUND -> SENT — quota CONSUMED",
        );
        result.resolvedSent++;
      } else {
        logger.warn(
          { sendIntentId: intent.id, reason: finalizeResult.reason },
          "[reconciliation-sweeper] finalizeReconciledIntent CAS conflict on FOUND — skipping",
        );
        result.skipped++;
      }
      return;
    }

    if (decision === "FAILED") {
      const finalizeResult = await finalizeReconciledIntent({
        sendIntentId: intent.id,
        operationId: intent.operationId,
        targetType: intent.targetType,
        outreachMessageId: intent.outreachMessageId,
        replyId: intent.replyId,
        organizationId: intent.organizationId,
        expectedVersion: reconciledVersion,
        nextState: "FAILED",
        quotaSettlement: "RELEASED",
        errorMessage: "Provider lookup confirmed message was never accepted",
      });

      if (finalizeResult.success) {
        logger.info(
          { sendIntentId: intent.id, targetType: intent.targetType },
          "[reconciliation-sweeper] NOT_FOUND (strong consistency) -> FAILED — quota RELEASED",
        );
        result.resolvedFailed++;
      } else {
        logger.warn(
          { sendIntentId: intent.id, reason: finalizeResult.reason },
          "[reconciliation-sweeper] finalizeReconciledIntent CAS conflict on NOT_FOUND — skipping",
        );
        result.skipped++;
      }
      return;
    }

    if (decision === "MANUAL_REVIEW" || newAttemptCount >= maxAttempts) {
      await escalateToHumanReview(
        intent,
        reconciledVersion,
        newAttemptCount,
        `Unresolvable lookup outcome (${lookupResult.status}, attempts=${newAttemptCount})`,
        result,
      );
      return;
    }

    await retryUnknown(intent.id, intent.operationId, reconciledVersion, result);
  } finally {
    try {
      provider.close?.();
    } catch {
      // Non-fatal transport cleanup
    }
  }
}

async function handleNoLookup(
  intent: UnknownIntent,
  reconciledVersion: number,
  attemptCount: number,
  maxAttempts: number,
  result: ReconciliationSweepResult,
  reason: string,
): Promise<void> {
  if (attemptCount >= maxAttempts) {
    await escalateToHumanReview(
      intent,
      reconciledVersion,
      attemptCount,
      `Exhausted after ${attemptCount} attempts (${reason})`,
      result,
    );
  } else {
    logger.info(
      { sendIntentId: intent.id, reason, attemptCount, maxAttempts },
      "[reconciliation-sweeper] No lookup available — returning to UNKNOWN for retry",
    );
    await retryUnknown(intent.id, intent.operationId, reconciledVersion, result);
  }
}

async function retryUnknown(
  sendIntentId: string,
  operationId: string,
  reconciledVersion: number,
  result: ReconciliationSweepResult,
): Promise<void> {
  const revertResult = await transitionState(prisma, {
    model: "SendIntent",
    entityId: sendIntentId,
    expectedState: "RECONCILING",
    expectedVersion: reconciledVersion,
    nextState: "UNKNOWN",
    authority: {
      actorType: "SYSTEM",
      actorId: "unknown-reconciliation-sweeper",
      operationId,
    },
  });

  if (revertResult.success) {
    result.retried++;
  } else {
    logger.warn(
      { sendIntentId, reason: revertResult.reason },
      "[reconciliation-sweeper] CAS conflict reverting RECONCILING -> UNKNOWN — skipping",
    );
    result.skipped++;
  }
}

async function escalateToHumanReview(
  intent: UnknownIntent,
  reconciledVersion: number,
  attemptCount: number,
  reason: string,
  result: ReconciliationSweepResult,
): Promise<void> {
  const escalateResult = await transitionState(prisma, {
    model: "SendIntent",
    entityId: intent.id,
    expectedState: "RECONCILING",
    expectedVersion: reconciledVersion,
    nextState: "HUMAN_REVIEW",
    authority: {
      actorType: "SYSTEM",
      actorId: "unknown-reconciliation-sweeper",
      operationId: intent.operationId,
    },
  });

  if (!escalateResult.success) {
    logger.warn(
      { sendIntentId: intent.id },
      "[reconciliation-sweeper] CAS conflict on HUMAN_REVIEW escalation — skipping",
    );
    result.skipped++;
    return;
  }

  let orgId = intent.organizationId;
  if (!orgId && intent.campaignId) {
    const camp = await prisma.campaign.findUnique({
      where: { id: intent.campaignId },
      select: { orgId: true },
    });
    orgId = camp?.orgId ?? null;
  }
  const effectiveOrgId = orgId ?? "org_default";

  const idempotencyKey = `${intent.operationId}:SEND_INTENT_HUMAN_REVIEW`;
  const existing = await prisma.outboxEvent.findUnique({
    where: { idempotencyKey },
    select: { id: true },
  });

  if (!existing) {
    await createOutboxEvent(prisma, {
      organizationId: effectiveOrgId,
      aggregateType: "SendIntent",
      aggregateId: intent.id,
      aggregateVersion: escalateResult.newVersion,
      eventType: "SEND_INTENT_HUMAN_REVIEW_REQUIRED",
      idempotencyKey,
      operationId: intent.operationId,
      payload: {
        sendIntentId: intent.id,
        operationId: intent.operationId,
        organizationId: effectiveOrgId,
        targetType: intent.targetType,
        ...(intent.outreachMessageId ? { outreachMessageId: intent.outreachMessageId } : {}),
        ...(intent.replyId ? { replyId: intent.replyId } : {}),
        reconciliationAttempts: attemptCount,
        reason,
      },
    });
  }

  logger.error(
    {
      sendIntentId: intent.id,
      operationId: intent.operationId,
      targetType: intent.targetType,
      attempts: attemptCount,
      reason,
    },
    "[reconciliation-sweeper] HUMAN_REVIEW required — quota remains RESERVED until operator resolution",
  );

  result.escalatedToHumanReview++;
}
