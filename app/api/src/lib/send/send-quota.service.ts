/**
 * Send Quota & Ledger Service (Phase 2 Unified Contract)
 *
 * Single source of truth for outbound quota reservation and settlement across
 * Mailbox, Domain, and Campaign scopes using `QuotaReservation`.
 *
 * Invariants:
 *  - All quota checks serialize under `SELECT ... FOR UPDATE` inside `tx`.
 *  - Timezone-aware daily windows lazily reset stale `currentSent` counts via
 *    `mostRecentLocalMidnightUtc(entity.timezone, now)`.
 *  - Effective daily capacity honors configured `dailyLimit`, warmup ramp,
 *    domain/mailbox health multipliers, and absolute safety ceilings.
 *  - `(currentUsed + activeReserved + amount) <= effectiveLimit` is enforced.
 *  - `SenderMailbox.currentSent` is incremented ONLY upon `CONSUMED` settlement,
 *    never optimistically at reservation/authorization time.
 */

import { prisma } from "../prisma";
import { logger } from "../logger";
import { mostRecentLocalMidnightUtc } from "../daily-quota";
import { transitionState } from "../state/transition-state";
import type { TransitionAuthority } from "../state/transition-state";
import type { Prisma } from "@prisma/client";
import { QuotaScope, QuotaReservationStatus } from "@prisma/client";

const DEFAULT_RESERVATION_TTL_MS = 15 * 60_000;
const WARMUP_DAYS = 28;
const MIN_WARMUP_SEND = 5;
const WARMUP_BOUNCE_HOLD = 0.03;
const WARMUP_COMPLAINT_HOLD = 0.001;
const BOUNCE_PENALTY_DAYS_PER_EXCESS = 7;
const COMPLAINT_PENALTY_DAYS_PER_EXCESS = 7;

export interface QuotaCheckResult {
  allowed: boolean;
  applicable?: boolean;
  scope: QuotaScope;
  scopeId: string;
  limit: number;
  currentUsed: number;
  activeReserved: number;
  windowStart?: Date;
  warmupLimit?: number;
  healthMultiplier?: number;
  reason?: string;
}

export interface EffectiveLimitInput {
  dailyLimit: number;
  warmupEnabled: boolean;
  warmupStartedAt?: Date | null;
  createdAt: Date;
  bounceRate: number;
  complaintRate: number;
  health: string;
  absoluteMax?: number;
  now?: Date;
}

export interface EffectiveLimitOutput {
  effectiveLimit: number;
  warmupLimit: number;
  healthMultiplier: number;
  canSend: boolean;
}

/**
 * Compute deterministic daily sending cap factoring health, warmup ramp,
 * configured limit, and hard ceiling.
 */
export function computeEffectiveDailyLimit(input: EffectiveLimitInput): EffectiveLimitOutput {
  if (input.health === "BLOCKED" || input.health === "DEGRADED") {
    return {
      effectiveLimit: 0,
      warmupLimit: 0,
      healthMultiplier: 0,
      canSend: false,
    };
  }

  const now = input.now ?? new Date();
  const configuredDailyLimit = Math.max(0, input.dailyLimit);
  const absMax = input.absoluteMax ?? Math.max(
    1,
    parseInt(process.env.SEND_ABSOLUTE_MAX_PER_MAILBOX ?? "500", 10) || 500,
  );
  const cappedDailyLimit = Math.min(configuredDailyLimit, absMax);

  const healthMultiplier = input.health === "WARNING" ? 0.5 : 1.0;

  if (!input.warmupEnabled) {
    const effectiveLimit = Math.floor(cappedDailyLimit * healthMultiplier);
    return {
      effectiveLimit,
      warmupLimit: cappedDailyLimit,
      healthMultiplier,
      canSend: effectiveLimit > 0,
    };
  }

  const rampOrigin = input.warmupStartedAt ?? input.createdAt;
  const ageMs = now.getTime() - new Date(rampOrigin).getTime();
  const ageDays = Math.max(0, ageMs / (1000 * 60 * 60 * 24));

  let warmupLimit: number;
  if (ageDays >= WARMUP_DAYS) {
    warmupLimit = cappedDailyLimit;
  } else {
    const bounceExcess = Math.max(0, input.bounceRate / WARMUP_BOUNCE_HOLD - 1);
    const complaintExcess = Math.max(0, input.complaintRate / WARMUP_COMPLAINT_HOLD - 1);
    const penaltyDays =
      bounceExcess * BOUNCE_PENALTY_DAYS_PER_EXCESS +
      complaintExcess * COMPLAINT_PENALTY_DAYS_PER_EXCESS;
    const effectiveAgeDays = Math.max(0, ageDays - penaltyDays);

    const progress = Math.sqrt(effectiveAgeDays / WARMUP_DAYS);
    const rawCalculated = Math.floor(
      MIN_WARMUP_SEND + Math.max(0, cappedDailyLimit - MIN_WARMUP_SEND) * progress,
    );
    warmupLimit = Math.max(0, Math.min(rawCalculated, cappedDailyLimit));
  }

  const effectiveLimit = Math.floor(Math.min(warmupLimit, cappedDailyLimit) * healthMultiplier);

  return {
    effectiveLimit,
    warmupLimit,
    healthMultiplier,
    canSend: effectiveLimit > 0,
  };
}

/**
 * Get start of current UTC daily window (preserved for existing callers/tests).
 */
export function getDailyWindowStart(date: Date = new Date()): Date {
  const d = new Date(date);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

/**
 * Get start of the entity's current local day in UTC for timezone-aware quota checks.
 */
export function getQuotaWindowStart(timezone?: string | null, date: Date = new Date()): Date {
  return mostRecentLocalMidnightUtc(timezone?.trim() || "UTC", date);
}

/**
 * Check if mailbox has capacity to reserve 1 quota unit under FOR UPDATE lock.
 * Performs timezone-aware lazy reset if `lastResetAt < localMidnightUtc`.
 */
export async function checkMailboxQuota(params: {
  mailboxId: string;
  tx: Prisma.TransactionClient;
  now?: Date;
}): Promise<QuotaCheckResult> {
  const client = params.tx;
  const now = params.now ?? new Date();

  await client.$queryRaw`SELECT "id" FROM "SenderMailbox" WHERE "id" = ${params.mailboxId} FOR UPDATE`;

  const mailbox = await client.senderMailbox.findUnique({
    where: { id: params.mailboxId },
    select: {
      id: true,
      dailyLimit: true,
      currentSent: true,
      lastResetAt: true,
      timezone: true,
      health: true,
      warmupEnabled: true,
      warmupStartedAt: true,
      createdAt: true,
      bounceRate: true,
      complaintRate: true,
    },
  });

  if (!mailbox) {
    return {
      allowed: false,
      scope: QuotaScope.MAILBOX,
      scopeId: params.mailboxId,
      limit: 0,
      currentUsed: 0,
      activeReserved: 0,
      reason: "Mailbox not found",
    };
  }

  const windowStart = getQuotaWindowStart(mailbox.timezone, now);

  // Timezone-aware lazy reset of stale currentSent before evaluating capacity
  let currentUsed = mailbox.currentSent;
  if (mailbox.lastResetAt < windowStart) {
    await client.senderMailbox.update({
      where: { id: mailbox.id },
      data: { currentSent: 0, lastResetAt: now },
      select: { id: true },
    });
    currentUsed = 0;
  }

  const limitEval = computeEffectiveDailyLimit({
    dailyLimit: mailbox.dailyLimit,
    warmupEnabled: mailbox.warmupEnabled,
    warmupStartedAt: mailbox.warmupStartedAt,
    createdAt: mailbox.createdAt,
    bounceRate: mailbox.bounceRate,
    complaintRate: mailbox.complaintRate,
    health: mailbox.health,
    now,
  });

  if (mailbox.health === "BLOCKED" || mailbox.health === "DEGRADED") {
    return {
      allowed: false,
      scope: QuotaScope.MAILBOX,
      scopeId: params.mailboxId,
      limit: limitEval.effectiveLimit,
      currentUsed,
      activeReserved: 0,
      windowStart,
      warmupLimit: limitEval.warmupLimit,
      healthMultiplier: limitEval.healthMultiplier,
      reason: `Mailbox health is ${mailbox.health}`,
    };
  }

  const activeReservations = await client.quotaReservation.aggregate({
    where: {
      scope: QuotaScope.MAILBOX,
      scopeId: params.mailboxId,
      status: QuotaReservationStatus.RESERVED,
      expiresAt: { gt: now },
      windowStart: { gte: windowStart },
    },
    _sum: { amount: true },
  });

  const activeReserved = activeReservations._sum.amount ?? 0;
  const totalAllocated = currentUsed + activeReserved;

  if (totalAllocated >= limitEval.effectiveLimit) {
    return {
      allowed: false,
      scope: QuotaScope.MAILBOX,
      scopeId: params.mailboxId,
      limit: limitEval.effectiveLimit,
      currentUsed,
      activeReserved,
      windowStart,
      warmupLimit: limitEval.warmupLimit,
      healthMultiplier: limitEval.healthMultiplier,
      reason: `Mailbox daily limit reached (${totalAllocated}/${limitEval.effectiveLimit})`,
    };
  }

  return {
    allowed: true,
    scope: QuotaScope.MAILBOX,
    scopeId: params.mailboxId,
    limit: limitEval.effectiveLimit,
    currentUsed,
    activeReserved,
    windowStart,
    warmupLimit: limitEval.warmupLimit,
    healthMultiplier: limitEval.healthMultiplier,
  };
}

/**
 * Check if sending domain has capacity to reserve 1 quota unit when a
 * matching SenderDomain record applies.
 */
export async function checkDomainQuota(params: {
  domainId?: string | null;
  emailAddress?: string | null;
  orgId?: string | null;
  tx: Prisma.TransactionClient;
  now?: Date;
}): Promise<QuotaCheckResult> {
  const client = params.tx;
  const now = params.now ?? new Date();

  let targetDomainId = params.domainId ?? null;
  if (!targetDomainId && params.emailAddress && params.emailAddress.includes("@")) {
    const domainName = params.emailAddress.split("@")[1]?.trim().toLowerCase();
    if (domainName) {
      const found = await client.senderDomain.findUnique({
        where: { domain: domainName },
        select: { id: true },
      });
      targetDomainId = found?.id ?? null;
    }
  }

  if (!targetDomainId) {
    return {
      allowed: true,
      applicable: false,
      scope: QuotaScope.DOMAIN,
      scopeId: "",
      limit: 0,
      currentUsed: 0,
      activeReserved: 0,
    };
  }

  await client.$queryRaw`SELECT "id" FROM "SenderDomain" WHERE "id" = ${targetDomainId} FOR UPDATE`;

  const domain = await client.senderDomain.findUnique({
    where: { id: targetDomainId },
    select: {
      id: true,
      orgId: true,
      dailyLimit: true,
      currentSent: true,
      lastResetAt: true,
      timezone: true,
      health: true,
      warmupEnabled: true,
      warmupStartedAt: true,
      createdAt: true,
      bounceRate: true,
      complaintRate: true,
    },
  });

  if (!domain) {
    return {
      allowed: false,
      applicable: true,
      scope: QuotaScope.DOMAIN,
      scopeId: targetDomainId,
      limit: 0,
      currentUsed: 0,
      activeReserved: 0,
      reason: "Sender domain not found",
    };
  }

  if (params.orgId && domain.orgId && domain.orgId !== params.orgId) {
    return {
      allowed: false,
      applicable: true,
      scope: QuotaScope.DOMAIN,
      scopeId: domain.id,
      limit: 0,
      currentUsed: domain.currentSent,
      activeReserved: 0,
      reason: "CROSS_ORGANIZATION_DOMAIN_FORBIDDEN",
    };
  }

  const windowStart = getQuotaWindowStart(domain.timezone, now);

  let currentUsed = domain.currentSent;
  if (domain.lastResetAt < windowStart) {
    await client.senderDomain.update({
      where: { id: domain.id },
      data: { currentSent: 0, lastResetAt: now },
      select: { id: true },
    });
    currentUsed = 0;
  }

  const limitEval = computeEffectiveDailyLimit({
    dailyLimit: domain.dailyLimit,
    warmupEnabled: domain.warmupEnabled,
    warmupStartedAt: domain.warmupStartedAt,
    createdAt: domain.createdAt,
    bounceRate: domain.bounceRate,
    complaintRate: domain.complaintRate,
    health: domain.health,
    now,
  });

  if (domain.health === "BLOCKED" || domain.health === "DEGRADED") {
    return {
      allowed: false,
      applicable: true,
      scope: QuotaScope.DOMAIN,
      scopeId: domain.id,
      limit: limitEval.effectiveLimit,
      currentUsed,
      activeReserved: 0,
      windowStart,
      warmupLimit: limitEval.warmupLimit,
      healthMultiplier: limitEval.healthMultiplier,
      reason: `Domain health is ${domain.health}`,
    };
  }

  const activeReservations = await client.quotaReservation.aggregate({
    where: {
      scope: QuotaScope.DOMAIN,
      scopeId: domain.id,
      status: QuotaReservationStatus.RESERVED,
      expiresAt: { gt: now },
      windowStart: { gte: windowStart },
    },
    _sum: { amount: true },
  });

  const activeReserved = activeReservations._sum.amount ?? 0;
  const totalAllocated = currentUsed + activeReserved;

  if (totalAllocated >= limitEval.effectiveLimit) {
    return {
      allowed: false,
      applicable: true,
      scope: QuotaScope.DOMAIN,
      scopeId: domain.id,
      limit: limitEval.effectiveLimit,
      currentUsed,
      activeReserved,
      windowStart,
      warmupLimit: limitEval.warmupLimit,
      healthMultiplier: limitEval.healthMultiplier,
      reason: `Domain daily limit reached (${totalAllocated}/${limitEval.effectiveLimit})`,
    };
  }

  return {
    allowed: true,
    applicable: true,
    scope: QuotaScope.DOMAIN,
    scopeId: domain.id,
    limit: limitEval.effectiveLimit,
    currentUsed,
    activeReserved,
    windowStart,
    warmupLimit: limitEval.warmupLimit,
    healthMultiplier: limitEval.healthMultiplier,
  };
}

/**
 * Check if campaign has capacity to reserve 1 cold-outreach quota unit.
 */
export async function checkCampaignQuota(params: {
  campaignId: string;
  tx: Prisma.TransactionClient;
  now?: Date;
}): Promise<QuotaCheckResult> {
  const client = params.tx;
  const now = params.now ?? new Date();

  await client.$queryRaw`SELECT "id" FROM "Campaign" WHERE "id" = ${params.campaignId} FOR UPDATE`;

  const campaign = await client.campaign.findUnique({
    where: { id: params.campaignId },
    select: { id: true, dailySendLimit: true, status: true, timezone: true },
  });

  if (!campaign) {
    return {
      allowed: false,
      scope: QuotaScope.CAMPAIGN,
      scopeId: params.campaignId,
      limit: 0,
      currentUsed: 0,
      activeReserved: 0,
      reason: "Campaign not found",
    };
  }

  const windowStart = getQuotaWindowStart(campaign.timezone, now);

  const activeReservations = await client.quotaReservation.aggregate({
    where: {
      scope: QuotaScope.CAMPAIGN,
      scopeId: params.campaignId,
      status: QuotaReservationStatus.RESERVED,
      expiresAt: { gt: now },
      windowStart: { gte: windowStart },
    },
    _sum: { amount: true },
  });

  const activeReserved = activeReservations._sum.amount ?? 0;

  const consumedReservations = await client.quotaReservation.aggregate({
    where: {
      scope: QuotaScope.CAMPAIGN,
      scopeId: params.campaignId,
      status: QuotaReservationStatus.CONSUMED,
      windowStart: { gte: windowStart },
    },
    _sum: { amount: true },
  });

  const currentUsed = consumedReservations._sum.amount ?? 0;
  const totalAllocated = currentUsed + activeReserved;

  if (totalAllocated >= campaign.dailySendLimit) {
    return {
      allowed: false,
      scope: QuotaScope.CAMPAIGN,
      scopeId: params.campaignId,
      limit: campaign.dailySendLimit,
      currentUsed,
      activeReserved,
      windowStart,
      reason: `Campaign daily send limit reached (${totalAllocated}/${campaign.dailySendLimit})`,
    };
  }

  return {
    allowed: true,
    scope: QuotaScope.CAMPAIGN,
    scopeId: params.campaignId,
    limit: campaign.dailySendLimit,
    currentUsed,
    activeReserved,
    windowStart,
  };
}

/**
 * Create a QuotaReservation record inside a transaction.
 */
export async function createQuotaReservation(
  tx: Prisma.TransactionClient,
  params: {
    operationId: string;
    scope: QuotaScope;
    scopeId: string;
    amount?: number;
    ttlMs?: number;
    windowStart?: Date;
  },
) {
  const {
    operationId,
    scope,
    scopeId,
    amount = 1,
    ttlMs = DEFAULT_RESERVATION_TTL_MS,
    windowStart = getDailyWindowStart(new Date()),
  } = params;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs);

  return await tx.quotaReservation.create({
    data: {
      operationId,
      scope,
      scopeId,
      amount,
      status: QuotaReservationStatus.RESERVED,
      windowStart,
      expiresAt,
      version: 1,
    },
  });
}

async function applyQuotaSettlement(
  tx: Prisma.TransactionClient,
  operationId: string,
  targetStatus: "CONSUMED" | "RELEASED",
  workerId: string,
): Promise<{ settledCount: number; alreadySettled: boolean }> {
  const reservations = await tx.quotaReservation.findMany({
    where: { operationId },
    select: { id: true, scope: true, scopeId: true, amount: true, status: true, version: true },
  });

  if (reservations.length === 0) {
    return { settledCount: 0, alreadySettled: false };
  }

  const alreadySettled = reservations.every((r) => r.status === targetStatus);
  if (alreadySettled) {
    return { settledCount: reservations.length, alreadySettled: true };
  }

  let settledCount = 0;

  for (const res of reservations) {
    if (res.status === targetStatus) continue;

    if (res.status !== QuotaReservationStatus.RESERVED) {
      logger.warn(
        { reservationId: res.id, currentStatus: res.status, targetStatus },
        "[quota-settlement] Skipping settlement for non-RESERVED status",
      );
      continue;
    }

    const authority: TransitionAuthority = {
      actorType: workerId ? "WORKER" : "SYSTEM",
      actorId: operationId,
      workerId,
      operationId,
    };

    const result = await transitionState(tx, {
      model: "QuotaReservation",
      entityId: res.id,
      expectedState: "RESERVED",
      expectedVersion: res.version,
      nextState: targetStatus,
      authority,
    });

    if (result.success) {
      settledCount++;

      if (targetStatus === "CONSUMED" && res.scope === QuotaScope.MAILBOX) {
        await tx.senderMailbox.update({
          where: { id: res.scopeId },
          data: {
            currentSent: { increment: res.amount },
            totalSent: { increment: res.amount },
          },
          select: { id: true },
        });
      }

      if (targetStatus === "CONSUMED" && res.scope === QuotaScope.DOMAIN) {
        await tx.senderDomain.update({
          where: { id: res.scopeId },
          data: {
            currentSent: { increment: res.amount },
            totalSent: { increment: res.amount },
          },
          select: { id: true },
        });
      }
    }
  }

  logger.info(
    { operationId, targetStatus, settledCount },
    "[quota-settlement] Settled reservations",
  );

  return { settledCount, alreadySettled: false };
}

/**
 * Settle all QuotaReservation records for an operationId.
 * Idempotently transitions RESERVED → CONSUMED or RESERVED → RELEASED.
 * Accepts an optional parent TransactionClient to participate atomically.
 */
export async function settleQuotaReservation(params: {
  operationId: string;
  targetStatus: "CONSUMED" | "RELEASED";
  workerId?: string;
  tx?: Prisma.TransactionClient;
}): Promise<{ settledCount: number; alreadySettled: boolean }> {
  const { operationId, targetStatus, workerId = "SYSTEM", tx } = params;

  if (tx) {
    return applyQuotaSettlement(tx, operationId, targetStatus, workerId);
  }

  return await prisma.$transaction((innerTx) =>
    applyQuotaSettlement(innerTx, operationId, targetStatus, workerId),
  );
}
