/**
 * Downstream SendIntent Outcome & Human-Review Handlers (Phase 3)
 *
 * Idempotent event handlers consumed by `maintenance.worker.ts` when the
 * outbox relay publishes `SEND_INTENT_SENT`, `SEND_INTENT_FAILED`,
 * `SEND_INTENT_RECONCILED_SENT`, `SEND_INTENT_RECONCILED_FAILED`, or
 * `SEND_INTENT_HUMAN_REVIEW_REQUIRED`.
 *
 * Responsibilities:
 *  - Verify / reconcile target (`OutreachMessage` or `Reply`) delivery state through `transitionState()`.
 *  - Record idempotent `LeadJourneyEvent` entries (`EMAIL_SENT`, deduplicated per `sendIntentId`).
 *  - Advance `Lead.lastContactedAt` and `Lead.leadState` safely through legal transitions.
 *  - Evaluate `evaluateCampaignConvergence()` & `getCampaignForensicMetrics()` strictly for
 *    `OUTREACH_MESSAGE` targets (never letting `REPLY` deliveries mutate outreach completion).
 */

import { prisma } from "../prisma";
import { logger } from "../logger";
import { transitionState, type TransitionAuthority } from "../state/transition-state";
import { syncOutreachMessageOutcome, syncReplyDeliveryOutcome } from "./send-finalize.service";
import { evaluateCampaignConvergence } from "./campaign-convergence.engine";
import { getCampaignForensicMetrics } from "./campaign-metrics.service";
import { settleQuotaReservation } from "./send-quota.service";

export interface TerminalOutcomeResult {
  handled: boolean;
  sendIntentId: string;
  outcome?: string;
  journeyLogged: boolean;
  convergenceEvaluated: boolean;
  reason?: string;
}

export async function handleSendIntentTerminalOutcome(params: {
  sendIntentId: string;
  workerId?: string;
}): Promise<TerminalOutcomeResult> {
  const { sendIntentId, workerId = "outbox-terminal-handler" } = params;

  const intent = await prisma.sendIntent.findUnique({
    where: { id: sendIntentId },
    select: {
      id: true,
      operationId: true,
      organizationId: true,
      targetType: true,
      outreachMessageId: true,
      replyId: true,
      leadId: true,
      campaignId: true,
      mailboxId: true,
      status: true,
      providerMessageId: true,
      errorMessage: true,
      updatedAt: true,
    },
  });

  if (!intent) {
    return {
      handled: false,
      sendIntentId,
      journeyLogged: false,
      convergenceEvaluated: false,
      reason: "INTENT_NOT_FOUND",
    };
  }

  const isSent = intent.status === "SENT" || intent.status === "ACCEPTED";
  const isFailed = intent.status === "FAILED";
  if (!isSent && !isFailed) {
    return {
      handled: false,
      sendIntentId,
      journeyLogged: false,
      convergenceEvaluated: false,
      reason: `NON_TERMINAL_STATE:${intent.status}`,
    };
  }

  const authority: TransitionAuthority = {
    actorType: "WORKER",
    actorId: workerId,
    workerId,
    operationId: intent.operationId,
  };

  let journeyLogged = false;

  await prisma.$transaction(async (tx) => {
    // Serialize downstream Lead + LeadJourneyEvent updates per Lead row to guarantee idempotency.
    const leadRows = await tx.$queryRaw<Array<{
      id: string;
      leadState: string;
      version: number;
      lastContactedAt: Date | null;
    }>>`
      SELECT "id", "leadState"::text AS "leadState", "version", "lastContactedAt"
      FROM   "Lead"
      WHERE  "id" = ${intent.leadId}
      FOR UPDATE
    `;
    const leadRow = leadRows[0];

    // Idempotent quota safeguard (settling an already settled operationId is a no-op).
    await settleQuotaReservation({
      operationId: intent.operationId,
      targetStatus: isSent ? "CONSUMED" : "RELEASED",
      workerId,
      tx,
    });

    // Idempotent target sync safeguard (ensures target state matches terminal intent).
    if (intent.targetType === "REPLY" && intent.replyId) {
      await syncReplyDeliveryOutcome(tx, {
        replyId: intent.replyId,
        nextState: isSent ? "SENT" : "FAILED",
        providerMessageId: intent.providerMessageId ?? undefined,
        errorMessage: intent.errorMessage ?? undefined,
        authority,
      });
    } else if (intent.targetType === "OUTREACH_MESSAGE" && intent.outreachMessageId) {
      await syncOutreachMessageOutcome(tx, {
        outreachMessageId: intent.outreachMessageId,
        nextState: isSent ? "SENT" : "FAILED",
        mailboxId: intent.mailboxId,
        providerMessageId: intent.providerMessageId ?? undefined,
        errorMessage: intent.errorMessage ?? undefined,
        authority,
      });
    }

    if (isSent && leadRow) {
      let journeyOutreachMessageId = intent.outreachMessageId;
      if (intent.targetType === "REPLY" && intent.replyId && !journeyOutreachMessageId) {
        const replyParent = await tx.reply.findUnique({
          where: { id: intent.replyId },
          select: { outreachMessageId: true },
        });
        journeyOutreachMessageId = replyParent?.outreachMessageId ?? null;
      }

      const existingJourney = await tx.leadJourneyEvent.findFirst({
        where: {
          leadId: intent.leadId,
          eventType: "EMAIL_SENT",
          metadata: { path: ["sendIntentId"], equals: intent.id },
        },
        select: { id: true },
      });

      if (!existingJourney) {
        await tx.leadJourneyEvent.create({
          data: {
            leadId: intent.leadId,
            eventType: "EMAIL_SENT",
            channel: "EMAIL",
            ...(journeyOutreachMessageId ? { outreachMessageId: journeyOutreachMessageId } : {}),
            metadata: {
              sendIntentId: intent.id,
              operationId: intent.operationId,
              targetType: intent.targetType,
              ...(intent.replyId ? { replyId: intent.replyId } : {}),
              ...(intent.providerMessageId ? { providerMessageId: intent.providerMessageId } : {}),
            },
          },
        });
        journeyLogged = true;
      }

      const contactTimestamp = intent.updatedAt ?? new Date();
      if (!leadRow.lastContactedAt || leadRow.lastContactedAt < contactTimestamp) {
        await tx.lead.update({
          where: { id: intent.leadId },
          data: { lastContactedAt: contactTimestamp },
          select: { id: true },
        });
      }

      const nextLeadState =
        intent.targetType === "OUTREACH_MESSAGE"
          ? leadRow.leadState === "QUEUED"
            ? "SENT"
            : null
          : leadRow.leadState === "REPLIED"
            ? "WAITING_FOR_REPLY"
            : null;

      if (nextLeadState) {
        await transitionState(tx, {
          model: "Lead",
          entityId: intent.leadId,
          expectedState: leadRow.leadState,
          expectedVersion: leadRow.version,
          nextState: nextLeadState,
          authority,
        });
      }
    }
  });

  // Strictly isolate outreach campaign convergence & metrics from REPLY sends.
  let convergenceEvaluated = false;
  if (intent.targetType === "OUTREACH_MESSAGE" && intent.campaignId) {
    await evaluateCampaignConvergence(intent.campaignId);
    await getCampaignForensicMetrics(intent.campaignId);
    convergenceEvaluated = true;
  }

  logger.info(
    {
      sendIntentId,
      targetType: intent.targetType,
      status: intent.status,
      journeyLogged,
      convergenceEvaluated,
    },
    "[send-outcome] Processed terminal SendIntent outcome idempotently",
  );

  return {
    handled: true,
    sendIntentId,
    outcome: intent.status,
    journeyLogged,
    convergenceEvaluated,
  };
}

export async function handleSendIntentHumanReviewEvent(params: {
  sendIntentId: string;
  reason?: string;
}): Promise<{ handled: boolean; sendIntentId: string; status?: string }> {
  const { sendIntentId, reason } = params;
  const intent = await prisma.sendIntent.findUnique({
    where: { id: sendIntentId },
    select: {
      id: true,
      organizationId: true,
      operationId: true,
      targetType: true,
      status: true,
      reconciliationAttempts: true,
    },
  });

  if (!intent) {
    return { handled: false, sendIntentId };
  }

  logger.error(
    {
      sendIntentId: intent.id,
      organizationId: intent.organizationId,
      operationId: intent.operationId,
      targetType: intent.targetType,
      status: intent.status,
      reconciliationAttempts: intent.reconciliationAttempts,
      reason,
    },
    "[send-outcome] SEND_INTENT_HUMAN_REVIEW_REQUIRED — operator review pending (quota remains RESERVED)",
  );

  return { handled: true, sendIntentId: intent.id, status: intent.status };
}

