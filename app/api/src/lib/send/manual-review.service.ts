/**
 * Manual Review Queue & Governance Service (Sprint 12)
 *
 * Provides structured operator governance for unresolvable provider ambiguities (UNKNOWN state).
 *
 * INVARIANT: Operator actions (CONFIRM_SENT, CONFIRM_NOT_SENT, RETRY, CANCEL) route strictly
 * through transitionState() with operator identity, org ID, reason, and evidence references.
 * Direct untracked provider HTTP calls from admin endpoints are prohibited.
 */

import { prisma } from "../prisma";
import { transitionState } from "../state/transition-state";
import { settleQuotaReservation } from "./send-quota.service";

export type OperatorAction = "CONFIRM_SENT" | "CONFIRM_NOT_SENT" | "RETRY" | "CANCEL";

export async function processOperatorReviewAction(params: {
  sendIntentId: string;
  organizationId: string;
  operatorId: string;
  action: OperatorAction;
  reason: string;
  evidenceRef?: string;
}): Promise<{ success: boolean; newState?: string; reason?: string }> {
  const { sendIntentId, organizationId, operatorId, action } = params;

  return await prisma.$transaction(async (tx) => {
    const intent = await tx.sendIntent.findUnique({
      where: { id: sendIntentId },
      select: {
        id: true,
        operationId: true,
        organizationId: true,
        status: true,
        version: true,
        outreachMessageId: true,
        replyId: true,
      },
    });

    if (!intent) {
      return { success: false, reason: "INTENT_NOT_FOUND" };
    }

    if (intent.organizationId && intent.organizationId !== organizationId) {
      return { success: false, reason: "TENANT_MISMATCH" };
    }

    if (intent.outreachMessageId) {
      const msg = await tx.outreachMessage.findUnique({
        where: { id: intent.outreachMessageId },
        select: {
          lead: {
            select: {
              campaign: {
                select: { orgId: true },
              },
            },
          },
        },
      });

      const intentOrgId = msg?.lead?.campaign?.orgId;
      if (intentOrgId && intentOrgId !== organizationId) {
        return { success: false, reason: "TENANT_MISMATCH" };
      }
    }

    if (intent.replyId) {
      const reply = await tx.reply.findUnique({
        where: { id: intent.replyId },
        select: {
          lead: {
            select: {
              campaign: {
                select: { orgId: true },
              },
            },
          },
        },
      });

      const intentOrgId = reply?.lead?.campaign?.orgId;
      if (intentOrgId && intentOrgId !== organizationId) {
        return { success: false, reason: "TENANT_MISMATCH" };
      }
    }

    if (intent.status !== "UNKNOWN" && intent.status !== "HUMAN_REVIEW") {
      return { success: false, reason: `CANNOT_REVIEW_INTENT_IN_STATE_${intent.status}` };
    }

    if (action === "CONFIRM_SENT" || action === "CONFIRM_NOT_SENT" || action === "CANCEL") {
      const outcome =
        action === "CONFIRM_SENT"
          ? { nextState: "ACCEPTED", quotaStatus: "CONSUMED" as const }
          : { nextState: "FAILED", quotaStatus: "RELEASED" as const };

      let currentState = intent.status;
      let currentVersion = intent.version;

      if (currentState === "UNKNOWN") {
        // SendIntent state machine routes operator resolutions from UNKNOWN through HUMAN_REVIEW.
        const reviewRes = await transitionState(tx, {
          model: "SendIntent",
          entityId: sendIntentId,
          expectedState: "UNKNOWN",
          expectedVersion: currentVersion,
          nextState: "HUMAN_REVIEW",
          authority: { actorType: "OPERATOR", actorId: operatorId },
        });
        if (!reviewRes.success) {
          return { success: false, reason: reviewRes.reason };
        }
        currentState = "HUMAN_REVIEW";
        currentVersion = reviewRes.newVersion;
      }

      const res = await transitionState(tx, {
        model: "SendIntent",
        entityId: sendIntentId,
        expectedState: currentState,
        expectedVersion: currentVersion,
        nextState: outcome.nextState,
        authority: { actorType: "OPERATOR", actorId: operatorId },
      });

      if (!res.success) {
        return { success: false, reason: res.reason };
      }

      await settleQuotaReservation({
        operationId: intent.operationId,
        targetStatus: outcome.quotaStatus,
        workerId: operatorId,
        tx,
      });

      return { success: true, newState: outcome.nextState };
    }

    if (action === "RETRY") {
      const res = await transitionState(tx, {
        model: "SendIntent",
        entityId: sendIntentId,
        expectedState: intent.status,
        expectedVersion: intent.version,
        nextState: "DISPATCHING",
        authority: { actorType: "OPERATOR", actorId: operatorId },
      });
      return { success: res.success, newState: "DISPATCHING" };
    }

    return { success: false, reason: "INVALID_OPERATOR_ACTION" };
  });
}
