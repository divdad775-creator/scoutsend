import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import {
  createOutreachMessageSchema,
  editOutreachMessageSchema,
  getOutreachMessagesQuerySchema,
} from "./message.schema";
import { sendQueue } from "../gemini/campaign.queue";
import { NotFoundError, ConflictError } from "../../lib/errors";
import { createLearningEvent } from "../learning/learning.service";
import { LEARNING_EVENT_TYPES, LEARNING_OUTCOMES } from "../../lib/constants";
import { logger } from "../../lib/logger";
import { CacheService } from "../../lib/cache";
import {
  auditMessage as auditMessageService,
  checkUnsubscribeFooterPresent,
} from "../../lib/compliance/compliance.service";
import {
  authorizeAndCreateSendIntent,
  buildSendIdempotencyKey,
  checkMailboxQuota,
  sweepOutboxEvents,
} from "../../lib/send";
import { transitionState } from "../../lib/state/transition-state";

const DEFAULT_UNSUBSCRIBE_FOOTER =
  "You received this email because you match our ideal customer profile. To unsubscribe, reply with 'unsubscribe'.";

function campaignAccessFilter(
  userId: string,
  orgId?: string | null
): Prisma.CampaignWhereInput {
  if (orgId) return { OR: [{ createdById: userId }, { orgId }] };
  return { createdById: userId };
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractLeadCountry(leadEd: Record<string, unknown>): string | null {
  if (typeof leadEd.country === "string" && leadEd.country.trim().length > 0) {
    return leadEd.country.trim();
  }
  if (typeof leadEd.countryCode === "string" && leadEd.countryCode.trim().length > 0) {
    return leadEd.countryCode.trim();
  }
  return null;
}

async function evaluateMessageComplianceForOperator(
  db: Pick<typeof prisma, "brandSettings" | "consentRecord">,
  params: {
    subject: string;
    body: string;
    existingEnrichmentData: unknown;
    leadEmail: string | null;
    leadEnrichmentData: unknown;
    campaignCreatedById: string;
    autoAppendFooterIfMissing: boolean;
  },
): Promise<{
  finalBody: string;
  complianceStatus: "PASSED" | "WARNED" | "BLOCKED";
  enrichmentData: Prisma.InputJsonValue;
  blockingViolations: string[];
}> {
  const [brandSettings, consentRecord] = await Promise.all([
    db.brandSettings.findUnique({
      where: { userId: params.campaignCreatedById },
      select: { unsubscribeText: true },
    }),
    params.leadEmail
      ? db.consentRecord.findFirst({
          where: { email: params.leadEmail, revokedAt: null },
          select: { basis: true },
        })
      : Promise.resolve(null),
  ]);

  const unsubscribeFooter =
    brandSettings?.unsubscribeText?.trim() || DEFAULT_UNSUBSCRIBE_FOOTER;

  const finalBody =
    params.autoAppendFooterIfMissing &&
    checkUnsubscribeFooterPresent(params.body, unsubscribeFooter) !== null
      ? `${params.body.trimEnd()}\n\n${unsubscribeFooter}`
      : params.body;

  const leadEd = isPlainObject(params.leadEnrichmentData) ? params.leadEnrichmentData : {};
  const leadCountry = extractLeadCountry(leadEd);
  const consentBasis =
    (consentRecord?.basis as string | undefined) ??
    (typeof leadEd.consentBasis === "string" ? leadEd.consentBasis : null);

  const audit = auditMessageService(
    params.subject,
    finalBody,
    leadCountry,
    consentBasis,
    unsubscribeFooter,
  );

  const blockingViolations = audit.violations
    .filter((v) => v.severity === "block")
    .map((v) => (v.detail !== undefined ? `${v.code}:${v.detail}` : v.code));
  const warningViolations = audit.violations
    .filter((v) => v.severity === "warn")
    .map((v) => (v.detail !== undefined ? `${v.code}:${v.detail}` : v.code));

  const existingEd = isPlainObject(params.existingEnrichmentData)
    ? { ...params.existingEnrichmentData }
    : {};

  if (blockingViolations.length > 0) {
    existingEd.complianceViolations = blockingViolations;
    existingEd.complianceBlockedAt = new Date().toISOString();
  } else {
    delete existingEd.complianceViolations;
    delete existingEd.complianceBlockedAt;
  }

  if (warningViolations.length > 0) {
    existingEd.complianceWarnings = warningViolations;
  } else {
    delete existingEd.complianceWarnings;
  }
  existingEd.compliancePolicyVersion = audit.policyVersion;

  const complianceStatus = audit.blocked
    ? "BLOCKED"
    : warningViolations.length > 0
      ? "WARNED"
      : "PASSED";

  return {
    finalBody,
    complianceStatus,
    enrichmentData: existingEd as Prisma.InputJsonValue,
    blockingViolations,
  };
}

async function enqueueSendBatchForCampaign(campaignId: string): Promise<void> {
  const jobId = `send-batch-${campaignId}`;
  const existingJob = await sendQueue.getJob(jobId);
  if (existingJob) {
    const state = await existingJob.getState().catch(() => "unknown");
    if (state === "completed" || state === "failed") {
      await existingJob.remove().catch(() => null);
    } else {
      return;
    }
  }
  await sendQueue.add(
    "send-batch",
    { campaignId },
    {
      jobId,
      priority: 1,
      removeOnComplete: { age: 300 },
      removeOnFail: { age: 3600 },
    },
  );
}

const outreachMessageInclude = {
  lead: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      companyName: true,
      campaignId: true,
    },
  },
  approvedBy: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
    },
  },
} satisfies Prisma.OutreachMessageInclude;

const outreachMessageSelect = {
  id: true,
  subject: true,
  body: true,
  originalSubject: true,
  originalBody: true,
  diffVector: true,
  subjectVariant: true,
  approvalStatus: true,
  deliveryState: true,
  version: true,
  spamRiskScore: true,
  personalizationScore: true,
  leadingSignal: true,
  claimToken: true,
  claimVersion: true,
  claimExpiresAt: true,
  channel: true,
  externalMessageId: true,
  isFollowUp: true,
  followUpStep: true,
  parentMessageId: true,
  clicks: true,
  retryCount: true,
  lastError: true,
  nextRetryAt: true,
  payloadHash: true,
  complianceStatus: true,
  approvedById: true,
  leadId: true,
  sentAt: true,
  deliveredAt: true,
  openedAt: true,
  repliedAt: true,
  scheduledAt: true,
  generationConfidence: true,
  enrichmentData: true,
  createdAt: true,
  updatedAt: true,
  ...outreachMessageInclude,
} satisfies Prisma.OutreachMessageSelect;

export async function createOutreachMessage(
  data: z.infer<typeof createOutreachMessageSchema>
) {
  const lead = await prisma.lead.findUnique({
    where: { id: data.leadId },
    select: { id: true },
  });

  if (!lead) throw new NotFoundError("Lead");

  return prisma.outreachMessage.create({
    data,
    select: outreachMessageSelect,
  });
}

export async function getOutreachMessages(
  query: z.infer<typeof getOutreachMessagesQuerySchema>,
  userId: string,
  orgId?: string | null
) {
  const { leadId, campaignId, approvalStatus, deliveryState, page, limit } = query;
  const skip = (page - 1) * limit;
  const orderBy = { createdAt: "desc" as const };

  const where: Prisma.OutreachMessageWhereInput = {
    lead: {
      campaign: campaignAccessFilter(userId, orgId),
      deletedAt: null,
      ...(leadId && { id: leadId }),
      ...(campaignId && { campaignId }),
    },
    ...(approvalStatus && { approvalStatus }),
    ...(deliveryState && { deliveryState }),
  };

  const [total, pageIds] = await Promise.all([
    prisma.outreachMessage.count({ where }),
    prisma.outreachMessage.findMany({ where, select: { id: true }, orderBy, skip, take: limit }),
  ]);

  if (pageIds.length === 0) {
    return { data: [], meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  const messages = await prisma.outreachMessage.findMany({
    where: { id: { in: pageIds.map((m: { id: string }) => m.id) } },
    orderBy,
    select: {
      ...outreachMessageSelect,
      _count: { select: { replies: true } },
    },
  });

  return {
    data: messages,
    meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
}

export async function getOutreachMessageById(id: string, userId: string, orgId?: string | null) {
  return prisma.outreachMessage.findFirst({
    where: {
      id,
      lead: { campaign: campaignAccessFilter(userId, orgId) },
    },
    include: {
      ...outreachMessageInclude,
      replies: { orderBy: { createdAt: "desc" } },
    },
  });
}

export async function editOutreachMessage(
  id: string,
  data: z.infer<typeof editOutreachMessageSchema>,
  userId: string,
  orgId?: string | null
) {
  const existing = await prisma.outreachMessage.findFirst({
    where: {
      id,
      lead: { campaign: campaignAccessFilter(userId, orgId) },
    },
    select: {
      id: true,
      subject: true,
      body: true,
      originalSubject: true,
      originalBody: true,
      approvalStatus: true,
      enrichmentData: true,
      lead: {
        select: {
          email: true,
          enrichmentData: true,
          campaign: {
            select: { createdById: true },
          },
        },
      },
    },
  });

  if (!existing) throw new NotFoundError("Message");
  if (existing.approvalStatus === "APPROVED") {
    throw new ConflictError("Cannot edit an approved message");
  }

  const nextSubject = data.subject ?? existing.subject;
  const nextBody = data.body ?? existing.body;

  const compliance = await evaluateMessageComplianceForOperator(prisma, {
    subject: nextSubject,
    body: nextBody,
    existingEnrichmentData: existing.enrichmentData,
    leadEmail: existing.lead.email,
    leadEnrichmentData: existing.lead.enrichmentData,
    campaignCreatedById: existing.lead.campaign.createdById,
    autoAppendFooterIfMissing: false,
  });

  const updated = await prisma.outreachMessage.updateMany({
    where: {
      id,
      approvalStatus: { not: "APPROVED" },
      lead: { campaign: campaignAccessFilter(userId, orgId) },
    },
    data: {
      ...(data.subject && { subject: data.subject }),
      ...(data.body && { body: data.body }),
      originalSubject: existing.originalSubject ?? existing.subject,
      originalBody: existing.originalBody ?? existing.body,
      diffVector: buildDiffVector(existing, data),
      complianceStatus: compliance.complianceStatus,
      enrichmentData: compliance.enrichmentData,
    },
  });

  if (updated.count === 0) {
    throw new ConflictError("Message was approved concurrently, edit rejected");
  }

  return prisma.outreachMessage.findUniqueOrThrow({
    where: { id },
    select: outreachMessageSelect,
  });
}

export async function approveOutreachMessage(id: string, approverId: string, orgId?: string | null) {
  const result = await prisma.$transaction(async (tx) => {
    const existing = await tx.outreachMessage.findFirst({
      where: {
        id,
        lead: { campaign: campaignAccessFilter(approverId, orgId) },
      },
      select: {
        id: true,
        approvalStatus: true,
        subject: true,
        body: true,
        originalSubject: true,
        originalBody: true,
        spamRiskScore: true,
        personalizationScore: true,
        enrichmentData: true,
        lead: {
          select: {
            email: true,
            enrichmentData: true,
            campaignId: true,
            campaign: {
              select: {
                id: true,
                status: true,
                createdById: true,
                icpDescription: true,
                targetIndustry: true,
                targetRegion: true,
                orgId: true,
              },
            },
          },
        },
      },
    });

    if (!existing) throw new NotFoundError("Message");
    if (existing.approvalStatus !== "PENDING") {
      throw new ConflictError(`Message is already ${existing.approvalStatus.toLowerCase()}`);
    }

    const compliance = await evaluateMessageComplianceForOperator(tx, {
      subject: existing.subject,
      body: existing.body,
      existingEnrichmentData: existing.enrichmentData,
      leadEmail: existing.lead.email,
      leadEnrichmentData: existing.lead.enrichmentData,
      campaignCreatedById: existing.lead.campaign.createdById,
      autoAppendFooterIfMissing: true,
    });

    if (compliance.complianceStatus === "BLOCKED") {
      throw new ConflictError(
        `Message cannot be approved due to compliance violations: ${compliance.blockingViolations.join(", ")}`,
      );
    }

    const updated = await tx.outreachMessage.updateMany({
      where: { id, approvalStatus: "PENDING" },
      data: {
        body: compliance.finalBody,
        approvalStatus: "APPROVED",
        approvedById: approverId,
        deliveryState: "QUEUED",
        complianceStatus: compliance.complianceStatus,
        enrichmentData: compliance.enrichmentData,
      },
    });

    if (updated.count === 0) {
      throw new ConflictError("Message was already processed by a concurrent request");
    }

    const message = await tx.outreachMessage.findUniqueOrThrow({
      where: { id },
      select: outreachMessageSelect,
    });

    const campaignId = existing.lead?.campaignId ?? message.lead.campaignId;

    if (campaignId) {
      // Only transition REVIEW or PAUSED campaigns to QUEUED; preserve SENDING and COMPLETED
      // so active or completed follow-up campaigns do not regress to QUEUED.
      await tx.campaign.updateMany({
        where: {
          id: campaignId,
          status: { in: ["REVIEW", "PAUSED"] },
        },
        data: {
          status: "QUEUED",
          version: { increment: 1 },
        },
      });
    }

    // Determine whether a human edited the body/subject before approving
    const wasEdited =
      (existing.originalSubject != null && existing.originalSubject !== existing.subject) ||
      (existing.originalBody != null && existing.originalBody !== existing.body);

    const diff: {
      subject?: { from: string; to: string };
      body?: { from: string; to: string };
    } = {};
    if (wasEdited) {
      if (existing.originalSubject && existing.originalSubject !== existing.subject) {
        diff.subject = { from: existing.originalSubject, to: existing.subject };
      }
      if (existing.originalBody && existing.originalBody !== existing.body) {
        diff.body = { from: existing.originalBody, to: existing.body };
      }
    }

    return { message, campaignId, wasEdited, diff, existing };
  });

  // Fire-and-forget: capture learning event for the closed-loop self-tuning system
  createLearningEvent({
    eventType: result.wasEdited
      ? LEARNING_EVENT_TYPES.HUMAN_EDITED
      : LEARNING_EVENT_TYPES.HUMAN_APPROVED,
    originalOutput: JSON.stringify({
      subject: result.existing.originalSubject ?? result.existing.subject,
      body: result.existing.originalBody ?? result.existing.body,
    }),
    modifiedOutput: JSON.stringify({
      subject: result.existing.subject,
      body: result.existing.body,
    }),
    diffVector: result.wasEdited ? result.diff : undefined,
    outcome: result.wasEdited
      ? LEARNING_OUTCOMES.EDITED_AND_APPROVED
      : LEARNING_OUTCOMES.APPROVED,
    outreachMessageId: id,
    orgId: result.existing.lead?.campaign?.orgId ?? undefined,
    campaignId: result.existing.lead?.campaignId ?? undefined,
    userId: approverId,
    metadata: {
      resolvedBy: approverId,
      wasEdited: result.wasEdited,
      spamRiskScore: result.existing.spamRiskScore ?? undefined,
      personalizationScore: result.existing.personalizationScore ?? undefined,
      icpDescription: result.existing.lead?.campaign?.icpDescription,
      targetIndustry: result.existing.lead?.campaign?.targetIndustry ?? undefined,
      targetRegion: result.existing.lead?.campaign?.targetRegion ?? undefined,
    },
  }).catch((err) =>
    logger.warn({ err, messageId: id }, "[message.service] Non-fatal: LearningEvent capture failed")
  );

  if (result.campaignId) {
    await enqueueSendBatchForCampaign(result.campaignId).catch((err) =>
      logger.warn({ err, campaignId: result.campaignId }, "[message.service] Failed to enqueue send-batch on sendQueue"),
    );
  }

  if (result.campaignId) {
    await Promise.all([
      CacheService.invalidateVersioned(`version:campaigns:${approverId}`),
      CacheService.invalidateVersioned(`version:campaign:${result.campaignId}`),
    ]).catch(() => null);
  }

  return result.message;
}

export async function rejectOutreachMessage(id: string, approverId: string, orgId?: string | null) {
  const existing = await prisma.outreachMessage.findFirst({
    where: {
      id,
      lead: { campaign: campaignAccessFilter(approverId, orgId) },
    },
    select: {
      id: true,
      subject: true,
      body: true,
      approvalStatus: true,
    },
  });

  if (!existing) throw new NotFoundError("Message");
  if (existing.approvalStatus !== "PENDING") {
    throw new ConflictError(`Message is already ${existing.approvalStatus.toLowerCase()}`);
  }

  const updated = await prisma.outreachMessage.updateMany({
    where: { id, approvalStatus: "PENDING" },
    data: {
      approvalStatus: "REJECTED",
      approvedById: approverId,
    },
  });

  if (updated.count === 0) {
    throw new ConflictError("Message was already processed by a concurrent request");
  }

  // Fire-and-forget: capture rejection for self-tuning
  createLearningEvent({
    eventType: LEARNING_EVENT_TYPES.HUMAN_REJECTED,
    originalOutput: JSON.stringify({ subject: existing.subject, body: existing.body }),
    modifiedOutput: "",
    outcome: LEARNING_OUTCOMES.DISMISSED,
    outreachMessageId: id,
    userId: approverId,
    metadata: { rejectedBy: approverId },
  }).catch((err) =>
    logger.warn({ err, messageId: id }, "[message.service] Non-fatal: LearningEvent capture failed")
  );

  const message = await prisma.outreachMessage.findUniqueOrThrow({
    where: { id },
    select: outreachMessageSelect,
  });

  if (message.lead.campaignId) {
    await Promise.all([
      CacheService.invalidateVersioned(`version:campaigns:${approverId}`),
      CacheService.invalidateVersioned(`version:campaign:${message.lead.campaignId}`),
    ]).catch(() => null);
  }

  return message;
}

export async function getChartStats(campaignId: string, days: number) {
  const since = new Date();
  since.setUTCDate(since.getUTCDate() - days);
  since.setUTCHours(0, 0, 0, 0);

  type ChartRow = { day: Date; sent: number; opens: number; replies: number };

  const rows = (await prisma.$queryRaw(
    Prisma.sql`
    SELECT
      DATE(COALESCE(m."sentAt", m."openedAt", m."repliedAt")) AS day,
      COUNT(*) FILTER (WHERE m."sentAt"    >= ${since})::int AS sent,
      COUNT(*) FILTER (WHERE m."openedAt"  >= ${since})::int AS opens,
      COUNT(*) FILTER (WHERE m."repliedAt" >= ${since})::int AS replies
    FROM "OutreachMessage" m
    INNER JOIN "Lead" l ON l."id" = m."leadId"
    WHERE l."campaignId" = ${campaignId}
      AND (
        m."sentAt"    >= ${since} OR
        m."openedAt"  >= ${since} OR
        m."repliedAt" >= ${since}
      )
    GROUP BY DATE(COALESCE(m."sentAt", m."openedAt", m."repliedAt"))
    ORDER BY day ASC
  `
  )) as ChartRow[];

  type BucketValue = { day: string; sent: number; opens: number; replies: number };
  const buckets: Map<string, BucketValue> = new Map();

  for (let i = days - 1; i >= 0; i--) {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - i);
    d.setUTCHours(0, 0, 0, 0);
    const key = d.toISOString().slice(0, 10);
    buckets.set(key, {
      day: d.toLocaleDateString("en-US", {
        timeZone: "UTC",
        weekday: "short",
        month: "short",
        day: "numeric",
      }),
      sent: 0,
      opens: 0,
      replies: 0,
    });
  }

  for (const row of rows) {
    const key = new Date(row.day).toISOString().slice(0, 10);
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.sent = row.sent;
      bucket.opens = row.opens;
      bucket.replies = row.replies;
    }
  }

  return Array.from(buckets.values());
}

function buildDiffVector(
  original: { subject: string; body: string },
  updated: { subject?: string; body?: string }
): Record<string, { from: string; to: string }> {
  const diff: Record<string, { from: string; to: string }> = {};

  if (updated.subject && updated.subject !== original.subject) {
    diff.subject = { from: original.subject, to: updated.subject };
  }
  if (updated.body && updated.body !== original.body) {
    diff.body = { from: original.body, to: updated.body };
  }

  return diff;
}

export interface BatchActionResult {
  succeeded: string[];
  failed: Array<{ id: string; reason: string }>;
}

export async function batchApproveMessages(
  campaignId: string,
  messageIds: string[],
  approverId: string,
  orgId?: string | null
): Promise<BatchActionResult> {
  const messages = await prisma.outreachMessage.findMany({
    where: {
      id: { in: messageIds },
      approvalStatus: "PENDING",
      lead: { campaignId, campaign: campaignAccessFilter(approverId, orgId) },
    },
    select: { id: true },
  });

  const ownedIds = new Set(messages.map((m) => m.id));

  const results = await Promise.allSettled(
    messageIds.map((id) => {
      if (!ownedIds.has(id)) {
        return Promise.reject(new Error("Not found or not pending"));
      }
      return approveOutreachMessage(id, approverId, orgId);
    })
  );

  const succeeded: string[] = [];
  const failed: Array<{ id: string; reason: string }> = [];

  results.forEach((r, i) => {
    if (r.status === "fulfilled") {
      succeeded.push(messageIds[i]);
    } else {
      failed.push({
        id: messageIds[i],
        reason: r.reason instanceof Error ? r.reason.message : "Unknown error",
      });
    }
  });

  return { succeeded, failed };
}

export async function sendOutreachMessage(id: string, userId: string, orgId?: string | null) {
  const message = await prisma.outreachMessage.findFirst({
    where: {
      id,
      approvalStatus: "APPROVED",
      deliveryState: { in: ["QUEUED", "FAILED"] },
      lead: { campaign: campaignAccessFilter(userId, orgId) },
    },
    include: {
      lead: {
        select: {
          id: true,
          email: true,
          enrichmentData: true,
          firstName: true,
          companyName: true,
          website: true,
          campaign: {
            include: {
              senderMailbox: true,
              senderMailboxes: true,
              createdBy: { select: { id: true } },
            },
          },
        },
      },
    },
  });

  if (!message) throw new NotFoundError("Message");

  const campaign = message.lead.campaign;
  if (!campaign.orgId) {
    throw new ConflictError("Campaign is missing required organization context");
  }

  const email = message.lead.email;
  if (!email || !EMAIL_REGEX.test(email)) {
    throw new ConflictError("Lead has no valid email address");
  }

  // Build deduplicated candidate mailbox pool (assigned mailbox -> M:N pool -> legacy senderMailbox)
  const candidateMailboxesMap = new Map<string, NonNullable<typeof campaign.senderMailbox>>();
  for (const mb of [
    ...campaign.senderMailboxes,
    ...(campaign.senderMailbox ? [campaign.senderMailbox] : []),
  ]) {
    if (mb && !candidateMailboxesMap.has(mb.id)) {
      candidateMailboxesMap.set(mb.id, mb);
    }
  }
  const candidateMailboxes = Array.from(candidateMailboxesMap.values());
  if (message.senderMailboxId && candidateMailboxesMap.has(message.senderMailboxId)) {
    const preferred = candidateMailboxesMap.get(message.senderMailboxId)!;
    candidateMailboxes.sort((a, b) => (a.id === preferred.id ? -1 : b.id === preferred.id ? 1 : 0));
  }

  if (candidateMailboxes.length === 0) {
    throw new ConflictError("No sender mailbox configured for this campaign");
  }

  let chosenMailbox: NonNullable<typeof campaign.senderMailbox> | null = null;
  for (const mb of candidateMailboxes) {
    if (mb.health === "BLOCKED") continue;
    const quota = await prisma.$transaction((tx) =>
      checkMailboxQuota({ mailboxId: mb.id, tx }),
    );
    if (quota.allowed) {
      chosenMailbox = mb;
      break;
    }
  }

  if (!chosenMailbox) {
    const anyHealthy = candidateMailboxes.some((mb) => mb.health !== "BLOCKED");
    throw new ConflictError(
      anyHealthy
        ? "Daily send limit reached for all configured sender mailboxes"
        : "Sender mailbox is blocked — message cannot be sent",
    );
  }

  // Ensure compliance is audited and clean before authorizing send
  const compliance = await evaluateMessageComplianceForOperator(prisma, {
    subject: message.subject,
    body: message.body,
    existingEnrichmentData: message.enrichmentData,
    leadEmail: message.lead.email,
    leadEnrichmentData: message.lead.enrichmentData,
    campaignCreatedById: campaign.createdBy.id,
    autoAppendFooterIfMissing: true,
  });

  if (compliance.complianceStatus === "BLOCKED") {
    throw new ConflictError(
      `Message is blocked by compliance gate: ${compliance.blockingViolations.join(", ")}`,
    );
  }

  let currentVersion = message.version;
  if (
    compliance.finalBody !== message.body ||
    compliance.complianceStatus !== message.complianceStatus
  ) {
    await prisma.outreachMessage.update({
      where: { id: message.id },
      data: {
        body: compliance.finalBody,
        complianceStatus: compliance.complianceStatus,
        enrichmentData: compliance.enrichmentData,
      },
    });
  }

  if (message.deliveryState === "FAILED") {
    const resetRes = await transitionState(prisma, {
      model: "OutreachMessage",
      entityId: message.id,
      expectedState: "FAILED",
      expectedVersion: currentVersion,
      nextState: "QUEUED",
      authority: {
        actorType: "OPERATOR",
        actorId: userId,
      },
    });
    if (!resetRes.success) {
      throw new ConflictError("Message state changed concurrently; please refresh and retry");
    }
    currentVersion = resetRes.newVersion;
  }

  if (campaign.status === "REVIEW" || campaign.status === "PAUSED") {
    await prisma.campaign.updateMany({
      where: { id: campaign.id, status: { in: ["REVIEW", "PAUSED"] } },
      data: { status: "QUEUED", version: { increment: 1 } },
    });
  }

  const priorAttempts = await prisma.sendIntent.count({
    where: {
      outreachMessageId: message.id,
      targetType: "OUTREACH_MESSAGE",
    },
  });
  const attemptGeneration = priorAttempts + 1;
  const sequenceStep = message.followUpStep ?? 1;
  const idempotencyKey = buildSendIdempotencyKey(
    message.lead.id,
    sequenceStep,
    `${message.id}:v${currentVersion}:g${attemptGeneration}`,
  );
  const operationId = `op:manual:${message.id}:g${attemptGeneration}`;

  let authResult;
  try {
    authResult = await authorizeAndCreateSendIntent({
      operationId,
      organizationId: campaign.orgId,
      targetType: "OUTREACH_MESSAGE",
      outreachMessageId: message.id,
      leadId: message.lead.id,
      campaignId: campaign.id,
      mailboxId: chosenMailbox.id,
      sequenceStep,
      idempotencyKey,
      attemptGeneration,
      expectedMessageVersion: currentVersion,
      allowCompletedCampaign: campaign.status === "COMPLETED",
      actorType: "OPERATOR",
      actorId: userId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConflictError(`Send authorization rejected: ${msg}`);
  }

  if (!authResult.success) {
    throw new ConflictError(`Send authorization rejected: ${authResult.reason}`);
  }

  await sweepOutboxEvents().catch((err) =>
    logger.warn({ err, messageId: id }, "[message.service] Non-fatal: immediate outbox relay sweep failed; maintenance sweeper will retry"),
  );

  return prisma.outreachMessage.findUniqueOrThrow({
    where: { id },
    select: outreachMessageSelect,
  });
}

export async function batchRejectMessages(
  campaignId: string,
  messageIds: string[],
  approverId: string,
  orgId?: string | null
): Promise<BatchActionResult> {
  const messages = await prisma.outreachMessage.findMany({
    where: {
      id: { in: messageIds },
      approvalStatus: "PENDING",
      lead: { campaignId, campaign: campaignAccessFilter(approverId, orgId) },
    },
    select: { id: true },
  });

  const ownedIds = new Set(messages.map((m) => m.id));

  const results = await Promise.allSettled(
    messageIds.map((id) => {
      if (!ownedIds.has(id)) {
        return Promise.reject(new Error("Not found or not pending"));
      }
      return rejectOutreachMessage(id, approverId, orgId);
    })
  );

  const succeeded: string[] = [];
  const failed: Array<{ id: string; reason: string }> = [];

  results.forEach((r, i) => {
    if (r.status === "fulfilled") {
      succeeded.push(messageIds[i]);
    } else {
      failed.push({
        id: messageIds[i],
        reason: r.reason instanceof Error ? r.reason.message : "Unknown error",
      });
    }
  });

  return { succeeded, failed };
}

export async function getStatusCounts(
  campaignId: string,
  userId: string,
  orgId?: string | null
): Promise<{ PENDING: number; APPROVED: number; REJECTED: number }> {
  const groups = await prisma.outreachMessage.groupBy({
    by: ["approvalStatus"],
    where: {
      lead: {
        campaignId,
        deletedAt: null,
        campaign: campaignAccessFilter(userId, orgId),
      },
    },
    _count: { approvalStatus: true },
  });

  const result = { PENDING: 0, APPROVED: 0, REJECTED: 0 };
  for (const g of groups) {
    if (g.approvalStatus === "PENDING" || g.approvalStatus === "APPROVED" || g.approvalStatus === "REJECTED") {
      result[g.approvalStatus] = g._count.approvalStatus;
    }
  }
  return result;
}