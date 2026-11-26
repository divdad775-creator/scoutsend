/**
 * Send Finalize Service (Phase 3 Generalized)
 *
 * `finalizeSendIntent()` and `finalizeReconciledIntent()` are the ONLY legal
 * paths to commit a terminal outcome (`SENT` | `FAILED`) to a `SendIntent`.
 *
 * Commits ALL of the following atomically inside ONE DB transaction:
 *   1. SendIntent CAS (`DISPATCHING` with fencing OR `RECONCILING` with version CAS)
 *   2. QuotaReservation settlement ONCE per `operationId` (`RESERVED -> CONSUMED | RELEASED`,
 *      updating both `SenderMailbox` and `SenderDomain` counters via `settleQuotaReservation`)
 *   3. Polymorphic target CAS (`OutreachMessage` or `Reply`) through `transitionState()`
 *      and target delivery metadata (`Reply.draftSentAt`/`draftExternalId` strictly on `SENT`)
 *   4. Idempotent PII-minimal `OutboxEvent` creation with real tenant `organizationId`
 *
 * Post-commit (for `OUTREACH_MESSAGE` only): triggers idempotent campaign convergence.
 * `REPLY` deliveries never mutate outreach campaign completion metrics.
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { logger } from "../logger";
import { transitionState, type FencingProof, type TransitionAuthority } from "../state/transition-state";
import { settleQuotaReservation } from "./send-quota.service";
import { evaluateCampaignConvergence } from "./campaign-convergence.engine";
import { createOutboxEvent } from "../../modules/outbox/outbox.service";
import type { SendTargetType } from "../../modules/outbox/outbox.types";

export type TerminalSendState = "SENT" | "FAILED";
export type TerminalQuotaState = "CONSUMED" | "RELEASED";

export interface FinalizeSendIntentParams {
  sendIntentId: string;
  operationId: string;
  targetType?: SendTargetType;
  outreachMessageId?: string | null;
  replyId?: string | null;
  organizationId?: string | null;
  workerId: string;

  /** CAS proof from the active SendIntentLease */
  expectedVersion: number;
  fencingEpoch: number;
  leaseVersion: number;

  nextState: TerminalSendState;
  quotaSettlement: TerminalQuotaState;

  providerMessageId?: string;
  errorMessage?: string;
}

export interface FinalizeReconciledParams {
  sendIntentId: string;
  operationId: string;
  targetType?: SendTargetType;
  outreachMessageId?: string | null;
  replyId?: string | null;
  organizationId?: string | null;
  expectedVersion: number;
  nextState: TerminalSendState;
  quotaSettlement: TerminalQuotaState;
  providerMessageId?: string;
  errorMessage?: string;
}

export type FinalizeResult =
  | {
    success: true;
    sendIntentNewVersion: number;
    settledReservations: number;
  }
  | {
    success: false;
    reason:
    | "SEND_INTENT_CAS_CONFLICT"
    | "QUOTA_SETTLEMENT_PARTIAL"
    | "ALREADY_FINALIZED";
  };

function sanitizeTerminalError(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  return raw
    .replace(/(bearer|token|apikey|key|password|auth)=?[^\s&"']+/gi, "$1=[REDACTED]")
    .slice(0, 500);
}

/**
 * Transitions an OutreachMessage along legal `OUTREACH_MESSAGE_TRANSITIONS` paths
 * to `SENT` or `FAILED` inside `tx`, then updates its non-state delivery columns.
 */
export async function syncOutreachMessageOutcome(
  tx: Prisma.TransactionClient,
  params: {
    outreachMessageId: string;
    nextState: TerminalSendState;
    mailboxId?: string | null;
    providerMessageId?: string;
    errorMessage?: string;
    authority: TransitionAuthority;
  },
): Promise<void> {
  const { outreachMessageId, nextState, mailboxId, providerMessageId, errorMessage, authority } = params;

  const rows = await tx.$queryRaw<Array<{
    id: string;
    deliveryState: string;
    version: number;
    senderMailboxId: string | null;
    externalMessageId: string | null;
    sentAt: Date | null;
  }>>`
    SELECT "id", "deliveryState"::text AS "deliveryState", "version", "senderMailboxId", "externalMessageId", "sentAt"
    FROM   "OutreachMessage"
    WHERE  "id" = ${outreachMessageId}
    FOR UPDATE
  `;

  const row = rows[0];
  if (!row) return;

  const hops: string[] =
    nextState === "SENT"
      ? row.deliveryState === "SENT"
        ? []
        : row.deliveryState === "DISPATCHING" || row.deliveryState === "SENDING"
          ? ["SENT"]
          : row.deliveryState === "AUTHORIZED"
            ? ["DISPATCHING", "SENT"]
            : row.deliveryState === "QUEUED" || row.deliveryState === "VALIDATED"
              ? ["AUTHORIZED", "DISPATCHING", "SENT"]
              : []
      : row.deliveryState === "FAILED" || row.deliveryState === "SENT"
        ? []
        : row.deliveryState === "AUTHORIZED" || row.deliveryState === "DISPATCHING"
          ? ["FAILED"]
          : row.deliveryState === "QUEUED" || row.deliveryState === "VALIDATED"
            ? ["AUTHORIZED", "FAILED"]
            : row.deliveryState === "SENDING"
              ? ["QUEUED", "AUTHORIZED", "FAILED"]
              : [];

  let currentState = row.deliveryState;
  let currentVersion = row.version;
  for (const hop of hops) {
    const step = await transitionState(tx, {
      model: "OutreachMessage",
      entityId: row.id,
      expectedState: currentState,
      expectedVersion: currentVersion,
      nextState: hop,
      authority,
    });
    if (!step.success) {
      logger.warn(
        { outreachMessageId, from: currentState, to: hop, reason: step.reason },
        "[finalize] OutreachMessage state step conflict — skipping target metadata update",
      );
      return;
    }
    currentState = hop;
    currentVersion = step.newVersion;
  }

  if (nextState === "SENT" && currentState === "SENT") {
    let safeExternalId: string | null = row.externalMessageId;
    if (providerMessageId) {
      const collision = await tx.outreachMessage.findFirst({
        where: { externalMessageId: providerMessageId, id: { not: row.id } },
        select: { id: true },
      });
      if (!collision) {
        safeExternalId = providerMessageId;
      } else {
        logger.warn(
          { outreachMessageId, collisionId: collision.id },
          "[finalize] Duplicate externalMessageId detected — keeping existing ID",
        );
      }
    }

    await tx.outreachMessage.update({
      where: { id: row.id },
      data: {
        sentAt: row.sentAt ?? new Date(),
        claimToken: null,
        lastError: null,
        ...(safeExternalId ? { externalMessageId: safeExternalId } : {}),
        ...(mailboxId && !row.senderMailboxId ? { senderMailboxId: mailboxId } : {}),
      },
      select: { id: true },
    });
  } else if (nextState === "FAILED" && currentState === "FAILED") {
    await tx.outreachMessage.update({
      where: { id: row.id },
      data: {
        lastError: sanitizeTerminalError(errorMessage) ?? null,
        claimToken: null,
        retryCount: { increment: 1 },
      },
      select: { id: true },
    });
  }
}

/**
 * Transitions a Reply's `draftDeliveryState` and CAS `version` through `transitionState()`
 * inside `tx`. Populates `draftSentAt` & `draftExternalId` strictly on `SENT`.
 */
export async function syncReplyDeliveryOutcome(
  tx: Prisma.TransactionClient,
  params: {
    replyId: string;
    nextState: TerminalSendState;
    providerMessageId?: string;
    errorMessage?: string;
    authority: TransitionAuthority;
  },
): Promise<void> {
  const { replyId, nextState, providerMessageId, errorMessage, authority } = params;

  const rows = await tx.$queryRaw<Array<{
    id: string;
    draftDeliveryState: string | null;
    version: number;
    draftSentAt: Date | null;
    draftExternalId: string | null;
  }>>`
    SELECT "id", "draftDeliveryState"::text AS "draftDeliveryState", "version", "draftSentAt", "draftExternalId"
    FROM   "Reply"
    WHERE  "id" = ${replyId}
    FOR UPDATE
  `;

  const row = rows[0];
  if (!row) return;

  let currentState = row.draftDeliveryState;
  let currentVersion = row.version;

  if (currentState === null) {
    const initialized = await tx.$executeRaw`
      UPDATE "Reply"
      SET    "draftDeliveryState" = 'DRAFT'::"DeliveryState",
             "version"            = "version" + 1
      WHERE  "id"                 = ${row.id}
        AND  "draftDeliveryState" IS NULL
        AND  "version"            = ${currentVersion}
    `;
    if (initialized === 0) return;
    currentState = "DRAFT";
    currentVersion += 1;
  }

  const hops: string[] =
    nextState === "SENT"
      ? currentState === "SENT"
        ? []
        : currentState === "DISPATCHING"
          ? ["SENT"]
          : currentState === "AUTHORIZED"
            ? ["DISPATCHING", "SENT"]
            : currentState === "DRAFT" || currentState === "QUEUED"
              ? ["AUTHORIZED", "DISPATCHING", "SENT"]
              : currentState === "FAILED"
                ? ["AUTHORIZED", "DISPATCHING", "SENT"]
                : []
      : currentState === "FAILED" || currentState === "SENT"
        ? []
        : currentState === "AUTHORIZED" || currentState === "DISPATCHING"
          ? ["FAILED"]
          : currentState === "DRAFT" || currentState === "QUEUED"
            ? ["AUTHORIZED", "FAILED"]
            : [];

  for (const hop of hops) {
    const step = await transitionState(tx, {
      model: "Reply",
      entityId: row.id,
      expectedState: currentState,
      expectedVersion: currentVersion,
      nextState: hop,
      authority,
    });
    if (!step.success) {
      logger.warn(
        { replyId, from: currentState, to: hop, reason: step.reason },
        "[finalize] Reply draftDeliveryState step conflict — skipping metadata update",
      );
      return;
    }
    currentState = hop;
    currentVersion = step.newVersion;
  }

  if (nextState === "SENT" && currentState === "SENT") {
    await tx.reply.update({
      where: { id: row.id },
      data: {
        draftSentAt: row.draftSentAt ?? new Date(),
        draftExternalId: providerMessageId ?? row.draftExternalId ?? null,
        draftLastError: null,
        requiresHumanReview: false,
      },
      select: { id: true },
    });
  } else if (nextState === "FAILED" && currentState === "FAILED") {
    await tx.reply.update({
      where: { id: row.id },
      data: {
        draftLastError: sanitizeTerminalError(errorMessage) ?? "Send failed",
        requiresHumanReview: true,
      },
      select: { id: true },
    });
  }
}

async function resolveIntentOrganizationId(
  tx: Prisma.TransactionClient,
  explicitOrgId: string | null | undefined,
  campaignId: string | null | undefined,
): Promise<string> {
  if (explicitOrgId && explicitOrgId.trim().length > 0) {
    return explicitOrgId.trim();
  }
  if (campaignId) {
    const camp = await tx.campaign.findUnique({
      where: { id: campaignId },
      select: { orgId: true },
    });
    if (camp?.orgId) return camp.orgId;
  }
  return "org_default";
}

interface InternalCommitParams {
  sendIntentId: string;
  operationId: string;
  targetType?: SendTargetType;
  outreachMessageId?: string | null;
  replyId?: string | null;
  organizationId?: string | null;
  expectedState: "DISPATCHING" | "RECONCILING";
  expectedVersion: number;
  fencing?: FencingProof;
  nextState: TerminalSendState;
  quotaSettlement: TerminalQuotaState;
  providerMessageId?: string;
  errorMessage?: string;
  authority: TransitionAuthority;
  workerId: string;
  eventType:
    | "SEND_INTENT_SENT"
    | "SEND_INTENT_FAILED"
    | "SEND_INTENT_RECONCILED_SENT"
    | "SEND_INTENT_RECONCILED_FAILED";
  logPrefix: string;
}

async function commitSendIntentFinalization(
  params: InternalCommitParams,
): Promise<FinalizeResult> {
  const {
    sendIntentId,
    operationId,
    expectedState,
    expectedVersion,
    fencing,
    nextState,
    quotaSettlement,
    providerMessageId,
    errorMessage,
    authority,
    workerId,
    eventType,
    logPrefix,
  } = params;

  const safeError = sanitizeTerminalError(errorMessage);

  const commitOutcome = await prisma.$transaction(async (tx) => {
    const intentRow = await tx.sendIntent.findUnique({
      where: { id: sendIntentId },
      select: {
        id: true,
        organizationId: true,
        campaignId: true,
        mailboxId: true,
        targetType: true,
        outreachMessageId: true,
        replyId: true,
      },
    });

    // 1. SendIntent CAS (fenced for DISPATCHING, version-CAS for RECONCILING)
    const intentTransition = await transitionState(tx, {
      model: "SendIntent",
      entityId: sendIntentId,
      expectedState,
      expectedVersion,
      nextState,
      authority,
      ...(fencing ? { fencing } : {}),
    });

    if (!intentTransition.success) {
      logger.warn(
        { sendIntentId, workerId, expectedState, expectedVersion, nextState, reason: intentTransition.reason },
        `${logPrefix} SendIntent CAS failed — concurrent actor already settled`,
      );
      return {
        result: { success: false, reason: "SEND_INTENT_CAS_CONFLICT" } as const,
        convergenceCampaignId: null as string | null,
      };
    }

    // 2. Persist terminal provider/error columns after winning CAS
    if (providerMessageId || safeError) {
      await tx.sendIntent.update({
        where: { id: sendIntentId },
        data: {
          ...(providerMessageId && { providerMessageId }),
          ...(safeError && { errorMessage: safeError }),
        },
        select: { id: true },
      });
    }

    // 3. Settle all RESERVED QuotaReservations for operationId atomically in this tx
    const quotaResult = await settleQuotaReservation({
      operationId,
      targetStatus: quotaSettlement,
      workerId,
      tx,
    });

    // 4. Transition target (OUTREACH_MESSAGE | REPLY) cleanly through state registry
    const resolvedTargetType: SendTargetType =
      intentRow?.targetType ?? params.targetType ?? (params.replyId ? "REPLY" : "OUTREACH_MESSAGE");
    const resolvedOutreachId = intentRow?.outreachMessageId ?? params.outreachMessageId ?? null;
    const resolvedReplyId = intentRow?.replyId ?? params.replyId ?? null;

    if (resolvedTargetType === "REPLY" && resolvedReplyId) {
      await syncReplyDeliveryOutcome(tx, {
        replyId: resolvedReplyId,
        nextState,
        providerMessageId,
        errorMessage: safeError,
        authority,
      });
    } else if (resolvedTargetType === "OUTREACH_MESSAGE" && resolvedOutreachId) {
      await syncOutreachMessageOutcome(tx, {
        outreachMessageId: resolvedOutreachId,
        nextState,
        mailboxId: intentRow?.mailboxId,
        providerMessageId,
        errorMessage: safeError,
        authority,
      });
    }

    // 5. Idempotent OutboxEvent INSERT using real organizationId + PII-minimal payload
    const resolvedOrgId = await resolveIntentOrganizationId(
      tx,
      intentRow?.organizationId ?? params.organizationId,
      intentRow?.campaignId,
    );
    const idempotencyKey = `${operationId}:${eventType}`;
    const existingEvent = await tx.outboxEvent.findUnique({
      where: { idempotencyKey },
      select: { id: true },
    });

    if (!existingEvent) {
      await createOutboxEvent(tx, {
        organizationId: resolvedOrgId,
        aggregateType: "SendIntent",
        aggregateId: sendIntentId,
        aggregateVersion: intentTransition.newVersion,
        eventType,
        idempotencyKey,
        operationId,
        payload: {
          sendIntentId,
          operationId,
          organizationId: resolvedOrgId,
          targetType: resolvedTargetType,
          ...(resolvedOutreachId ? { outreachMessageId: resolvedOutreachId } : {}),
          ...(resolvedReplyId ? { replyId: resolvedReplyId } : {}),
          ...(workerId ? { workerId } : {}),
          ...(providerMessageId ? { providerMessageId } : {}),
          ...(safeError ? { error: safeError } : {}),
        },
      });
    }

    logger.info(
      {
        sendIntentId,
        operationId,
        targetType: resolvedTargetType,
        nextState,
        quotaSettlement,
        settledReservations: quotaResult.settledCount,
      },
      `${logPrefix} SendIntent finalized atomically`,
    );

    return {
      result: {
        success: true,
        sendIntentNewVersion: intentTransition.newVersion,
        settledReservations: quotaResult.settledCount,
      } as const,
      convergenceCampaignId:
        resolvedTargetType === "OUTREACH_MESSAGE" ? (intentRow?.campaignId ?? null) : null,
    };
  });

  // Post-commit outreach convergence — never runs for REPLY targets.
  if (commitOutcome.result.success && commitOutcome.convergenceCampaignId) {
    try {
      await evaluateCampaignConvergence(commitOutcome.convergenceCampaignId);
    } catch (err) {
      logger.warn(
        {
          sendIntentId,
          campaignId: commitOutcome.convergenceCampaignId,
          err: err instanceof Error ? err.message : String(err),
        },
        `${logPrefix} Post-commit campaign convergence evaluation failed (will retry asynchronously)`,
      );
    }
  }

  return commitOutcome.result;
}

/**
 * Atomically finalizes a worker-leased DISPATCHING SendIntent to SENT | FAILED.
 */
export async function finalizeSendIntent(
  params: FinalizeSendIntentParams,
): Promise<FinalizeResult> {
  return commitSendIntentFinalization({
    sendIntentId: params.sendIntentId,
    operationId: params.operationId,
    targetType: params.targetType,
    outreachMessageId: params.outreachMessageId,
    replyId: params.replyId,
    organizationId: params.organizationId,
    expectedState: "DISPATCHING",
    expectedVersion: params.expectedVersion,
    fencing: { fencingEpoch: params.fencingEpoch, leaseVersion: params.leaseVersion },
    nextState: params.nextState,
    quotaSettlement: params.quotaSettlement,
    providerMessageId: params.providerMessageId,
    errorMessage: params.errorMessage,
    authority: {
      actorType: "WORKER",
      actorId: params.operationId,
      workerId: params.workerId,
      operationId: params.operationId,
    },
    workerId: params.workerId,
    eventType: params.nextState === "SENT" ? "SEND_INTENT_SENT" : "SEND_INTENT_FAILED",
    logPrefix: "[finalize]",
  });
}

/**
 * Atomically resolves a RECONCILING SendIntent to SENT | FAILED (sweeper path).
 */
export async function finalizeReconciledIntent(
  params: FinalizeReconciledParams,
): Promise<FinalizeResult> {
  return commitSendIntentFinalization({
    sendIntentId: params.sendIntentId,
    operationId: params.operationId,
    targetType: params.targetType,
    outreachMessageId: params.outreachMessageId,
    replyId: params.replyId,
    organizationId: params.organizationId,
    expectedState: "RECONCILING",
    expectedVersion: params.expectedVersion,
    nextState: params.nextState,
    quotaSettlement: params.quotaSettlement,
    providerMessageId: params.providerMessageId,
    errorMessage: params.errorMessage,
    authority: {
      actorType: "SYSTEM",
      actorId: "unknown-reconciliation-sweeper",
      operationId: params.operationId,
    },
    workerId: "unknown-reconciliation-sweeper",
    eventType:
      params.nextState === "SENT" ? "SEND_INTENT_RECONCILED_SENT" : "SEND_INTENT_RECONCILED_FAILED",
    logPrefix: "[finalize-reconciled]",
  });
}
