/**
 * Shared Outbound Authorization & Transactional Outbox Service (Phase 2)
 *
 * Single authoritative gate before ANY email dispatch (Autopilot outreach,
 * follow-ups, sequences, manual approval, Send Now, or manual/auto replies).
 *
 * All validations, quota reservations, target state transitions, SendIntent
 * creation, and canonical OutboxEvent creation execute inside ONE atomic DB tx.
 */

import { prisma } from "../prisma";
import {
  evaluateSendTimeEmailEligibility,
  normalizeEmailCandidate,
} from "../email-verification";
import { logger } from "../logger";
import { transitionState } from "../state/transition-state";
import type { TransitionAuthority } from "../state/transition-state";
import {
  checkMailboxQuota,
  checkDomainQuota,
  checkCampaignQuota,
  createQuotaReservation,
} from "./send-quota.service";
import { isKillSwitchActive } from "./dispatch-kill-switch.service";
import {
  createOutboxEvent,
  buildSendIntentDispatchOutboxKey,
} from "../../modules/outbox/outbox.service";
import type { SendTargetType } from "../../modules/outbox/outbox.types";
import { EmailStatus, LeadState, Prisma, QuotaScope } from "@prisma/client";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const OUTREACH_TERMINAL_LEAD_STATES = new Set<LeadState>([
  "DISQUALIFIED",
  "SUPPRESSED",
  "UNSUBSCRIBED",
  "BOUNCED",
  "COMPLAINT",
  "SEQUENCE_STOPPED",
  "MEETING_BOOKED",
  "CONVERTED",
  "FAILED_TERMINAL",
]);

const REPLY_BLOCKED_LEAD_STATES = new Set<LeadState>([
  "DISQUALIFIED",
  "SUPPRESSED",
  "UNSUBSCRIBED",
  "BOUNCED",
  "COMPLAINT",
  "FAILED_TERMINAL",
]);

const BLOCKED_EMAIL_STATUSES = new Set<EmailStatus>([
  EmailStatus.INVALID,
  EmailStatus.BOUNCED,
  EmailStatus.SUPPRESSED,
]);

const OUTREACH_ELIGIBLE_CAMPAIGN_STATUSES = new Set(["QUEUED", "SENDING"]);
const REPLY_BLOCKED_CAMPAIGN_STATUSES = new Set(["CANCELED", "FAILED"]);

interface BaseAuthorizeParams {
  operationId: string;
  organizationId: string;
  leadId?: string;
  campaignId?: string;
  mailboxId: string;
  idempotencyKey: string;
  attemptGeneration?: number;
  scheduledFor?: Date;
  expectedPayloadHash?: string;
  traceId?: string;
  correlationId?: string;
  actorType?: "SYSTEM" | "OPERATOR" | "WORKER";
  actorId?: string;
}

export interface AuthorizeOutreachSendParams extends BaseAuthorizeParams {
  targetType?: "OUTREACH_MESSAGE";
  outreachMessageId: string;
  replyId?: never;
  sequenceStep?: number;
  expectedMessageVersion?: number;
  allowCompletedCampaign?: boolean;
}

export interface AuthorizeReplySendParams extends BaseAuthorizeParams {
  targetType: "REPLY";
  replyId: string;
  outreachMessageId?: never;
  expectedReplyVersion?: number;
  sentByUserId?: string;
}

export type AuthorizeSendParams =
  | AuthorizeOutreachSendParams
  | AuthorizeReplySendParams;

export type AuthorizeSendResult =
  | {
      success: true;
      sendIntentId: string;
      operationId: string;
      idempotencyKey: string;
      targetType: SendTargetType;
      organizationId: string;
      alreadyExisted?: boolean;
    }
  | { success: false; reason: string; details?: Record<string, unknown> };

function isNonEmptyString(val: unknown): val is string {
  return typeof val === "string" && val.trim().length > 0;
}

function isUniqueConstraintError(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("Unique constraint") || msg.includes("23505");
}

function resolveTargetType(params: AuthorizeSendParams): SendTargetType | null {
  const hasOutreach = isNonEmptyString((params as { outreachMessageId?: unknown }).outreachMessageId);
  const hasReply = isNonEmptyString((params as { replyId?: unknown }).replyId);
  const explicitType = params.targetType;

  if (explicitType === "REPLY") {
    return hasReply && !hasOutreach ? "REPLY" : null;
  }
  if (explicitType === "OUTREACH_MESSAGE") {
    return hasOutreach && !hasReply ? "OUTREACH_MESSAGE" : null;
  }
  if (hasOutreach && !hasReply) return "OUTREACH_MESSAGE";
  if (hasReply && !hasOutreach) return "REPLY";
  return null;
}

async function lookupIdempotentIntent(params: {
  operationId: string;
  idempotencyKey: string;
  organizationId: string;
  targetType: SendTargetType;
  outreachMessageId: string | null;
  replyId: string | null;
}): Promise<AuthorizeSendResult | null> {
  const existing = await prisma.sendIntent.findFirst({
    where: {
      OR: [
        { idempotencyKey: params.idempotencyKey },
        { operationId: params.operationId },
      ],
    },
    select: {
      id: true,
      operationId: true,
      idempotencyKey: true,
      organizationId: true,
      targetType: true,
      outreachMessageId: true,
      replyId: true,
    },
  });

  if (!existing) return null;

  const sameOrg = existing.organizationId === params.organizationId;
  const sameTarget =
    existing.targetType === params.targetType &&
    existing.outreachMessageId === params.outreachMessageId &&
    existing.replyId === params.replyId &&
    existing.operationId === params.operationId &&
    existing.idempotencyKey === params.idempotencyKey;

  if (!sameOrg) {
    return {
      success: false,
      reason: "CROSS_ORGANIZATION_FORBIDDEN",
    };
  }

  if (!sameTarget) {
    return {
      success: false,
      reason: "IDEMPOTENCY_KEY_CONFLICT",
    };
  }

  return {
    success: true,
    sendIntentId: existing.id,
    operationId: existing.operationId,
    idempotencyKey: existing.idempotencyKey,
    targetType: existing.targetType,
    organizationId: params.organizationId,
    alreadyExisted: true,
  };
}

export async function authorizeAndCreateSendIntent(
  params: AuthorizeSendParams,
): Promise<AuthorizeSendResult> {
  const targetType = resolveTargetType(params);
  if (!targetType) {
    return {
      success: false,
      reason: "INVALID_TARGET: Provide exactly one target (outreachMessageId or replyId)",
    };
  }

  if (!isNonEmptyString(params.organizationId)) {
    return {
      success: false,
      reason: "ORGANIZATION_ID_REQUIRED",
    };
  }

  if (!isNonEmptyString(params.operationId)) {
    return {
      success: false,
      reason: "OPERATION_ID_REQUIRED",
    };
  }

  if (!isNonEmptyString(params.idempotencyKey)) {
    return {
      success: false,
      reason: "IDEMPOTENCY_KEY_REQUIRED",
    };
  }

  if (!isNonEmptyString(params.mailboxId)) {
    return {
      success: false,
      reason: "MAILBOX_ID_REQUIRED",
    };
  }

  const organizationId = params.organizationId.trim();
  const operationId = params.operationId.trim();
  const idempotencyKey = params.idempotencyKey.trim();
  const mailboxId = params.mailboxId.trim();
  const attemptGeneration = params.attemptGeneration ?? 1;
  if (!Number.isInteger(attemptGeneration) || attemptGeneration < 1) {
    return { success: false, reason: "INVALID_ATTEMPT_GENERATION" };
  }

  const outreachMessageId =
    targetType === "OUTREACH_MESSAGE"
      ? (params as AuthorizeOutreachSendParams).outreachMessageId.trim()
      : null;
  const replyId =
    targetType === "REPLY" ? (params as AuthorizeReplySendParams).replyId.trim() : null;

  // Kill-switch pre-check
  const killCheck = isKillSwitchActive({
    organizationId,
    mailboxId,
    campaignId: params.campaignId,
  });
  if (killCheck.blocked) {
    return {
      success: false,
      reason: `DISPATCH_KILL_SWITCH_ACTIVE:${killCheck.activeScope ?? "GLOBAL"}`,
    };
  }

  // Fast idempotency check
  const fastExisting = await lookupIdempotentIntent({
    operationId,
    idempotencyKey,
    organizationId,
    targetType,
    outreachMessageId,
    replyId,
  });
  if (fastExisting) {
    if (fastExisting.success) {
      logger.info(
        { idempotencyKey, sendIntentId: fastExisting.sendIntentId, targetType },
        "[outbound-auth] SendIntent already exists — idempotent return",
      );
    }
    return fastExisting;
  }

  try {
    const created = await prisma.$transaction(async (tx) => {
      // 1. Re-check idempotency & active intent inside tx under target row lock
      let resolvedLeadId: string;
      let resolvedCampaignId: string;
      let resolvedSequenceStep: number | null = null;

      let leadRecord: {
        id: string;
        email: string | null;
        leadState: LeadState;
        emailStatus: EmailStatus;
        emailCatchAll: boolean;
        emailVerified?: boolean;
        emailVerifiedAddress?: string | null;
        emailVerifiedAt?: Date | null;
        emailVerificationProvider?: string | null;
        emailValidationStatus?: string;
        recommendedAction: string | null;
        deletedAt: Date | null;
        campaignId: string;
      };

      let campaignRecord: {
        id: string;
        orgId: string;
        createdById: string;
        status: string;
        deletedAt: Date | null;
        catchAllPolicy: string;
        senderDomainId: string | null;
        senderMailboxId: string | null;
        senderMailboxes: Array<{ id: string }>;
        inboundEnabled: boolean;
      };

      let targetDeliveryState: string;
      let targetVersion: number;
      let existingMessageEnrichmentData: Record<string, unknown> = {};
      let authorizedUnderUnknownPolicy = false;

      if (targetType === "OUTREACH_MESSAGE") {
        await tx.$queryRaw`
          SELECT "id" FROM "OutreachMessage" WHERE "id" = ${outreachMessageId} FOR UPDATE
        `;

        const msg = await tx.outreachMessage.findUnique({
          where: { id: outreachMessageId! },
          select: {
            id: true,
            leadId: true,
            approvalStatus: true,
            deliveryState: true,
            complianceStatus: true,
            isFollowUp: true,
            followUpStep: true,
            payloadHash: true,
            enrichmentData: true,
            version: true,
            lead: {
              select: {
                id: true,
                email: true,
                leadState: true,
                emailStatus: true,
                emailCatchAll: true,
                emailVerified: true,
                emailVerifiedAddress: true,
                emailVerifiedAt: true,
                emailVerificationProvider: true,
                emailValidationStatus: true,
                recommendedAction: true,
                deletedAt: true,
                campaignId: true,
                campaign: {
                  select: {
                    id: true,
                    orgId: true,
                    createdById: true,
                    status: true,
                    deletedAt: true,
                    catchAllPolicy: true,
                    senderDomainId: true,
                    senderMailboxId: true,
                    senderMailboxes: { select: { id: true } },
                    inboundEnabled: true,
                  },
                },
              },
            },
          },
        });

        if (!msg) {
          throw new Error("MESSAGE_NOT_FOUND");
        }

        leadRecord = msg.lead;
        campaignRecord = msg.lead.campaign;
        resolvedLeadId = msg.leadId;
        resolvedCampaignId = campaignRecord.id;
        resolvedSequenceStep =
          (params as AuthorizeOutreachSendParams).sequenceStep ?? msg.followUpStep ?? 1;

        if (params.leadId && params.leadId !== resolvedLeadId) {
          throw new Error("LEAD_MISMATCH");
        }
        if (params.campaignId && params.campaignId !== resolvedCampaignId) {
          throw new Error("CAMPAIGN_MISMATCH");
        }

        if (campaignRecord.orgId !== organizationId) {
          throw new Error("CROSS_ORGANIZATION_FORBIDDEN");
        }

        if (msg.complianceStatus === "BLOCKED") {
          throw new Error("COMPLIANCE_BLOCKED");
        }

        const expectedVersion = (params as AuthorizeOutreachSendParams).expectedMessageVersion;
        if (expectedVersion !== undefined && msg.version !== expectedVersion) {
          throw new Error(
            `MESSAGE_VERSION_MISMATCH: Expected ${expectedVersion}, found ${msg.version}`,
          );
        }

        if (
          params.expectedPayloadHash &&
          msg.payloadHash &&
          msg.payloadHash !== params.expectedPayloadHash
        ) {
          throw new Error("PAYLOAD_HASH_MISMATCH");
        }

        const isLegacyValidated = msg.deliveryState === "VALIDATED";
        const isUnifiedApproved =
          msg.deliveryState === "QUEUED" && msg.approvalStatus === "APPROVED";

        if (!isLegacyValidated && !isUnifiedApproved) {
          throw new Error(
            `MESSAGE_STATE_INVALID: Expected (QUEUED+APPROVED) or VALIDATED, found (${msg.deliveryState}+${msg.approvalStatus})`,
          );
        }

        const allowCompletedCampaign =
          Boolean((params as AuthorizeOutreachSendParams).allowCompletedCampaign) ||
          msg.isFollowUp === true;
        const isEligibleCampaignStatus =
          OUTREACH_ELIGIBLE_CAMPAIGN_STATUSES.has(campaignRecord.status) ||
          (campaignRecord.status === "COMPLETED" && allowCompletedCampaign);

        if (!isEligibleCampaignStatus) {
          throw new Error(`CAMPAIGN_NOT_ELIGIBLE: Status is ${campaignRecord.status}`);
        }

        targetDeliveryState = msg.deliveryState;
        targetVersion = msg.version;
        existingMessageEnrichmentData =
          typeof msg.enrichmentData === "object" &&
          msg.enrichmentData !== null &&
          !Array.isArray(msg.enrichmentData)
            ? { ...(msg.enrichmentData as Record<string, unknown>) }
            : {};
      } else {
        await tx.$queryRaw`
          SELECT "id" FROM "Reply" WHERE "id" = ${replyId} FOR UPDATE
        `;

        const reply = await tx.reply.findUnique({
          where: { id: replyId! },
          select: {
            id: true,
            leadId: true,
            draftSubject: true,
            draftBody: true,
            draftSentAt: true,
            draftDeliveryState: true,
            version: true,
            deletedAt: true,
            lead: {
              select: {
                id: true,
                email: true,
                leadState: true,
                emailStatus: true,
                emailCatchAll: true,
                recommendedAction: true,
                deletedAt: true,
                campaignId: true,
                campaign: {
                  select: {
                    id: true,
                    orgId: true,
                    createdById: true,
                    status: true,
                    deletedAt: true,
                    catchAllPolicy: true,
                    senderDomainId: true,
                    senderMailboxId: true,
                    senderMailboxes: { select: { id: true } },
                    inboundEnabled: true,
                  },
                },
              },
            },
          },
        });

        if (!reply || reply.deletedAt) {
          throw new Error("REPLY_NOT_FOUND");
        }

        leadRecord = reply.lead;
        campaignRecord = reply.lead.campaign;
        resolvedLeadId = reply.leadId;
        resolvedCampaignId = campaignRecord.id;

        if (params.leadId && params.leadId !== resolvedLeadId) {
          throw new Error("LEAD_MISMATCH");
        }
        if (params.campaignId && params.campaignId !== resolvedCampaignId) {
          throw new Error("CAMPAIGN_MISMATCH");
        }

        if (campaignRecord.orgId !== organizationId) {
          throw new Error("CROSS_ORGANIZATION_FORBIDDEN");
        }

        if (!reply.draftSubject?.trim() || !reply.draftBody?.trim()) {
          throw new Error("REPLY_DRAFT_EMPTY");
        }

        if (reply.draftSentAt !== null) {
          throw new Error("REPLY_ALREADY_SENT");
        }

        const expectedReplyVersion = (params as AuthorizeReplySendParams).expectedReplyVersion;
        if (expectedReplyVersion !== undefined && reply.version !== expectedReplyVersion) {
          throw new Error(
            `REPLY_VERSION_MISMATCH: Expected ${expectedReplyVersion}, found ${reply.version}`,
          );
        }

        if (REPLY_BLOCKED_CAMPAIGN_STATUSES.has(campaignRecord.status)) {
          throw new Error(`CAMPAIGN_NOT_ELIGIBLE: Status is ${campaignRecord.status}`);
        }

        const allowedReplyStates =
          attemptGeneration > 1
            ? new Set([null, "DRAFT", "QUEUED", "FAILED"])
            : new Set([null, "DRAFT", "QUEUED"]);

        if (!allowedReplyStates.has(reply.draftDeliveryState)) {
          throw new Error(
            `REPLY_STATE_INVALID: Cannot authorize reply draft in state ${reply.draftDeliveryState}`,
          );
        }

        // Normalize legacy NULL draftDeliveryState to DRAFT atomically inside tx
        if (reply.draftDeliveryState === null) {
          const initialized = await tx.$executeRaw`
            UPDATE "Reply"
            SET    "draftDeliveryState" = 'DRAFT'::"DeliveryState",
                   "version"            = "version" + 1
            WHERE  "id"                 = ${reply.id}
              AND  "draftDeliveryState" IS NULL
              AND  "version"            = ${reply.version}
          `;
          if (initialized === 0) {
            throw new Error("REPLY_VERSION_CONFLICT");
          }
          targetDeliveryState = "DRAFT";
          targetVersion = reply.version + 1;
        } else {
          targetDeliveryState = reply.draftDeliveryState;
          targetVersion = reply.version;
        }
      }

      // 2. Common Campaign / Lead / Suppression checks
      if (campaignRecord.deletedAt) {
        throw new Error("CAMPAIGN_DELETED");
      }

      if (leadRecord.deletedAt) {
        throw new Error("LEAD_DELETED");
      }

      const recipientEmail = leadRecord.email?.trim().toLowerCase() ?? "";
      if (!recipientEmail || !EMAIL_REGEX.test(recipientEmail)) {
        throw new Error("LEAD_EMAIL_INVALID");
      }

      if (BLOCKED_EMAIL_STATUSES.has(leadRecord.emailStatus)) {
        throw new Error(`LEAD_EMAIL_BLOCKED: Status is ${leadRecord.emailStatus}`);
      }

      if (targetType === "OUTREACH_MESSAGE") {
        if (OUTREACH_TERMINAL_LEAD_STATES.has(leadRecord.leadState)) {
          throw new Error(`LEAD_INELIGIBLE: Lead is in state ${leadRecord.leadState}`);
        }
        if (leadRecord.recommendedAction === "DISQUALIFY") {
          throw new Error("LEAD_INELIGIBLE: Lead recommendedAction is DISQUALIFY");
        }
        const normalizedOutboundEmail = normalizeEmailCandidate(recipientEmail);
        if (!normalizedOutboundEmail) {
          throw new Error("LEAD_EMAIL_INVALID");
        }

        const sendEligibility = evaluateSendTimeEmailEligibility({
          lead: {
            email: normalizedOutboundEmail,
            emailVerified: leadRecord.emailVerified === true,
            emailVerifiedAddress: leadRecord.emailVerifiedAddress ?? null,
            emailVerifiedAt: leadRecord.emailVerifiedAt ?? null,
            emailVerificationProvider:
              leadRecord.emailVerificationProvider ?? null,
            emailValidationStatus:
              leadRecord.emailValidationStatus ?? "UNKNOWN",
            emailCatchAll: leadRecord.emailCatchAll,
          },
          catchAllPolicy: campaignRecord.catchAllPolicy,
        });

        if (!sendEligibility.allowed) {
          throw new Error(sendEligibility.reasonCode);
        }
        authorizedUnderUnknownPolicy =
          sendEligibility.reasonCode === "ALLOWED_UNVERIFIED_UNKNOWN";
      } else if (REPLY_BLOCKED_LEAD_STATES.has(leadRecord.leadState)) {
        throw new Error(`LEAD_INELIGIBLE: Lead is in state ${leadRecord.leadState}`);
      }

      const emailDomain = recipientEmail.split("@")[1] ?? "";
      const suppression = await tx.suppression.findFirst({
        where: {
          AND: [
            {
              OR: [
                { orgId: organizationId },
                { userId: campaignRecord.createdById },
              ],
            },
            {
              OR: [
                { email: recipientEmail },
                ...(emailDomain ? [{ domain: emailDomain }] : []),
              ],
            },
          ],
        },
        select: { id: true, reason: true },
      });

      if (suppression) {
        throw new Error(`LEAD_SUPPRESSED: ${suppression.reason}`);
      }

      // 3. Reject duplicate active intent on this target cleanly inside tx
      const existingActive = await tx.sendIntent.findFirst({
        where: {
          ...(targetType === "OUTREACH_MESSAGE"
            ? { outreachMessageId }
            : { replyId }),
          status: { not: "FAILED" },
        },
        select: { id: true, operationId: true, idempotencyKey: true, status: true },
      });

      if (existingActive) {
        if (
          existingActive.operationId === operationId &&
          existingActive.idempotencyKey === idempotencyKey
        ) {
          return {
            intent: existingActive,
            alreadyExisted: true,
          };
        }
        throw new Error(
          `DUPLICATE_ACTIVE_INTENT: Target already has ${existingActive.status} SendIntent ${existingActive.id}`,
        );
      }

      // 4. Mailbox ownership, campaign mailbox policy & provider kill switch
      const mailboxMeta = await tx.senderMailbox.findUnique({
        where: { id: mailboxId },
        select: {
          id: true,
          orgId: true,
          createdById: true,
          emailAddress: true,
          providerType: true,
        },
      });

      if (!mailboxMeta) {
        throw new Error("MAILBOX_NOT_FOUND");
      }

      if (mailboxMeta.orgId && mailboxMeta.orgId !== organizationId) {
        throw new Error("CROSS_ORGANIZATION_MAILBOX_FORBIDDEN");
      }

      if (!mailboxMeta.orgId && mailboxMeta.createdById !== campaignRecord.createdById) {
        throw new Error("CROSS_ORGANIZATION_MAILBOX_FORBIDDEN");
      }

      const configuredMailboxIds = new Set<string>([
        ...(campaignRecord.senderMailboxId ? [campaignRecord.senderMailboxId] : []),
        ...campaignRecord.senderMailboxes.map((m) => m.id),
      ]);

      if (configuredMailboxIds.size > 0 && !configuredMailboxIds.has(mailboxId)) {
        throw new Error("MAILBOX_NOT_AUTHORIZED_FOR_CAMPAIGN");
      }

      const providerKillCheck = isKillSwitchActive({
        organizationId,
        providerName: mailboxMeta.providerType,
        mailboxId,
        campaignId: resolvedCampaignId,
      });
      if (providerKillCheck.blocked) {
        throw new Error(
          `DISPATCH_KILL_SWITCH_ACTIVE:${providerKillCheck.activeScope ?? "PROVIDER"}`,
        );
      }

      // 5. Serialize & enforce Mailbox, Domain (when applicable), and Campaign (outreach-only) quotas
      const txMailboxQuota = await checkMailboxQuota({ mailboxId, tx });
      if (!txMailboxQuota.allowed) {
        throw new Error(`MAILBOX_QUOTA_EXCEEDED: ${txMailboxQuota.reason}`);
      }

      const txDomainQuota = await checkDomainQuota({
        domainId: campaignRecord.senderDomainId,
        emailAddress: mailboxMeta.emailAddress,
        orgId: organizationId,
        tx,
      });
      if (!txDomainQuota.allowed) {
        throw new Error(`DOMAIN_QUOTA_EXCEEDED: ${txDomainQuota.reason}`);
      }

      let txCampaignQuota: Awaited<ReturnType<typeof checkCampaignQuota>> | null = null;
      if (targetType === "OUTREACH_MESSAGE") {
        txCampaignQuota = await checkCampaignQuota({ campaignId: resolvedCampaignId, tx });
        if (!txCampaignQuota.allowed) {
          throw new Error(`CAMPAIGN_QUOTA_EXCEEDED: ${txCampaignQuota.reason}`);
        }
      }

      const scheduledDelayMs = params.scheduledFor
        ? Math.max(0, params.scheduledFor.getTime() - Date.now())
        : 0;
      const reservationTtlMs = Math.max(15 * 60_000, scheduledDelayMs + 15 * 60_000);

      // Create QuotaReservations (RESERVED). SenderMailbox/Domain currentSent are
      // incremented ONLY on CONSUMED settlement — never eagerly here.
      await createQuotaReservation(tx, {
        operationId,
        scope: QuotaScope.MAILBOX,
        scopeId: mailboxId,
        amount: 1,
        windowStart: txMailboxQuota.windowStart,
        ttlMs: reservationTtlMs,
      });

      if (txDomainQuota.applicable && txDomainQuota.scopeId) {
        await createQuotaReservation(tx, {
          operationId,
          scope: QuotaScope.DOMAIN,
          scopeId: txDomainQuota.scopeId,
          amount: 1,
          windowStart: txDomainQuota.windowStart,
          ttlMs: reservationTtlMs,
        });
      }

      if (txCampaignQuota) {
        await createQuotaReservation(tx, {
          operationId,
          scope: QuotaScope.CAMPAIGN,
          scopeId: resolvedCampaignId,
          amount: 1,
          windowStart: txCampaignQuota.windowStart,
          ttlMs: reservationTtlMs,
        });
      }

      // 6. Authoritative target state transition (→ AUTHORIZED)
      const authority: TransitionAuthority = {
        actorType: params.actorType ?? "SYSTEM",
        actorId: params.actorId ?? operationId,
        operationId,
        traceId: params.traceId,
      };

      const targetModel = targetType === "OUTREACH_MESSAGE" ? "OutreachMessage" : "Reply";
      const targetId = targetType === "OUTREACH_MESSAGE" ? outreachMessageId! : replyId!;

      const targetTransition = await transitionState(tx, {
        model: targetModel,
        entityId: targetId,
        expectedState: targetDeliveryState,
        expectedVersion: targetVersion,
        nextState: "AUTHORIZED",
        authority,
      });

      if (!targetTransition.success) {
        throw new Error(`${targetModel.toUpperCase()}_TRANSITION_FAILED: ${targetTransition.reason}`);
      }

      if (targetType === "OUTREACH_MESSAGE" && authorizedUnderUnknownPolicy) {
        await tx.outreachMessage.update({
          where: { id: outreachMessageId! },
          data: {
            enrichmentData: {
              ...existingMessageEnrichmentData,
              sentUnderUnknownPolicy: true,
            } as Prisma.InputJsonValue,
          },
          select: { id: true },
        });
      }

      if (
        targetType === "REPLY" &&
        isNonEmptyString((params as AuthorizeReplySendParams).sentByUserId)
      ) {
        await tx.reply.update({
          where: { id: replyId! },
          data: {
            draftSentBy: (params as AuthorizeReplySendParams).sentByUserId!.trim(),
            draftLastError: null,
          },
          select: { id: true },
        });
      }

      // 7. Create SendIntent (PENDING) + single canonical SEND_INTENT_DISPATCH_REQUESTED outbox event
      const createdIntent = await tx.sendIntent.create({
        data: {
          organizationId,
          operationId,
          leadId: resolvedLeadId,
          campaignId: resolvedCampaignId,
          mailboxId,
          targetType,
          outreachMessageId,
          replyId,
          sequenceStep: resolvedSequenceStep,
          attemptGeneration,
          scheduledFor: params.scheduledFor ?? null,
          idempotencyKey,
          traceId: params.traceId ?? null,
          status: "PENDING",
          provider: mailboxMeta.providerType,
          payloadHash: params.expectedPayloadHash ?? null,
          attemptCount: 0,
          fencingEpoch: 1,
          leaseVersion: 1,
          version: 1,
        },
      });

      await createOutboxEvent(tx, {
        organizationId,
        correlationId: params.correlationId,
        aggregateType: "SendIntent",
        aggregateId: createdIntent.id,
        aggregateVersion: 1,
        eventType: "SEND_INTENT_DISPATCH_REQUESTED",
        idempotencyKey: buildSendIntentDispatchOutboxKey(createdIntent.id, attemptGeneration),
        operationId,
        payload: {
          sendIntentId: createdIntent.id,
          operationId,
          organizationId,
          targetType,
          ...(outreachMessageId ? { outreachMessageId } : {}),
          ...(replyId ? { replyId } : {}),
          leadId: resolvedLeadId,
          campaignId: resolvedCampaignId,
          mailboxId,
          idempotencyKey,
          attemptGeneration,
          ...(params.scheduledFor ? { scheduledFor: params.scheduledFor.toISOString() } : {}),
          ...(params.traceId ? { traceId: params.traceId } : {}),
        },
      });

      return {
        intent: createdIntent,
        alreadyExisted: false,
      };
    });

    logger.info(
      {
        sendIntentId: created.intent.id,
        operationId,
        idempotencyKey,
        targetType,
        organizationId,
        alreadyExisted: created.alreadyExisted,
      },
      "[outbound-auth] Shared authorization committed",
    );

    return {
      success: true,
      sendIntentId: created.intent.id,
      operationId,
      idempotencyKey,
      targetType,
      organizationId,
      ...(created.alreadyExisted ? { alreadyExisted: true } : {}),
    };
  } catch (err: unknown) {
    if (isUniqueConstraintError(err)) {
      const concurrentReplay = await lookupIdempotentIntent({
        operationId,
        idempotencyKey,
        organizationId,
        targetType,
        outreachMessageId,
        replyId,
      });
      if (concurrentReplay) {
        return concurrentReplay;
      }
      return {
        success: false,
        reason: "DUPLICATE_ACTIVE_INTENT: Concurrent authorization won active target lock",
      };
    }

    const message = err instanceof Error ? err.message : String(err);
    logger.warn(
      { operationId, idempotencyKey, targetType, organizationId, err: message },
      "[outbound-auth] Atomic authorization transaction failed — rolled back",
    );
    return {
      success: false,
      reason: message || "AUTHORIZATION_TRANSACTION_FAILED",
    };
  }
}
