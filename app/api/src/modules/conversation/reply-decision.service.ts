/**
 * Sprint 7 — Conversation Reply Decision & Execution Service
 *
 * ARCHITECTURAL INVARIANT:
 * Policy decides safety. Gemini interprets ambiguous intent.
 * Execution services decide and persist. Gemini never persists.
 *
 * Execution flow:
 * 1. Load authoritative state from Prisma.
 * 2. Run deterministic policy wall (evaluatePolicyWall).
 * 3. If decisive (OPT_OUT | COMPLAINT | SNOOZE):
 *    - 0 LLM / Gateway calls.
 *    - Execute deterministic action (suppression, snooze, state updates).
 * 4. If ambiguous (CONTINUE_TO_CLASSIFIER):
 *    - Construct canonical context bundle & context hash.
 *    - Call classifyReplyProposal (uses callGateway<T>()).
 *    - Reload authoritative DB state & recompute context hash.
 *    - Enforce TOCTOU check (throw GatewayContextMismatchError on mismatch, 0 writes).
 *    - Compute 60/40 hybrid score & temporal signal decay.
 *    - Persist results and trigger downstream side-effects.
 */

import { prisma } from "../../lib/prisma";
import { logger } from "../../lib/logger";
import { transitionState } from "../../lib/state/transition-state";
import { FREE_EMAIL_HOSTS } from "../../lib/constants";
import { evaluatePolicyWall, PolicyDecision } from "./policy/policy-wall";
import {
  classifyReplyProposal,
  ReplyIntentProposalPayload,
} from "../gemini/classify-reply.agent";
import { executeProposalOnce } from "../proposal-execution/proposal-execution.service";
import { createContextHash } from "../../lib/llm-gateway/context-hash";
import { GatewayContextMismatchError } from "../../lib/llm-gateway/gateway-errors";
import { calculateHybridScore } from "./scoring/hybrid-scoring";
import { ReplyIntent } from "../../lib/reply/replyTypes";
import {
  createOutboxEvent,
  buildReplyClassifiedIdempotencyKey,
  buildCrmSyncIdempotencyKey,
} from "../outbox/outbox.service";

function stripQuotedReplyBody(rawBody: string): string {
  if (!rawBody) return "";
  const quotePatterns: RegExp[] = [
    /\r?\n(?=On\s+[A-Za-z]+,\s+[A-Za-z]+\s+\d+.*wrote:)/i,
    /\r?\n(?=On\s+.*?\s+wrote:)/i,
    /\r?\n(?=-{2,}\s*Original Message\s*-{2,})/i,
    /\r?\n(?=From:\s+.*?\r?\nSent:\s+)/i,
    /\r?\n(?=From:\s+.*?\r?\nDate:\s+)/i,
    /\r?\n(?=_{5,})/i,
    /\r?\n(?=\s*>)/i,
  ];
  let splitIdx = -1;
  for (const pattern of quotePatterns) {
    const match = rawBody.match(pattern);
    if (match && match.index !== undefined) {
      if (splitIdx === -1 || match.index < splitIdx) {
        splitIdx = match.index;
      }
    }
  }
  if (splitIdx !== -1) {
    const clean = rawBody.slice(0, splitIdx).trim();
    if (clean) return clean;
  }
  return rawBody.trim();
}

export interface EvaluateReplyDecisionOptions {
  readonly threadHistory?: Array<{ role: "prospect" | "sender"; body: string; sentAt?: string }>;
}

export interface ReplyDecisionResult {
  readonly replyId: string;
  readonly resolvedIntent: ReplyIntent;
  readonly confidence: number;
  readonly sentimentScore: number | null;
  readonly requiresHumanReview: boolean;
  readonly policyDecision: PolicyDecision;
  readonly proposal?: ReplyIntentProposalPayload;
  readonly hybridScore?: number;
  readonly executedAction: string;
  readonly isIdempotentReplay?: boolean;
}

export async function evaluateReplyDecision(
  replyId: string,
  options?: EvaluateReplyDecisionOptions,
): Promise<ReplyDecisionResult> {
  const reply = await prisma.reply.findUnique({
    where: { id: replyId },
    select: {
      id: true,
      body: true,
      leadId: true,
      outreachMessageId: true,
      classifiedAt: true,
      lead: {
        select: {
          id: true,
          email: true,
          firstName: true,
          companyName: true,
          qualificationScore: true,
          campaign: {
            select: {
              id: true,
              orgId: true,
              createdById: true,
            },
          },
        },
      },
      outreachMessage: {
        select: {
          id: true,
          subject: true,
          body: true,
        },
      },
    },
  });

  if (!reply) {
    throw new Error(`[reply-decision.service] Reply not found: ${replyId}`);
  }

  const effectiveReplyBody = stripQuotedReplyBody(reply.body) || reply.body;

  // 1. Run Deterministic Policy Wall on clean reply text (Guaranteed 0 LLM calls if decisive)
  const policyDecision = evaluatePolicyWall(effectiveReplyBody);

  if (policyDecision.action !== "CONTINUE_TO_CLASSIFIER") {
    logger.info(
      { replyId, action: policyDecision.action, matchedRules: policyDecision.matchedRules },
      "[reply-decision.service] Deterministic policy wall triggered — skipping LLM classification",
    );

    let resolvedIntent: ReplyIntent = "UNKNOWN";
    if (policyDecision.action === "OPT_OUT") {
      resolvedIntent = "NOT_INTERESTED";
    } else if (policyDecision.action === "COMPLAINT") {
      resolvedIntent = "NEGATIVE";
    } else if (policyDecision.action === "SNOOZE") {
      resolvedIntent = "OUT_OF_OFFICE";
    }
    const sentimentScore =
      policyDecision.action === "OPT_OUT" || policyDecision.action === "COMPLAINT" ? -1.0 : 0.0;

    // Execute deterministic state mutations atomically
    await prisma.$transaction(async (tx) => {
      await tx.reply.update({
        where: { id: replyId },
        data: {
          intent: resolvedIntent,
          confidence: 1.0,
          sentimentScore,
          requiresHumanReview: false,
          classifiedAt: new Date(),
          ...(policyDecision.snoozeUntil ? { snoozedUntil: policyDecision.snoozeUntil } : {}),
        },
      });

      const pendingMessages = await tx.outreachMessage.findMany({
        where: {
          leadId: reply.leadId,
          deliveryState: { in: ["QUEUED", "DRAFT", "VALIDATED", "AUTHORIZED", "DISPATCHING"] },
        },
        select: { id: true, deliveryState: true, version: true },
      });

      for (const msg of pendingMessages) {
        await transitionState(tx, {
          model: "OutreachMessage",
          entityId: msg.id,
          expectedState: msg.deliveryState,
          expectedVersion: msg.version,
          nextState: "SUPPRESSED",
          authority: { actorType: "SYSTEM", actorId: "policy-wall-deterministic" },
        });
      }

      if ((policyDecision.action === "OPT_OUT" || policyDecision.action === "COMPLAINT") && reply.lead.email) {
        const orgId = reply.lead.campaign.orgId ?? "";
        const emailLower = reply.lead.email.toLowerCase();
        const domainPart = emailLower.split("@")[1] ?? "";

        await tx.suppression.upsert({
          where: {
            email_orgId: {
              email: reply.lead.email,
              orgId,
            },
          },
          update: {},
          create: {
            email: reply.lead.email,
            userId: reply.lead.campaign.createdById,
            orgId,
            reason: `Deterministic policy: ${policyDecision.action}`,
            source: "policy-wall-deterministic",
          },
        });

        if (domainPart && !FREE_EMAIL_HOSTS.has(domainPart)) {
          await tx.suppression.upsert({
            where: {
              domain_orgId: {
                domain: domainPart,
                orgId,
              },
            },
            update: {},
            create: {
              domain: domainPart,
              userId: reply.lead.campaign.createdById,
              orgId,
              reason: `Deterministic policy: ${policyDecision.action} — domain suppressed`,
              source: "policy-wall-deterministic",
            },
          });
        }
      }

      await createOutboxEvent(tx, {
        organizationId: reply.lead?.campaign?.orgId ?? "org_default",
        eventType: "REPLY_INTENT_CLASSIFIED",
        aggregateType: "Reply",
        aggregateId: replyId,
        idempotencyKey: buildReplyClassifiedIdempotencyKey(replyId),
        payload: {
          replyId,
          leadId: reply.leadId,
          intent: resolvedIntent,
          confidence: 1.0,
        },
      });
    });

    return {
      replyId,
      resolvedIntent,
      confidence: 1.0,
      sentimentScore,
      requiresHumanReview: false,
      policyDecision,
      executedAction: `DETERMINISTIC_${policyDecision.action}`,
    };
  }

  // 2. Ambiguous Reply — Call Pure Gemini Classifier (Returns AgentProposal<T>)
  const proposal = await classifyReplyProposal({
    replyBody: effectiveReplyBody,
    originalSubject: reply.outreachMessage.subject,
    originalBody: reply.outreachMessage.body,
    leadFirstName: reply.lead.firstName ?? undefined,
    companyName: reply.lead.companyName ?? undefined,
    messageId: reply.id,
    tenantId: reply.lead.campaign.orgId ?? undefined,
    threadHistory: options?.threadHistory,
  });

  const derivedSentiment =
    proposal.payload.sentimentScore ??
    (proposal.payload.intentTier === "HIGH"
      ? 0.75
      : proposal.payload.intentTier === "LOW"
        ? -0.5
        : 0.1);
  const derivedRequiresReview =
    proposal.payload.confidence < 0.75 ||
    proposal.payload.intent === "UNKNOWN" ||
    proposal.payload.intent === "QUESTION" ||
    proposal.payload.intent === "MEETING_REQUEST";

  // 3. Execute Proposal via Control Plane
  const execution = await executeProposalOnce({
    proposal,
    reloadAndVerifyContext: async (prop) => {
      const authState = await prisma.reply.findUnique({
        where: { id: replyId },
        select: {
          id: true,
          body: true,
          lead: {
            select: {
              firstName: true,
              companyName: true,
              qualificationScore: true,
              campaign: { select: { orgId: true } },
            },
          },
          outreachMessage: { select: { subject: true, body: true } },
        },
      });

      if (!authState) {
        throw new Error(`[reply-decision.service] Authoritative state lost for reply: ${replyId}`);
      }

      const currentEffectiveBody = stripQuotedReplyBody(authState.body) || authState.body;

      const currentBundle = {
        messageId: authState.id,
        replyBody: currentEffectiveBody,
        originalSubject: authState.outreachMessage.subject,
        originalBody: authState.outreachMessage.body,
        leadFirstName: authState.lead.firstName ?? null,
        companyName: authState.lead.companyName ?? null,
        tenantId: authState.lead.campaign.orgId ?? null,
      };

      const currentContextHash = createContextHash(currentBundle);

      if (prop.contextHash !== currentContextHash) {
        throw new GatewayContextMismatchError(
          prop.agentName,
          prop.proposalId,
          currentContextHash,
          prop.contextHash,
        );
      }
    },
    executeMutation: async (tx, prop) => {
      const authState = await tx.reply.findUnique({
        where: { id: replyId },
        select: { leadId: true, lead: { select: { qualificationScore: true } } },
      });
      const firmographicScore = authState?.lead.qualificationScore ?? 0.5;
      const hybridScore = calculateHybridScore({
        firmographicScore,
        intentTier: prop.payload.intentTier,
      });

      const updatedReply = await tx.reply.update({
        where: { id: replyId },
        data: {
          intent: prop.payload.intent as ReplyIntent,
          sentimentScore: derivedSentiment,
          confidence: prop.payload.confidence,
          requiresHumanReview: derivedRequiresReview,
          classifiedAt: new Date(),
          buyingStage: prop.payload.buyingStage,
          painPoints: prop.payload.painPoints,
          competitorsMentioned: prop.payload.competitorsMentioned,
          budgetSignal: prop.payload.budgetSignal,
          timelineSignal: prop.payload.timelineSignal,
        },
      });

      // Atomically create OutboxEvent for REPLY_INTENT_CLASSIFIED inside same transaction
      await createOutboxEvent(tx, {
        organizationId: reply.lead?.campaign?.orgId ?? "org_default",
        eventType: "REPLY_INTENT_CLASSIFIED",
        aggregateType: "Reply",
        aggregateId: replyId,
        idempotencyKey: buildReplyClassifiedIdempotencyKey(replyId),
        payload: {
          replyId,
          leadId: authState?.leadId ?? updatedReply.leadId,
          intent: prop.payload.intent,
          confidence: prop.payload.confidence,
        },
      });

      // Atomically create OutboxEvent for CRM_SYNC_REQUESTED inside same transaction
      if (authState?.leadId) {
        await createOutboxEvent(tx, {
          organizationId: reply.lead?.campaign?.orgId ?? "org_default",
          eventType: "CRM_SYNC_REQUESTED",
          aggregateType: "Lead",
          aggregateId: authState.leadId,
          idempotencyKey: buildCrmSyncIdempotencyKey(authState.leadId, "REPLY_CLASSIFIED", replyId),
          payload: {
            leadId: authState.leadId,
            replyId,
            intent: prop.payload.intent,
          },
        });
      }

      return {
        result: { hybridScore },
        resource: { type: "REPLY", id: replyId },
      };
    },
  });

  return {
    replyId,
    resolvedIntent: proposal.payload.intent as ReplyIntent,
    confidence: proposal.payload.confidence,
    sentimentScore: derivedSentiment,
    requiresHumanReview: derivedRequiresReview,
    policyDecision,
    proposal: proposal.payload,
    hybridScore: execution.result?.hybridScore,
    executedAction: `CLASSIFIED_${proposal.payload.intent}`,
    isIdempotentReplay: execution.isIdempotentReplay,
  };
}
