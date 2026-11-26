/**
 * Provider Outcome Convergence Engine (Sprint 12 — Phase 3 Updated)
 *
 * Reconciles ambiguous provider outcomes (UNKNOWN state) into authoritative
 * terminal/review states (SENT/FAILED/HUMAN_REVIEW) using provider capability
 * consistency models and the shared finalization + quota contracts.
 */

import { prisma } from "../prisma";
import { transitionState } from "../state/transition-state";
import { getProviderCapabilities } from "./provider-capabilities.registry";
import { finalizeReconciledIntent } from "./send-finalize.service";

export type ReconciliationDecision =
  | "ACCEPTED"
  | "FAILED"
  | "RETRY_RECONCILIATION"
  | "MANUAL_REVIEW";

export function evaluateProviderEvidence(params: {
  providerName: string;
  lookupResult: "SENT" | "NOT_SENT" | "NOT_FOUND" | "UNAVAILABLE" | "MALFORMED";
  attemptsCount: number;
  maxAttempts?: number;
}): ReconciliationDecision {
  const { providerName, lookupResult, attemptsCount, maxAttempts = 3 } = params;
  const caps = getProviderCapabilities(providerName);

  if (lookupResult === "SENT") {
    return "ACCEPTED";
  }

  if (lookupResult === "NOT_SENT" || lookupResult === "NOT_FOUND") {
    if (caps.lookupConsistency === "STRONG") {
      return "FAILED";
    }
    return attemptsCount >= maxAttempts ? "MANUAL_REVIEW" : "RETRY_RECONCILIATION";
  }

  if (lookupResult === "UNAVAILABLE" || lookupResult === "MALFORMED") {
    return attemptsCount >= maxAttempts ? "MANUAL_REVIEW" : "RETRY_RECONCILIATION";
  }

  return "MANUAL_REVIEW";
}

export async function processUnknownIntentReconciliation(params: {
  sendIntentId: string;
  providerName: string;
  lookupResult: "SENT" | "NOT_SENT" | "NOT_FOUND" | "UNAVAILABLE" | "MALFORMED";
  reconcilerId: string;
  attemptsCount: number;
  providerMessageId?: string;
}): Promise<{ success: boolean; decision: ReconciliationDecision }> {
  const {
    sendIntentId,
    providerName,
    lookupResult,
    reconcilerId,
    attemptsCount,
    providerMessageId,
  } = params;
  const decision = evaluateProviderEvidence({ providerName, lookupResult, attemptsCount });

  const intent = await prisma.sendIntent.findUnique({
    where: { id: sendIntentId },
    select: {
      id: true,
      operationId: true,
      organizationId: true,
      targetType: true,
      outreachMessageId: true,
      replyId: true,
      status: true,
      version: true,
    },
  });

  if (!intent || intent.status !== "UNKNOWN") {
    return { success: false, decision };
  }

  const lockRes = await transitionState(prisma, {
    model: "SendIntent",
    entityId: sendIntentId,
    expectedState: "UNKNOWN",
    expectedVersion: intent.version,
    nextState: "RECONCILING",
    authority: { actorType: "WORKER", actorId: reconcilerId, operationId: intent.operationId },
  });

  if (!lockRes.success) {
    return { success: false, decision };
  }

  if (decision === "ACCEPTED") {
    const fin = await finalizeReconciledIntent({
      sendIntentId,
      operationId: intent.operationId,
      targetType: intent.targetType,
      outreachMessageId: intent.outreachMessageId,
      replyId: intent.replyId,
      organizationId: intent.organizationId,
      expectedVersion: lockRes.newVersion,
      nextState: "SENT",
      quotaSettlement: "CONSUMED",
      providerMessageId,
    });
    return { success: fin.success, decision };
  }

  if (decision === "FAILED") {
    const fin = await finalizeReconciledIntent({
      sendIntentId,
      operationId: intent.operationId,
      targetType: intent.targetType,
      outreachMessageId: intent.outreachMessageId,
      replyId: intent.replyId,
      organizationId: intent.organizationId,
      expectedVersion: lockRes.newVersion,
      nextState: "FAILED",
      quotaSettlement: "RELEASED",
      errorMessage: `Provider evidence confirmed ${lookupResult}`,
    });
    return { success: fin.success, decision };
  }

  if (decision === "MANUAL_REVIEW") {
    const hrRes = await transitionState(prisma, {
      model: "SendIntent",
      entityId: sendIntentId,
      expectedState: "RECONCILING",
      expectedVersion: lockRes.newVersion,
      nextState: "HUMAN_REVIEW",
      authority: { actorType: "WORKER", actorId: reconcilerId, operationId: intent.operationId },
    });
    return { success: hrRes.success, decision };
  }

  const revertRes = await transitionState(prisma, {
    model: "SendIntent",
    entityId: sendIntentId,
    expectedState: "RECONCILING",
    expectedVersion: lockRes.newVersion,
    nextState: "UNKNOWN",
    authority: { actorType: "WORKER", actorId: reconcilerId, operationId: intent.operationId },
  });
  return { success: revertRes.success, decision };
}
