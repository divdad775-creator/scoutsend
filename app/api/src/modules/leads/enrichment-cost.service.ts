import { prisma } from "../../lib/prisma";
import { logger } from "../../lib/logger";
import { redis as defaultRedisClient } from "../../lib/ioredis";

// ─── Provider cost table (cents per call) ───────────────────────────────────
// These are approximate per-call costs covering BOTH discovery and enrichment.
export const PROVIDER_COSTS: Record<string, number> = {
  APOLLO: 5,            // ~$0.05 per reveal
  APOLLO_REVEAL: 5,
  APOLLO_SEARCH: 1,     // ~$0.01 amortized per search page/call
  HUNTER: 3,            // ~$0.03 per lookup
  ZEROBOUNCE: 2,        // ~$0.02 per verification
  PDL: 10,              // ~$0.10 per enrichment
  PDL_SEARCH: 10,       // ~$0.10 per returned search record
  CRUNCHBASE: 1,        // ~$0.01 amortized per query
  PROXYCURL: 5,         // ~$0.05 per profile (deprecated)
  APIFY_LINKEDIN: 3,    // ~$0.03 per scrape
  HARVESTAPI: 3,        // ~$0.03 per scrape
  SERPER: 1,            // ~$0.01 per Serper query batch
  SERP_XRAY: 1,         // ~$0.01 per SERP LinkedIn X-Ray query
  SERP_SIGNALS: 1,      // ~$0.01 per SERP Signal query
  UNIPILE: 1,           // ~$0.01 amortized per Unipile LinkedIn search
  WEBSITE_DIRECT: 0,
  WEBSITE_PATTERN: 0,
  PATTERN: 0,           // local — no cost
  PATTERN_FALLBACK: 0,
};

export function getProviderCostCents(provider: string): number {
  return PROVIDER_COSTS[provider.toUpperCase()] ?? 0;
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Record a single enrichment cost event.
 *
 * Safe to call fire-and-forget — logs errors but never throws.
 */
export async function recordEnrichmentCost(params: {
  leadId: string;
  campaignId: string;
  provider: string;
  operation: string;
  costCentsOverride?: number;
}): Promise<void> {
  const costCents =
    typeof params.costCentsOverride === "number"
      ? params.costCentsOverride
      : getProviderCostCents(params.provider);

  if (costCents <= 0) return; // don't clutter the ledger with free calls

  try {
    await prisma.enrichmentCostLedger.create({
      data: {
        leadId: params.leadId,
        campaignId: params.campaignId,
        provider: params.provider.toUpperCase(),
        operation: params.operation,
        costCents,
      },
    });

    logger.debug(
      { ...params, costCents },
      "[enrichment-cost] recorded",
    );
  } catch (err) {
    // Best-effort — cost tracking must never block enrichment
    logger.warn(
      { ...params, costCents, err },
      "[enrichment-cost] failed to record cost (non-fatal)",
    );
  }
}

/**
 * Total enrichment spend for a campaign, in cents.
 */
export async function getCampaignEnrichmentSpend(
  campaignId: string,
): Promise<number> {
  const result = await prisma.enrichmentCostLedger.aggregate({
    where: { campaignId },
    _sum: { costCents: true },
  });

  return result._sum.costCents ?? 0;
}

/**
 * Check whether a campaign has exhausted its enrichment budget.
 *
 * Returns `false` if no budget is set (unlimited enrichment).
 */
export async function isCampaignBudgetExhausted(
  campaignId: string,
): Promise<boolean> {
  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { enrichmentBudgetCents: true },
  });

  if (
    campaign?.enrichmentBudgetCents == null ||
    campaign.enrichmentBudgetCents <= 0
  ) {
    return false; // no budget set → unlimited
  }

  const spent = await getCampaignEnrichmentSpend(campaignId);
  const exhausted = spent >= campaign.enrichmentBudgetCents;

  if (exhausted) {
    logger.info(
      { campaignId, spent, budget: campaign.enrichmentBudgetCents },
      "[enrichment-cost] campaign budget exhausted — paid providers will be skipped",
    );
  }

  return exhausted;
}

// ─── In-Flight & Cross-Worker Campaign Budget Tracker ───────────────────────

export interface BudgetReservation {
  readonly allowed: boolean;
  readonly costCents: number;
  /** Refund the reserved amount if the provider call was not billable (e.g. 404 / network error). */
  release(): void | Promise<void>;
  /** Commit the reservation and optionally persist a ledger row for a specific lead. */
  commit(params?: { leadId?: string; operation?: string }): Promise<void>;
}

/**
 * Minimal Redis interface for atomic cross-worker budget reservations.
 */
export interface BudgetRedisClient {
  eval(
    script: string,
    numKeys: number,
    ...args: (string | number)[]
  ): Promise<unknown>;
}

export interface CampaignBudgetTrackerDeps {
  recordCost?: typeof recordEnrichmentCost;
  redisClient?: BudgetRedisClient | null;
}

const BUDGET_TTL_SECONDS = 3600;

/**
 * Atomic Lua script for cross-worker campaign budget reservation:
 * KEYS[1] = campaign:budget:reserved:<campaignId>
 * KEYS[2] = campaign:budget:spent:<campaignId>
 * ARGV[1] = budgetCents
 * ARGV[2] = costCents
 * ARGV[3] = dbSpentFloorCents
 * ARGV[4] = ttlSeconds
 * Returns 1 if reserved, 0 if budget would be exceeded.
 */
export const BUDGET_RESERVE_LUA = `
local reserved = tonumber(redis.call('GET', KEYS[1]) or '0')
local spent = tonumber(redis.call('GET', KEYS[2]) or '0')
local dbFloor = tonumber(ARGV[3])
if dbFloor > spent then
  spent = dbFloor
  redis.call('SET', KEYS[2], tostring(spent), 'EX', tonumber(ARGV[4]))
end
local budget = tonumber(ARGV[1])
local cost = tonumber(ARGV[2])
if (spent + reserved + cost) > budget then
  return 0
end
redis.call('INCRBY', KEYS[1], cost)
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[4]))
return 1
`;

export const BUDGET_RELEASE_LUA = `
local reserved = tonumber(redis.call('GET', KEYS[1]) or '0')
local cost = tonumber(ARGV[1])
local nextVal = math.max(0, reserved - cost)
redis.call('SET', KEYS[1], tostring(nextVal), 'EX', tonumber(ARGV[2]))
return nextVal
`;

export const BUDGET_COMMIT_LUA = `
local reserved = tonumber(redis.call('GET', KEYS[1]) or '0')
local cost = tonumber(ARGV[1])
local nextReserved = math.max(0, reserved - cost)
redis.call('SET', KEYS[1], tostring(nextReserved), 'EX', tonumber(ARGV[2]))
local nextSpent = redis.call('INCRBY', KEYS[2], cost)
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[2]))
return nextSpent
`;

/**
 * Campaign budget tracker supporting both:
 * 1. Synchronous intra-process in-flight reservation (`tryReserve`)
 * 2. Distributed cross-worker atomic Redis reservation (`tryReserveDistributed`)
 *
 * Prevents concurrent discovery and enrichment workers — even across separate
 * worker processes — from overshooting `campaign.enrichmentBudgetCents`.
 */
export class CampaignBudgetTracker {
  readonly campaignId: string;
  readonly budgetCents: number | null;
  private spentCents: number;
  private inFlightReservedCents = 0;
  private readonly recordCostFn: typeof recordEnrichmentCost;
  private readonly redisClient: BudgetRedisClient | null;

  constructor(
    params: {
      campaignId: string;
      budgetCents: number | null | undefined;
      initialSpentCents?: number;
    },
    deps?: CampaignBudgetTrackerDeps,
  ) {
    this.campaignId = params.campaignId;
    this.budgetCents =
      params.budgetCents != null && params.budgetCents > 0
        ? params.budgetCents
        : null;
    this.spentCents = Math.max(0, params.initialSpentCents ?? 0);
    this.recordCostFn = deps?.recordCost ?? recordEnrichmentCost;
    this.redisClient =
      deps?.redisClient !== undefined ? deps.redisClient : defaultRedisClient;
  }

  static async forCampaign(
    campaignId: string,
    deps?: CampaignBudgetTrackerDeps,
  ): Promise<CampaignBudgetTracker> {
    const [campaign, initialSpentCents] = await Promise.all([
      prisma.campaign.findUnique({
        where: { id: campaignId },
        select: { enrichmentBudgetCents: true },
      }),
      getCampaignEnrichmentSpend(campaignId),
    ]);

    return new CampaignBudgetTracker(
      {
        campaignId,
        budgetCents: campaign?.enrichmentBudgetCents ?? null,
        initialSpentCents,
      },
      deps,
    );
  }

  hasLimit(): boolean {
    return this.budgetCents !== null;
  }

  getSpentCents(): number {
    return this.spentCents;
  }

  getInFlightReservedCents(): number {
    return this.inFlightReservedCents;
  }

  totalCommittedAndReservedCents(): number {
    return this.spentCents + this.inFlightReservedCents;
  }

  remainingCents(): number | null {
    if (this.budgetCents === null) return null;
    return Math.max(0, this.budgetCents - this.totalCommittedAndReservedCents());
  }

  isExhausted(): boolean {
    if (this.budgetCents === null) return false;
    return this.totalCommittedAndReservedCents() >= this.budgetCents;
  }

  canAfford(providerOrCost: string | number): boolean {
    const costCents =
      typeof providerOrCost === "number"
        ? providerOrCost
        : getProviderCostCents(providerOrCost);
    if (costCents <= 0 || this.budgetCents === null) return true;
    return this.totalCommittedAndReservedCents() + costCents <= this.budgetCents;
  }

  tryReserve(provider: string, overrideCostCents?: number): BudgetReservation {
    const costCents =
      typeof overrideCostCents === "number"
        ? Math.max(0, overrideCostCents)
        : getProviderCostCents(provider);

    if (!this.canAfford(costCents)) {
      return {
        allowed: false,
        costCents: 0,
        release: () => {},
        commit: async () => {},
      };
    }

    this.inFlightReservedCents += costCents;
    let settled = false;

    return {
      allowed: true,
      costCents,
      release: () => {
        if (settled) return;
        settled = true;
        this.inFlightReservedCents = Math.max(
          0,
          this.inFlightReservedCents - costCents,
        );
      },
      commit: async (params?: { leadId?: string; operation?: string }) => {
        if (settled) return;
        settled = true;
        this.inFlightReservedCents = Math.max(
          0,
          this.inFlightReservedCents - costCents,
        );
        this.spentCents += costCents;

        if (params?.leadId && costCents > 0) {
          await this.recordCostFn({
            leadId: params.leadId,
            campaignId: this.campaignId,
            provider: provider.toUpperCase(),
            operation: params.operation ?? "enrichment",
            costCentsOverride: costCents,
          });
        }
      },
    };
  }

  /**
   * Distributed cross-worker reservation backed by an atomic Redis Lua script,
   * falling back to local `tryReserve` only if Redis is unavailable.
   */
  async tryReserveDistributed(
    provider: string,
    overrideCostCents?: number,
  ): Promise<BudgetReservation> {
    const costCents =
      typeof overrideCostCents === "number"
        ? Math.max(0, overrideCostCents)
        : getProviderCostCents(provider);

    if (costCents <= 0 || this.budgetCents === null) {
      return this.tryReserve(provider, costCents);
    }

    if (!this.redisClient) {
      return this.tryReserve(provider, costCents);
    }

    const reservedKey = `campaign:budget:reserved:${this.campaignId}`;
    const spentKey = `campaign:budget:spent:${this.campaignId}`;

    let allowedInRedis = false;
    try {
      const res = await this.redisClient.eval(
        BUDGET_RESERVE_LUA,
        2,
        reservedKey,
        spentKey,
        this.budgetCents,
        costCents,
        this.spentCents,
        BUDGET_TTL_SECONDS,
      );
      allowedInRedis = Number(res) === 1;
    } catch {
      // Fallback to local reservation if Redis eval fails
      return this.tryReserve(provider, costCents);
    }

    if (!allowedInRedis) {
      return {
        allowed: false,
        costCents: 0,
        release: () => {},
        commit: async () => {},
      };
    }

    this.inFlightReservedCents += costCents;
    let settled = false;

    return {
      allowed: true,
      costCents,
      release: async () => {
        if (settled) return;
        settled = true;
        this.inFlightReservedCents = Math.max(
          0,
          this.inFlightReservedCents - costCents,
        );
        try {
          await this.redisClient?.eval(
            BUDGET_RELEASE_LUA,
            1,
            reservedKey,
            costCents,
            BUDGET_TTL_SECONDS,
          );
        } catch {
          // non-fatal
        }
      },
      commit: async (params?: { leadId?: string; operation?: string }) => {
        if (settled) return;
        settled = true;
        this.inFlightReservedCents = Math.max(
          0,
          this.inFlightReservedCents - costCents,
        );
        this.spentCents += costCents;

        try {
          const nextSpent = await this.redisClient?.eval(
            BUDGET_COMMIT_LUA,
            2,
            reservedKey,
            spentKey,
            costCents,
            BUDGET_TTL_SECONDS,
          );
          if (typeof nextSpent === "number" && nextSpent > this.spentCents) {
            this.spentCents = nextSpent;
          }
        } catch {
          // non-fatal
        }

        if (params?.leadId && costCents > 0) {
          await this.recordCostFn({
            leadId: params.leadId,
            campaignId: this.campaignId,
            provider: provider.toUpperCase(),
            operation: params.operation ?? "enrichment",
            costCentsOverride: costCents,
          });
        }
      },
    };
  }
}
