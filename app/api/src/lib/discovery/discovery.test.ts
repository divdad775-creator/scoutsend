import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { shutdownAll } from "../../modules/gemini/worker-runtime";
import { redis } from "../ioredis";

import {
  _runStagedDiscoveryCore,
  ProspectDeduplicator,
  deduplicateProspects,
  type DiscoveryRunPersistence,
} from "./discovery.registry";

import {
  buildCanonicalExternalId,
  extractDomainFromUrlOrEmail,
  normaliseLinkedInUrl,
  estimateProspectContactableYield,
  type CostTier,
  type DiscoveryProvider,
  type DiscoveryProviderResult,
  type DiscoveryProspect,
  type DiscoveryQuery,
} from "./types";

import { buildXrayTitleClusters } from "./providers/serp-xray.discovery";
import { buildPDLQuery, normalisePDLPerson } from "./providers/pdl.discovery";
import {
  buildApolloApiSearchUrl,
  sanitizeApolloLastName,
  normalizeApolloApiSearchResponse,
} from "../../modules/gemini/discoveryLib/Apollo.provider";
import {
  extractApolloPersonId,
  verifyEnrichmentBarrier,
  EnrichmentBarrierError,
} from "../../modules/gemini/email-enrichment.agent";
import { buildSerpPersonExternalId } from "../prospect-discovery/serp-people-search";
import {
  CampaignBudgetTracker,
  PROVIDER_COSTS,
  BUDGET_RESERVE_LUA,
  BUDGET_RELEASE_LUA,
  BUDGET_COMMIT_LUA,
  type BudgetRedisClient,
} from "../../modules/leads/enrichment-cost.service";
import { ApiKeyVault, type VaultRedisClient } from "../key-manager";

// ─── Helpers ────────────────────────────────────────────────────────

function makeProspect(overrides: Partial<DiscoveryProspect> = {}): DiscoveryProspect {
  const id = overrides.id ?? `test:${Math.random().toString(36).slice(2, 10)}`;
  const slug = id.replace(/[^a-z0-9]/gi, "");
  return {
    id,
    first_name: `Jane_${slug}`,
    last_name: `Doe_${slug}`,
    email: `jane.doe.${slug}@example.com`,
    title: "CEO",
    organization: {
      name: `Company_${slug}`,
      website_url: `https://${slug}.example.com`,
      primary_domain: `${slug}.example.com`,
    },
    _source: "serp_xray",
    _sourceId: id,
    ...overrides,
  };
}

function makeFakeProvider(config: {
  name: string;
  tier?: CostTier;
  estimatedCostPerProspectCents?: number;
  available?: boolean;
  prospects?: DiscoveryProspect[];
  shouldThrow?: Error;
  onSearch?: (query: DiscoveryQuery) => void;
}): DiscoveryProvider {
  return {
    name: config.name,
    tier: config.tier ?? 1,
    estimatedCostPerProspectCents: config.estimatedCostPerProspectCents ?? 0,
    isAvailable: () => config.available ?? true,
    search: async (query: DiscoveryQuery): Promise<DiscoveryProviderResult> => {
      config.onSearch?.(query);
      if (config.shouldThrow) throw config.shouldThrow;
      const list = (config.prospects ?? []).slice(0, query.limit);
      return {
        provider: config.name,
        tier: config.tier ?? 1,
        prospects: list,
        totalAvailable: (config.prospects ?? []).length,
      };
    },
  };
}

function makeSilentLogger() {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  };
}

const DEFAULT_QUERY: DiscoveryQuery = {
  icpDescription: "B2B SaaS Founders and VPs of Sales",
  targetIndustry: "SaaS",
  targetRegion: "United States",
  limit: 3,
};

// ─── 1. Production _runStagedDiscoveryCore tests ────────────────────

describe("Production _runStagedDiscoveryCore — staged cost-aware execution", () => {
  it("EARLY STOP: skips Tier 3 paid providers (Apollo & PDL) when Tier 1 (SERP) satisfies target limit", async () => {
    let apolloCalled = false;
    let pdlCalled = false;

    const serpXray = makeFakeProvider({
      name: "serp_xray",
      tier: 1,
      prospects: [
        makeProspect({ id: "li:alice", first_name: "Alice", last_name: "One", email: "alice@one.com" }),
        makeProspect({ id: "li:bob", first_name: "Bob", last_name: "Two", email: "bob@two.com" }),
      ],
    });

    const serpSignals = makeFakeProvider({
      name: "serp_signals",
      tier: 1,
      prospects: [
        makeProspect({ id: "li:carol", first_name: "Carol", last_name: "Three", email: "carol@three.com" }),
      ],
    });

    const apollo = makeFakeProvider({
      name: "apollo",
      tier: 3,
      onSearch: () => {
        apolloCalled = true;
      },
      prospects: [makeProspect({ id: "apollo:999" })],
    });

    const pdl = makeFakeProvider({
      name: "pdl",
      tier: 3,
      estimatedCostPerProspectCents: 10,
      onSearch: () => {
        pdlCalled = true;
      },
      prospects: [makeProspect({ id: "pdl:888" })],
    });

    const result = await _runStagedDiscoveryCore(
      { ...DEFAULT_QUERY, limit: 3 },
      {
        providers: [serpXray, serpSignals, apollo, pdl],
        log: makeSilentLogger(),
      },
    );

    assert.equal(result.status, "COMPLETED");
    assert.equal(result.earlyStopped, true);
    assert.equal(result.prospects.length, 3);
    assert.equal(apolloCalled, false, "Apollo should NOT be called when Stage 1 filled the pool");
    assert.equal(pdlCalled, false, "PDL should NOT be called when Stage 1 filled the pool");
    assert.deepEqual(result.skippedProviders, ["apollo", "pdl"]);

    const apolloEntry = result.providerResults.find((r) => r.provider === "apollo");
    const pdlEntry = result.providerResults.find((r) => r.provider === "pdl");
    assert.equal(apolloEntry?.status, "skipped_early_stop");
    assert.equal(pdlEntry?.status, "skipped_early_stop");
  });

  it("SHORTFALL GAP-FILL: queries Stage 2 only for the remaining shortfall after Stage 1", async () => {
    let pdlRequestedLimit = -1;

    const serpXray = makeFakeProvider({
      name: "serp_xray",
      tier: 1,
      prospects: [
        makeProspect({ id: "li:p1", first_name: "P1", last_name: "A", email: "p1@a.com" }),
        makeProspect({ id: "li:p2", first_name: "P2", last_name: "B", email: "p2@b.com" }),
      ],
    });

    // Apollo unavailable (e.g. Free plan 403 quarantined)
    const apollo = makeFakeProvider({
      name: "apollo",
      tier: 3,
      available: false,
    });

    const pdl = makeFakeProvider({
      name: "pdl",
      tier: 3,
      estimatedCostPerProspectCents: 10,
      onSearch: (q) => {
        pdlRequestedLimit = q.limit;
      },
      prospects: [
        makeProspect({ id: "pdl:p3", first_name: "P3", last_name: "C", email: "p3@c.com", _source: "pdl" }),
        makeProspect({ id: "pdl:p4", first_name: "P4", last_name: "D", email: "p4@d.com", _source: "pdl" }),
        makeProspect({ id: "pdl:p5", first_name: "P5", last_name: "E", email: "p5@e.com", _source: "pdl" }),
      ],
    });

    const result = await _runStagedDiscoveryCore(
      { ...DEFAULT_QUERY, limit: 5 },
      {
        providers: [serpXray, apollo, pdl],
        log: makeSilentLogger(),
      },
    );

    assert.equal(pdlRequestedLimit, 3, "PDL must only be asked for the 3-lead shortfall, not all 5");
    assert.equal(result.prospects.length, 5);
    assert.equal(result.totalCreditsUsed, 3);
    assert.equal(result.totalEstimatedCostCents, 30);
  });

  it("BUDGET CAP: caps paid Stage 2 provider limit to what enrichmentBudgetCents can afford", async () => {
    let pdlRequestedLimit = -1;

    const serpXray = makeFakeProvider({
      name: "serp_xray",
      tier: 1,
      prospects: [makeProspect({ id: "li:p1", email: "p1@a.com" })],
    });

    // Budget = 25 cents; PDL costs 10 cents/record -> can only afford 2 records even though shortfall is 9
    const pdl = makeFakeProvider({
      name: "pdl",
      tier: 3,
      estimatedCostPerProspectCents: 10,
      onSearch: (q) => {
        pdlRequestedLimit = q.limit;
      },
      prospects: [
        makeProspect({ id: "pdl:1", email: "1@pdl.com", _source: "pdl" }),
        makeProspect({ id: "pdl:2", email: "2@pdl.com", _source: "pdl" }),
        makeProspect({ id: "pdl:3", email: "3@pdl.com", _source: "pdl" }),
      ],
    });

    const result = await _runStagedDiscoveryCore(
      { ...DEFAULT_QUERY, limit: 10, enrichmentBudgetCents: 25 },
      {
        providers: [serpXray, pdl],
        log: makeSilentLogger(),
      },
    );

    assert.equal(pdlRequestedLimit, 2, "PDL limit must be capped to 2 records (20¢ <= 25¢ budget)");
    assert.equal(result.prospects.length, 3);
    assert.equal(result.totalEstimatedCostCents, 20);
  });

  it("PARTIAL FAILURE: succeeds with status=PARTIAL when one provider fails and another succeeds", async () => {
    const failingApollo = makeFakeProvider({
      name: "apollo",
      tier: 3,
      shouldThrow: new Error("HTTP 403 — Free plan"),
    });

    const workingSerp = makeFakeProvider({
      name: "serp_xray",
      tier: 1,
      prospects: [makeProspect({ id: "li:jane", email: "jane@acme.com" })],
    });

    const recordedRuns: Array<Record<string, unknown>> = [];
    const fakePersistence: DiscoveryRunPersistence = {
      async recordRun(params) {
        recordedRuns.push(params);
      },
    };

    const result = await _runStagedDiscoveryCore(
      { ...DEFAULT_QUERY, limit: 5, campaignId: "camp-123" },
      {
        providers: [workingSerp, failingApollo],
        persistence: fakePersistence,
        log: makeSilentLogger(),
      },
    );

    assert.equal(result.status, "PARTIAL");
    assert.equal(result.prospects.length, 1);
    assert.deepEqual(result.failedProviders, ["apollo"]);
    assert.equal(recordedRuns.length, 1);
    assert.equal(recordedRuns[0].status, "PARTIAL");
  });

  it("TOTAL FAILURE: throws and records FAILED DiscoveryRun when all attempted providers fail", async () => {
    const fail1 = makeFakeProvider({
      name: "serp_xray",
      tier: 1,
      shouldThrow: new Error("Serper 401 unauthorized"),
    });
    const fail2 = makeFakeProvider({
      name: "apollo",
      tier: 3,
      shouldThrow: new Error("Apollo 403 forbidden"),
    });

    const recordedRuns: Array<Record<string, unknown>> = [];
    const fakePersistence: DiscoveryRunPersistence = {
      async recordRun(params) {
        recordedRuns.push(params);
      },
    };

    await assert.rejects(
      () =>
        _runStagedDiscoveryCore(
          { ...DEFAULT_QUERY, campaignId: "camp-fail" },
          {
            providers: [fail1, fail2],
            persistence: fakePersistence,
            log: makeSilentLogger(),
          },
        ),
      /All attempted discovery providers failed: \[serp_xray, apollo\]/,
    );

    assert.equal(recordedRuns.length, 1);
    assert.equal(recordedRuns[0].status, "FAILED");
  });

  it("CONTACTABLE YIELD GATE: does NOT early-stop Stage 2 when Stage 1 meets raw limit with low-yield uncontactable profiles", async () => {
    // Stage 1 returns 5 unique LinkedIn profiles without email or domain (yield ~0.34 each => ~1.7 total yield)
    const lowYieldStage1 = makeFakeProvider({
      name: "serp_xray",
      tier: 1,
      prospects: Array.from({ length: 5 }, (_, i) =>
        makeProspect({
          id: `li:lowyield-${i}`,
          email: undefined,
          linkedin_url: `https://linkedin.com/in/lowyield-${i}`,
          organization: {
            name: `RawCo_${i}`,
            website_url: undefined,
            primary_domain: undefined,
          },
          _confidence: 0.85,
        }),
      ),
    });

    let pdlRequestedShortfall = 0;
    const highYieldPdl = makeFakeProvider({
      name: "pdl",
      tier: 3,
      estimatedCostPerProspectCents: 10,
      onSearch: (q) => {
        pdlRequestedShortfall = q.limit;
      },
      prospects: Array.from({ length: 4 }, (_, i) =>
        makeProspect({
          id: `pdl:verified-${i}`,
          email: `verified.${i}@pdlco-${i}.com`,
          _source: "pdl",
          _confidence: 1.0,
        }),
      ),
    });

    const result = await _runStagedDiscoveryCore(
      {
        ...DEFAULT_QUERY,
        limit: 5,
        targetQualifiedContactable: 5, // Need at least 5 expected contactable leads!
        oversampleMultiplier: 2,       // Allow pool up to 10 candidates
      },
      {
        providers: [lowYieldStage1, highYieldPdl],
        log: makeSilentLogger(),
      },
    );

    assert.equal(result.earlyStopped, false, "Must NOT early-stop when contactable yield is below targetQualifiedContactable");
    assert.ok(pdlRequestedShortfall >= 4, `Expected Stage 2 to request contactable shortfall >= 4, got ${pdlRequestedShortfall}`);
    assert.equal(result.prospects.length, 9);
    assert.ok((result.estimatedContactableYield ?? 0) >= 5.5);
  });
});

// ─── 2. Production ProspectDeduplicator & Canonical ID tests ────────

describe("Production ProspectDeduplicator & buildCanonicalExternalId", () => {
  it("deduplicates same person discovered via SERP X-Ray and Unipile by LinkedIn URL slug", () => {
    const id1 = buildCanonicalExternalId({
      source: "serp_xray",
      linkedinUrl: "https://www.linkedin.com/in/Jane-Doe/",
      firstName: "Jane",
      lastName: "Doe",
      companyName: "Acme Corp",
    });

    const id2 = buildCanonicalExternalId({
      source: "unipile",
      linkedinUrl: "http://linkedin.com/in/jane-doe?trk=public_profile",
      firstName: "Jane",
      lastName: "Doe",
      companyName: "Acme Inc.",
    });

    assert.equal(id1, "li:jane-doe");
    assert.equal(id2, "li:jane-doe");

    const deduped = deduplicateProspects([
      {
        provider: "serp_xray",
        prospects: [
          makeProspect({
            id: id1,
            email: undefined,
            linkedin_url: "https://www.linkedin.com/in/Jane-Doe/",
            _source: "serp_xray",
          }),
        ],
      },
      {
        provider: "unipile",
        prospects: [
          makeProspect({
            id: id2,
            email: undefined,
            linkedin_url: "http://linkedin.com/in/jane-doe",
            _source: "unipile",
          }),
        ],
      },
    ]);

    assert.equal(deduped.length, 1);
    assert.equal(deduped[0]._source, "serp_xray");
  });

  it("buildSerpPersonExternalId generates deterministic collision-free IDs instead of index-based serp-0", () => {
    const a = buildSerpPersonExternalId({
      firstName: "Alice",
      lastName: "Smith",
      companyName: "BetaTech",
      title: "CTO",
      linkedinUrl: null,
    });
    const b = buildSerpPersonExternalId({
      firstName: "Bob",
      lastName: "Jones",
      companyName: "GammaCorp",
      title: "CEO",
      linkedinUrl: null,
    });
    const aRepeat = buildSerpPersonExternalId({
      firstName: "Alice",
      lastName: "Smith",
      companyName: "BetaTech",
      title: "CTO",
      linkedinUrl: null,
    });

    assert.notEqual(a, b, "Different people must never share the same externalId");
    assert.equal(a, aRepeat, "Same person must produce deterministic externalId across runs");
    assert.match(a, /^serp:[a-f0-9]{24}$/);
  });

  it("filters out suppressed emails and suppressed domains during discovery deduplication", () => {
    const deduplicator = new ProspectDeduplicator({
      ...DEFAULT_QUERY,
      suppressedEmails: new Set(["blocked@good.com"]),
      suppressedDomains: new Set(["competitor.com"]),
    });

    const accepted = deduplicator.acceptBatch([
      makeProspect({ id: "li:1", email: "blocked@good.com" }),
      makeProspect({
        id: "li:2",
        email: undefined,
        organization: { name: "Comp", primary_domain: "competitor.com" },
      }),
      makeProspect({
        id: "li:3",
        email: "allowed@good.com",
        organization: { name: "Good", primary_domain: "good.com" },
      }),
    ]);

    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].id, "li:3");
  });
});

// ─── 3. Production extractApolloPersonId foreign-ID guard tests ─────

describe("Production extractApolloPersonId — foreign-ID guard for Apollo bulk_match", () => {
  it("extracts raw Apollo ID for apollo-namespaced and legacy Apollo leads", () => {
    assert.equal(
      extractApolloPersonId({ externalId: "apollo:64f1a2b3c4", source: "apollo" }),
      "64f1a2b3c4",
    );
    assert.equal(
      extractApolloPersonId({ externalId: "64f1a2b3c4", source: "apollo" }),
      "64f1a2b3c4",
    );
    assert.equal(
      extractApolloPersonId({ externalId: "64f1a2b3c4", source: "apollo_search" }),
      "64f1a2b3c4",
    );
  });

  it("returns null for SERP, PDL, LinkedIn, Unipile, and CSV leads so they never hit Apollo bulk_match", () => {
    assert.equal(
      extractApolloPersonId({ externalId: "serp:a1b2c3d4e5", source: "serp_xray" }),
      null,
    );
    assert.equal(
      extractApolloPersonId({ externalId: "serp-0", source: "SERP_XRAY" }),
      null,
    );
    assert.equal(
      extractApolloPersonId({ externalId: "li:janedoe", source: "unipile" }),
      null,
    );
    assert.equal(
      extractApolloPersonId({ externalId: "pdl:qEnOZ5Oh0", source: "pdl" }),
      null,
    );
    assert.equal(
      extractApolloPersonId({ externalId: "custom-row-1", source: "csv_import" }),
      null,
    );
  });
});

// ─── 4. Production CampaignBudgetTracker concurrency & reservation ──

describe("Production CampaignBudgetTracker — synchronous in-flight budget enforcement", () => {
  it("prevents concurrent reservations in a batch from overshooting enrichmentBudgetCents", async () => {
    const ledgerWrites: Array<{ leadId: string; provider: string; costCents?: number }> = [];
    const tracker = new CampaignBudgetTracker(
      {
        campaignId: "camp-budget-1",
        budgetCents: 6, // Only enough for two 3¢ Hunter calls
        initialSpentCents: 0,
      },
      {
        recordCost: async (params) => {
          ledgerWrites.push({
            leadId: params.leadId,
            provider: params.provider,
            costCents: params.costCentsOverride,
          });
        },
      },
    );

    const res1 = tracker.tryReserve("HUNTER"); // 3¢
    const res2 = tracker.tryReserve("HUNTER"); // 3¢
    const res3 = tracker.tryReserve("HUNTER"); // Would reach 9¢ > 6¢ -> blocked!

    assert.equal(res1.allowed, true);
    assert.equal(res2.allowed, true);
    assert.equal(res3.allowed, false, "3rd concurrent Hunter reservation must be rejected synchronously");
    assert.equal(tracker.isExhausted(), true);

    // If res2 misses (404) and releases its 3¢ reservation, a new 3¢ reservation can proceed
    res2.release();
    assert.equal(tracker.isExhausted(), false);
    assert.equal(tracker.remainingCents(), 3);

    const res4 = tracker.tryReserve("HUNTER");
    assert.equal(res4.allowed, true);

    await res1.commit({ leadId: "lead-1", operation: "email_reveal" });
    await res4.commit({ leadId: "lead-4", operation: "email_reveal" });

    assert.equal(tracker.getSpentCents(), 6);
    assert.equal(tracker.getInFlightReservedCents(), 0);
    assert.equal(ledgerWrites.length, 2);
  });

  it("enforces cross-worker distributed budget reservation via atomic Redis eval and tracks Stage 1 discovery costs", async () => {
    // 1. Verify full cost model covers Stage 1 discovery as well as Stage 2 & enrichment
    assert.ok(PROVIDER_COSTS.SERPER > 0, "SERPER search must have non-zero cost");
    assert.ok(PROVIDER_COSTS.SERP_XRAY > 0, "SERP_XRAY must have non-zero cost");
    assert.ok(PROVIDER_COSTS.SERP_SIGNALS > 0, "SERP_SIGNALS must have non-zero cost");
    assert.ok(PROVIDER_COSTS.UNIPILE > 0, "UNIPILE must have non-zero cost");
    assert.ok(PROVIDER_COSTS.APOLLO_SEARCH > 0, "APOLLO_SEARCH must have non-zero cost");
    assert.ok(PROVIDER_COSTS.APOLLO_REVEAL > 0, "APOLLO_REVEAL must have non-zero cost");
    assert.ok(PROVIDER_COSTS.PDL_SEARCH > 0, "PDL_SEARCH must have non-zero cost");
    assert.ok(PROVIDER_COSTS.HUNTER > 0, "HUNTER must have non-zero cost");
    assert.ok(PROVIDER_COSTS.ZEROBOUNCE > 0, "ZEROBOUNCE must have non-zero cost");

    // 2. Shared in-memory Redis Lua evaluator simulating two separate worker processes
    const redisStore = new Map<string, number>();
    const sharedRedis: BudgetRedisClient = {
      async eval(script: string, _numKeys: number, ...args: (string | number)[]) {
        if (script === BUDGET_RESERVE_LUA) {
          const [reservedKey, spentKey, budgetArg, costArg, dbFloorArg] = args;
          const reserved = redisStore.get(String(reservedKey)) ?? 0;
          let spent = redisStore.get(String(spentKey)) ?? 0;
          const dbFloor = Number(dbFloorArg);
          if (dbFloor > spent) {
            spent = dbFloor;
            redisStore.set(String(spentKey), spent);
          }
          const budget = Number(budgetArg);
          const cost = Number(costArg);
          if (spent + reserved + cost > budget) {
            return 0;
          }
          redisStore.set(String(reservedKey), reserved + cost);
          return 1;
        }
        if (script === BUDGET_RELEASE_LUA) {
          const [reservedKey, costArg] = args;
          const reserved = redisStore.get(String(reservedKey)) ?? 0;
          const next = Math.max(0, reserved - Number(costArg));
          redisStore.set(String(reservedKey), next);
          return next;
        }
        if (script === BUDGET_COMMIT_LUA) {
          const [reservedKey, spentKey, costArg] = args;
          const cost = Number(costArg);
          const reserved = redisStore.get(String(reservedKey)) ?? 0;
          redisStore.set(String(reservedKey), Math.max(0, reserved - cost));
          const nextSpent = (redisStore.get(String(spentKey)) ?? 0) + cost;
          redisStore.set(String(spentKey), nextSpent);
          return nextSpent;
        }
        return 0;
      },
    };

    // Two independent worker processes for the same campaign with a 10¢ budget
    const workerA = new CampaignBudgetTracker(
      { campaignId: "camp-dist-1", budgetCents: 10, initialSpentCents: 0 },
      { redisClient: sharedRedis, recordCost: async () => {} },
    );
    const workerB = new CampaignBudgetTracker(
      { campaignId: "camp-dist-1", budgetCents: 10, initialSpentCents: 0 },
      { redisClient: sharedRedis, recordCost: async () => {} },
    );

    const [rA1, rB1, rA2] = await Promise.all([
      workerA.tryReserveDistributed("APOLLO_REVEAL"), // 5¢ -> allowed
      workerB.tryReserveDistributed("APOLLO_REVEAL"), // 5¢ -> allowed (total 10¢)
      workerA.tryReserveDistributed("HUNTER"),        // 3¢ -> would reach 13¢ > 10¢ -> blocked!
    ]);

    assert.equal(rA1.allowed, true);
    assert.equal(rB1.allowed, true);
    assert.equal(rA2.allowed, false, "Cross-worker reservation exceeding shared 10¢ budget must be blocked");

    // Worker B releases its 5¢ reservation -> Worker A can now reserve 3¢ Hunter
    await rB1.release();
    const rA3 = await workerA.tryReserveDistributed("HUNTER");
    assert.equal(rA3.allowed, true);

    await rA1.commit({ leadId: "lead-a1" });
    await rA3.commit({ leadId: "lead-a3" });
    assert.equal(redisStore.get("campaign:budget:spent:camp-dist-1"), 8);
    assert.equal(redisStore.get("campaign:budget:reserved:camp-dist-1"), 0);
  });
});

// ─── 4b. Production Enrichment Barrier tests ─────────────────────────

describe("Production verifyEnrichmentBarrier — prevents generation on failed or empty enrichment", () => {
  it("throws EnrichmentBarrierError(ENRICHMENT_EXECUTION_FAILED) when synchronous enrichment throws", () => {
    assert.throws(
      () =>
        verifyEnrichmentBarrier({
          campaignId: "camp-barrier-1",
          isLinkedInCampaign: false,
          contactableLeadCount: 5,
          enrichmentError: new Error("ZeroBounce timeout"),
        }),
      (err: unknown) =>
        err instanceof EnrichmentBarrierError &&
        err.reasonCode === "ENRICHMENT_EXECUTION_FAILED",
    );
  });

  it("throws EnrichmentBarrierError(ZERO_CONTACTABLE_LEADS) when an email campaign has 0 contactable leads after enrichment", () => {
    assert.throws(
      () =>
        verifyEnrichmentBarrier({
          campaignId: "camp-barrier-2",
          isLinkedInCampaign: false,
          contactableLeadCount: 0,
        }),
      (err: unknown) =>
        err instanceof EnrichmentBarrierError &&
        err.reasonCode === "ZERO_CONTACTABLE_LEADS",
    );
  });

  it("passes when synchronous enrichment succeeds and contactable leads exist", () => {
    assert.doesNotThrow(() =>
      verifyEnrichmentBarrier({
        campaignId: "camp-barrier-3",
        isLinkedInCampaign: false,
        contactableLeadCount: 12,
      }),
    );
  });
});

// ─── 5. Production ApiKeyVault capability vs auth quarantine ────────

describe("Production ApiKeyVault — vendor auth vs capability quarantine sharing", () => {
  function makeInMemoryVaultRedis(): VaultRedisClient {
    const store = new Map<string, string>();
    return {
      async get(key: string) {
        return store.get(key) ?? null;
      },
      async setex(key: string, _seconds: number, value: string) {
        store.set(key, value);
        return "OK";
      },
    };
  }

  it("shares 403 capability quarantine across all search vaults without falsely blocking enrich vaults", async () => {
    const fakeRedis = makeInMemoryVaultRedis();
    const apolloResearchVault = new ApiKeyVault("apollo-research", "APOLLO_API_KEYS", {
      redisClient: fakeRedis,
      rawKeysOverride: "apollo_test_key_12345678",
    });
    const apolloDiscoveryLibVault = new ApiKeyVault("apollo", "APOLLO_API_KEYS", {
      redisClient: fakeRedis,
      rawKeysOverride: "apollo_test_key_12345678",
    });
    const apolloEnrichVault = new ApiKeyVault("apollo-enrich", "APOLLO_API_KEYS", {
      redisClient: fakeRedis,
      rawKeysOverride: "apollo_test_key_12345678",
    });

    // Report 403 (Free plan blocks People Search) on apollo-research
    await apolloResearchVault.reportFailure("apollo_test_key_12345678", 403, "search");

    // Both search vaults immediately see the key as quarantined for search
    assert.equal(await apolloResearchVault.hasAvailableKey("search"), false);
    assert.equal(await apolloDiscoveryLibVault.hasAvailableKey("search"), false);

    // Enrich vault is NOT falsely blocked by a search-capability 403
    assert.equal(await apolloEnrichVault.hasAvailableKey("enrich"), true);

    // A 401 (revoked/invalid key) blocks ALL capabilities for that vendor
    await apolloEnrichVault.reportFailure("apollo_test_key_12345678", 401, "enrich");
    assert.equal(await apolloEnrichVault.hasAvailableKey("enrich"), false);
  });
});

// ─── 6. Production Apollo & PDL adapters and query builders ─────────

describe("Production Apollo, PDL & SERP X-Ray helpers", () => {
  it("buildApolloApiSearchUrl targets /api/v1/mixed_people/api_search with array query parameters", () => {
    const url = buildApolloApiSearchUrl({
      person_titles: ["CEO", "VP Sales"],
      person_locations: ["United States"],
      page: 1,
      per_page: 25,
    });

    assert.ok(url.startsWith("https://api.apollo.io/api/v1/mixed_people/api_search?"));
    assert.ok(url.includes("person_titles%5B%5D=CEO"));
    assert.ok(url.includes("person_titles%5B%5D=VP+Sales"));
    assert.ok(url.includes("page=1"));
  });

  it("sanitizeApolloLastName strips asterisk-obfuscated last names from api_search", () => {
    assert.equal(sanitizeApolloLastName("S***h"), null);
    assert.equal(sanitizeApolloLastName("***"), null);
    assert.equal(sanitizeApolloLastName("Smith"), "Smith");
  });

  it("normalizeApolloApiSearchResponse normalizes top-level total_entries, obfuscated last names, and locked emails across both paths", () => {
    const normalized = normalizeApolloApiSearchResponse(
      {
        total_entries: 120,
        people: [
          {
            id: "apollo-person-1",
            first_name: "Sarah",
            last_name_obfuscated: "Co***n",
            email: "email_not_unlocked@domain.com",
            title: "VP of Sales",
            linkedin_url: "http://www.linkedin.com/in/sarahconnor",
            organization: {
              name: "Cyberdyne Systems",
              website_url: "https://cyberdyne.io",
              primary_domain: "CYBERDYNE.IO",
            },
          },
        ],
      },
      25,
    );

    assert.equal(normalized.totalEntries, 120);
    assert.equal(normalized.totalPages, 5);
    assert.equal(normalized.people.length, 1);
    assert.equal(normalized.people[0].first_name, "Sarah");
    assert.equal(normalized.people[0].last_name, null);
    assert.equal(normalized.people[0].email, null);
    assert.equal(normalized.people[0].organization_name, "Cyberdyne Systems");
    assert.equal(normalized.people[0].organization?.primary_domain, "cyberdyne.io");
  });

  it("normalisePDLPerson produces canonical pdl:<id> prospect with domain and email", () => {
    const prospect = normalisePDLPerson({
      id: "qEnOZ5Oh0poWnQ1luFBfVw_0000",
      first_name: "sean",
      last_name: "thorne",
      work_email: "sean@peopledatalabs.com",
      job_title: "co-founder",
      linkedin_url: "linkedin.com/in/seanthorne",
      job_company_name: "People Data Labs",
      job_company_website: "peopledatalabs.com",
    });

    assert.equal(prospect.id, "pdl:qEnOZ5Oh0poWnQ1luFBfVw_0000");
    assert.equal(prospect.email, "sean@peopledatalabs.com");
    assert.equal(prospect.organization?.primary_domain, "peopledatalabs.com");
    assert.equal(prospect._source, "pdl");
  });

  it("buildPDLQuery & buildXrayTitleClusters extract SQL and title clusters from ICP", () => {
    const sql = buildPDLQuery({
      icpDescription: "Target CEOs and VP of Sales at SaaS companies",
      targetIndustry: "Software",
      targetRegion: "united states",
      limit: 25,
    });

    assert.ok(sql.includes("work_email IS NOT NULL"));
    assert.ok(sql.includes("job_title_levels IN ('cxo', 'vp')"));
    assert.ok(sql.includes("location_country = 'united states'"));

    const clusters = buildXrayTitleClusters("Target CEOs and VP of Sales at B2B companies");
    assert.ok(clusters.length >= 2);
  });

  it("normaliseLinkedInUrl and extractDomainFromUrlOrEmail handle protocol/query edge cases", () => {
    assert.equal(
      normaliseLinkedInUrl("https://www.linkedin.com/in/JohnDoe/?trk=123"),
      "linkedin.com/in/johndoe",
    );
    assert.equal(
      extractDomainFromUrlOrEmail("https://www.acme.io/about", undefined),
      "acme.io",
    );
  });
});

after(async () => {
  await shutdownAll().catch(() => {});
  redis.disconnect();
});
