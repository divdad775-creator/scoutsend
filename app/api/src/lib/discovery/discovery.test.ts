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
  buildLeadEmailUpdatePreservingVerification,
  mergeDiscoveryEnrichmentData,
  qualifyProviderSourceId,
  serializeDiscoveryProvenance,
} from "./provenance";

import {
  rankDiscoveryProspects,
  selectRankedDiscoveryCandidates,
} from "./ranking";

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
import { buildPDLQuery, extractTitleSQL, normalisePDLPerson } from "./providers/pdl.discovery";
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
        targetContactableYield: 5, // Need at least 5 expected contactable leads!
        oversampleMultiplier: 2,       // Allow pool up to 10 candidates
      },
      {
        providers: [lowYieldStage1, highYieldPdl],
        log: makeSilentLogger(),
      },
    );

    assert.equal(result.earlyStopped, false, "Must NOT early-stop when contactable yield is below targetContactableYield");
    assert.ok(pdlRequestedShortfall >= 4, `Expected Stage 2 to request contactable shortfall >= 4, got ${pdlRequestedShortfall}`);
    assert.equal(result.prospects.length, 9);
    assert.ok((result.estimatedContactableYield ?? 0) >= 5.5);
  });
  it("retains paid Stage 2 prospects when Stage 1 already fills the oversampled pool", async () => {
    const lowYieldStage1 = makeFakeProvider({
      name: "serp_xray",
      tier: 1,
      prospects: Array.from({ length: 10 }, (_, i) =>
        makeProspect({
          id: `li:full-pool-${i}`,
          first_name: `Stage${i}`,
          last_name: "Contact",
          email: undefined,
          linkedin_url: `https://linkedin.com/in/full-pool-${i}`,
          organization: {
            name: `StageCo_${i}`,
            website_url: undefined,
            primary_domain: undefined,
          },
          _confidence: 0.85,
        }),
      ),
    });

    let pdlRequestedLimit = 0;
    const paidPdl = makeFakeProvider({
      name: "pdl",
      tier: 3,
      estimatedCostPerProspectCents: 10,
      onSearch: (query) => {
        pdlRequestedLimit = query.limit;
      },
      prospects: Array.from({ length: 2 }, (_, i) =>
        makeProspect({
          id: `pdl:contactable-${i}`,
          first_name: `Paid${i}`,
          last_name: "Contact",
          email: `paid.${i}@pdlco-${i}.com`,
          _source: "pdl",
          _confidence: 1,
        }),
      ),
    });

    const result = await _runStagedDiscoveryCore(
      {
        ...DEFAULT_QUERY,
        limit: 5,
        oversampleMultiplier: 2,
        targetContactableYield: 5,
      },
      {
        providers: [lowYieldStage1, paidPdl],
        log: makeSilentLogger(),
      },
    );

    assert.equal(pdlRequestedLimit, 2);
    assert.equal(result.prospects.length, 12);
    assert.equal(
      result.prospects.filter((prospect) => prospect._source === "pdl").length,
      2,
      "Paid Stage 2 prospects must not be discarded by the final candidate limit",
    );
    assert.ok((result.estimatedContactableYield ?? 0) >= 5);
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

  it("merges cross-provider discoveries in-place while preserving primary _source/_sourceId and recording provenance", async () => {
    // Stage 1 SERP X-Ray finds Jane Doe on LinkedIn with partial fields & hiring signal
    const serpProspect = makeProspect({
      id: "li:jane-doe",
      first_name: "Jane",
      last_name: "D***",
      email: undefined,
      title: undefined,
      linkedin_url: "https://www.linkedin.com/in/Jane-Doe/?trk=public_profile",
      organization: {
        name: "Acme Cloud",
        website_url: undefined,
        primary_domain: undefined,
      },
      _source: "serp_xray",
      _sourceId: "li:jane-doe",
      _confidence: 0.82,
      _signals: [
        {
          type: "HIRING_SIGNAL",
          value: "Hiring 4 Enterprise AEs",
          confidence: 0.8,
          explanation: "Greenhouse posting",
          source: "serp_xray",
        },
      ],
    });

    // Stage 2 Apollo discovers the same LinkedIn profile with full last name, domain, email, and funding signal
    const apolloProspect = makeProspect({
      id: "apollo:64f1a2b3c4",
      first_name: "Jane",
      last_name: "Doe",
      email: "jane.doe@acmecloud.io",
      title: "VP of Revenue",
      linkedin_url: "http://linkedin.com/in/jane-doe",
      organization: {
        name: "Acme Cloud Inc.",
        website_url: "https://acmecloud.io",
        primary_domain: "acmecloud.io",
      },
      _source: "apollo",
      _sourceId: "64f1a2b3c4",
      _confidence: 0.93,
      _signals: [
        {
          type: "HIRING_SIGNAL",
          value: "Hiring 4 Enterprise AEs",
          confidence: 0.85,
          explanation: "Greenhouse posting",
          source: "apollo",
        },
        {
          type: "FUNDING_SIGNAL",
          value: "Raised $18M Series A",
          confidence: 0.91,
          explanation: "Series A press release",
          source: "apollo",
        },
      ],
    });

    // Secondary paid source (PDL) discovers the same person with an alternate email candidate
    const pdlProspect = makeProspect({
      id: "pdl:qEnOZ5Oh0poWnQ1",
      first_name: "Jane",
      last_name: "Doe",
      email: "jdoe@acmecloud.io",
      title: "Vice President of Revenue",
      linkedin_url: "linkedin.com/in/jane-doe/",
      organization: {
        name: "Acme Cloud",
        website_url: "https://www.acmecloud.io",
        primary_domain: "acmecloud.io",
      },
      _source: "pdl",
      _sourceId: "qEnOZ5Oh0poWnQ1",
      _confidence: 0.88,
    });

    const stage1 = makeFakeProvider({
      name: "serp_xray",
      tier: 1,
      prospects: [serpProspect],
    });
    const stage2Apollo = makeFakeProvider({
      name: "apollo",
      tier: 3,
      estimatedCostPerProspectCents: 1,
      prospects: [apolloProspect],
    });
    const stage2Pdl = makeFakeProvider({
      name: "pdl",
      tier: 3,
      estimatedCostPerProspectCents: 10,
      prospects: [pdlProspect],
    });

    const result = await _runStagedDiscoveryCore(
      {
        ...DEFAULT_QUERY,
        limit: 2,
        targetContactableYield: 0.9,
      },
      {
        providers: [stage1, stage2Apollo, stage2Pdl],
        log: makeSilentLogger(),
      },
    );

    assert.equal(result.prospects.length, 1, "Cross-provider match must merge into 1 prospect");
    const merged = result.prospects[0];

    // Original canonical ID and _source/_sourceId pairing preserved
    assert.equal(merged.id, "li:jane-doe");
    assert.equal(merged._source, "serp_xray");
    assert.equal(merged._sourceId, "li:jane-doe");

    // Missing & obfuscated fields filled without clobbering already-populated fields
    assert.equal(merged.first_name, "Jane");
    assert.equal(merged.last_name, "Doe");
    assert.equal(merged.email, "jane.doe@acmecloud.io", "First usable email fills missing email; later email must not overwrite it");
    assert.equal(merged.title, "VP of Revenue");
    assert.equal(merged.organization?.name, "Acme Cloud");
    assert.equal(merged.organization?.website_url, "https://acmecloud.io");
    assert.equal(merged.organization?.primary_domain, "acmecloud.io");
    assert.equal(merged._confidence, 0.93);

    // Unique signals combined without duplicating identical (type, value)
    assert.equal(merged._signals?.length, 2);
    const hiringSig = merged._signals?.find((s) => s.type === "HIRING_SIGNAL");
    const fundingSig = merged._signals?.find((s) => s.type === "FUNDING_SIGNAL");
    assert.equal(hiringSig?.confidence, 0.85);
    assert.equal(fundingSig?.value, "Raised $18M Series A");

    // Secondary provider IDs and email candidates recorded in provenance
    assert.ok(merged._provenance);
    assert.deepEqual(merged._provenance.mergedSources, ["serp_xray", "apollo", "pdl"]);
    assert.deepEqual(merged._provenance.secondaryProviderIds, [
      {
        source: "apollo",
        sourceId: "64f1a2b3c4",
        qualifiedId: "apollo:64f1a2b3c4",
        canonicalId: "apollo:64f1a2b3c4",
      },
      {
        source: "pdl",
        sourceId: "qEnOZ5Oh0poWnQ1",
        qualifiedId: "pdl:qEnOZ5Oh0poWnQ1",
        canonicalId: "pdl:qEnOZ5Oh0poWnQ1",
      },
    ]);
    assert.deepEqual(
      merged._provenance.emailCandidates.map((c) => ({
        email: c.email,
        source: c.source,
        isPrimary: c.isPrimary,
      })),
      [
        { email: "jane.doe@acmecloud.io", source: "apollo", isPrimary: true },
        { email: "jdoe@acmecloud.io", source: "pdl", isPrimary: false },
      ],
    );

    // Contactable yield reflects the merged email + domain (1.0 * 0.93 = 0.93)
    assert.equal(estimateProspectContactableYield(merged), 0.93);
    const apolloRun = result.providerResults.find((r) => r.provider === "apollo");
    assert.equal(apolloRun?.uniqueAdded, 0);
    assert.equal(apolloRun?.mergedExisting, 1);
  });

  it("prevents raw provider-ID collisions across providers and legacy bare Apollo externalIds", () => {
    assert.equal(qualifyProviderSourceId("apollo", "shared-raw-777"), "apollo:shared-raw-777");
    assert.equal(qualifyProviderSourceId("pdl", "shared-raw-777"), "pdl:shared-raw-777");

    const deduplicator = new ProspectDeduplicator({
      ...DEFAULT_QUERY,
      existingExternalIds: new Set(["apollo:existing-100", "legacy-bare-200"]),
    });

    const accepted = deduplicator.acceptBatch([
      // 1. Apollo and PDL prospects sharing identical raw _sourceId must NOT collide
      makeProspect({
        id: "apollo:shared-raw-777",
        first_name: "Clara",
        last_name: "Oswald",
        email: "clara@tardis.io",
        linkedin_url: "https://linkedin.com/in/clara-oswald",
        _source: "apollo",
        _sourceId: "shared-raw-777",
      }),
      makeProspect({
        id: "pdl:shared-raw-777",
        first_name: "Danny",
        last_name: "Pink",
        email: "danny@coalhill.org",
        linkedin_url: "https://linkedin.com/in/danny-pink",
        _source: "pdl",
        _sourceId: "shared-raw-777",
      }),
      // 2. PDL prospects whose raw _sourceId matches an existing Apollo ID must NOT be rejected
      makeProspect({
        id: "pdl:existing-100",
        first_name: "Martha",
        last_name: "Jones",
        email: "martha@unit.org",
        _source: "pdl",
        _sourceId: "existing-100",
      }),
      makeProspect({
        id: "pdl:legacy-bare-200",
        first_name: "Donna",
        last_name: "Noble",
        email: "donna@chiswick.co.uk",
        _source: "pdl",
        _sourceId: "legacy-bare-200",
      }),
      // 3. Apollo prospects matching existing Apollo IDs (prefixed or legacy bare) ARE rejected
      makeProspect({
        id: "apollo:existing-100",
        first_name: "Dup",
        last_name: "One",
        email: "dup1@apollo.io",
        _source: "apollo",
        _sourceId: "existing-100",
      }),
      makeProspect({
        id: "apollo:legacy-bare-200",
        first_name: "Dup",
        last_name: "Two",
        email: "dup2@apollo.io",
        _source: "apollo",
        _sourceId: "legacy-bare-200",
      }),
    ]);

    assert.equal(accepted.length, 4);
    assert.deepEqual(
      accepted.map((p) => p.id),
      [
        "apollo:shared-raw-777",
        "pdl:shared-raw-777",
        "pdl:existing-100",
        "pdl:legacy-bare-200",
      ],
    );
  });

  it("guards against conflicting identity evidence instead of falsely merging distinct people", () => {
    const deduplicator = new ProspectDeduplicator(DEFAULT_QUERY);

    const ava = makeProspect({
      id: "apollo:ava-1",
      first_name: "Ava",
      last_name: "Chen",
      email: "founders@novalabs.ai",
      title: "CEO",
      linkedin_url: "https://www.linkedin.com/in/ava-chen",
      organization: { name: "NovaLabs", primary_domain: "novalabs.ai" },
      _source: "apollo",
      _sourceId: "ava-1",
    });

    // Shares `founders@novalabs.ai` with Ava, but has a completely different LinkedIn profile
    const liam = makeProspect({
      id: "pdl:liam-2",
      first_name: "Liam",
      last_name: "Patel",
      email: "founders@novalabs.ai",
      title: "CTO",
      linkedin_url: "https://www.linkedin.com/in/liam-patel",
      organization: { name: "NovaLabs", primary_domain: "novalabs.ai" },
      _source: "pdl",
      _sourceId: "liam-2",
    });

    // Exact same provider-qualified ID (`apollo:ava-1`) returned with a conflicting LinkedIn URL
    const corruptedSameProviderId = makeProspect({
      id: "apollo:ava-1",
      first_name: "Someone",
      last_name: "Else",
      email: "someone@other.io",
      linkedin_url: "https://www.linkedin.com/in/someone-else",
      _source: "apollo",
      _sourceId: "ava-1",
    });

    const accepted = deduplicator.acceptBatch([ava, liam, corruptedSameProviderId]);

    assert.equal(accepted.length, 2, "Ava and Liam must stay separate; corrupted duplicate provider ID is rejected");
    const [acceptedAva, acceptedLiam] = accepted;

    assert.equal(acceptedAva.id, "apollo:ava-1");
    assert.equal(acceptedAva.linkedin_url, "https://www.linkedin.com/in/ava-chen");
    assert.equal(acceptedAva.email, "founders@novalabs.ai");
    assert.equal(acceptedAva._provenance?.secondaryProviderIds.length, 0, "Liam's PDL ID must NOT merge into Ava");
    assert.ok(
      acceptedAva._provenance?.identityConflicts.some(
        (c) => c.reason === "CONFLICTING_LINKEDIN_SLUGS" && c.matchedOn === "email",
      ),
    );
    assert.ok(
      acceptedAva._provenance?.identityConflicts.some(
        (c) => c.reason === "CONFLICTING_LINKEDIN_SLUGS" && c.matchedOn === "qualified_id",
      ),
    );

    assert.equal(acceptedLiam.id, "pdl:liam-2");
    assert.equal(acceptedLiam.linkedin_url, "https://www.linkedin.com/in/liam-patel");
    assert.equal(
      acceptedLiam.email,
      undefined,
      "Already-claimed conflicted email must not be assigned twice across distinct people",
    );
    assert.deepEqual(acceptedLiam._provenance?.emailCandidates, [
      {
        email: "founders@novalabs.ai",
        source: "pdl",
        sourceId: "liam-2",
        isPrimary: false,
        conflicted: true,
      },
    ]);
    assert.ok(
      acceptedLiam._provenance?.reviewSignals.some(
        (s) => s.type === "CONFLICTING_IDENTITY" && s.relatedProspectId === "apollo:ava-1",
      ),
    );
  });

  it("accepts two different people sharing the same name at the same company and attaches review signals", () => {
    const deduplicator = new ProspectDeduplicator(DEFAULT_QUERY);

    const johnSales = makeProspect({
      id: "li:john-smith-vp-sales",
      first_name: "John",
      last_name: "Smith",
      email: undefined,
      title: "VP of Sales",
      linkedin_url: "https://www.linkedin.com/in/john-smith-vp-sales",
      organization: {
        name: "Acme Corporation",
        website_url: "https://acme.com",
        primary_domain: "acme.com",
      },
      _source: "serp_xray",
      _sourceId: "li:john-smith-vp-sales",
    });

    const johnSecurity = makeProspect({
      id: "apollo:john-sec-900",
      first_name: "John",
      last_name: "Smith",
      email: "j.smith.sec@acme.com",
      title: "Director of Information Security",
      linkedin_url: "https://www.linkedin.com/in/john-smith-security",
      organization: {
        name: "Acme Corp.",
        website_url: "https://acme.com",
        primary_domain: "acme.com",
      },
      _source: "apollo",
      _sourceId: "john-sec-900",
    });

    const accepted = deduplicator.acceptBatch([johnSales, johnSecurity]);

    assert.equal(
      accepted.length,
      2,
      "Name+company and name+domain must NOT reject a second person sharing a name at the same company",
    );
    assert.equal(accepted[0].id, "li:john-smith-vp-sales");
    assert.equal(accepted[1].id, "apollo:john-sec-900");

    assert.ok(
      accepted[0]._provenance?.reviewSignals.some(
        (s) =>
          s.type === "SAME_NAME_AT_DOMAIN" &&
          s.relatedProspectId === "apollo:john-sec-900",
      ),
    );
    assert.ok(
      accepted[1]._provenance?.reviewSignals.some(
        (s) =>
          s.type === "SAME_NAME_AT_DOMAIN" &&
          s.relatedProspectId === "li:john-smith-vp-sales",
      ),
    );
    assert.ok(
      accepted[1]._provenance?.reviewSignals.some(
        (s) =>
          s.type === "SAME_NAME_AT_COMPANY" &&
          s.relatedProspectId === "li:john-smith-vp-sales",
      ),
    );
  });

  it("carries discovery provenance into enrichmentData without overwriting existing metadata or email-verification evidence", () => {
    const deduplicator = new ProspectDeduplicator(DEFAULT_QUERY);
    const primary = makeProspect({
      id: "li:elena-rostova",
      first_name: "Elena",
      last_name: "Rostova",
      email: "elena@stellar.io",
      linkedin_url: "https://linkedin.com/in/elena-rostova",
      _source: "serp_signals",
      _sourceId: "li:elena-rostova",
    });
    const secondary = makeProspect({
      id: "apollo:elena-42",
      first_name: "Elena",
      last_name: "Rostova",
      email: "elena.rostova@stellar.io",
      linkedin_url: "https://www.linkedin.com/in/elena-rostova/",
      _source: "apollo",
      _sourceId: "elena-42",
    });

    const [mergedProspect] = deduplicator.acceptBatch([primary, secondary]);
    const serializedProvenance = serializeDiscoveryProvenance(mergedProspect._provenance);

    const existingLeadSnapshot = {
      email: "verified.elena@stellar.io",
      emailStatus: "FOUND",
      emailSource: "HUNTER",
      emailVerified: true,
      emailValidationStatus: "VALID",
      emailVerifiedAddress: "verified.elena@stellar.io",
      emailVerifiedAt: "2026-11-20T10:00:00.000Z",
      emailVerificationProvider: "ZEROBOUNCE",
      enrichmentData: {
        apolloId: "preexisting-apollo-id",
        discoverySource: "csv_import",
        discoveryScript: { hook: "Custom opener" },
        emailVerification: {
          retryCount: 0,
          exhausted: false,
          verifiedBy: "ZEROBOUNCE",
        },
      },
    };

    const { emailPatch, alternateEmailToRecord } =
      buildLeadEmailUpdatePreservingVerification({
        existingLead: existingLeadSnapshot,
        incomingEmail: mergedProspect.email,
        incomingEmailStatus: "NOT_ATTEMPTED",
        incomingEmailSource: "APOLLO_SEARCH",
        incomingDiscoverySource: mergedProspect._source,
        incomingSourceId: mergedProspect._sourceId,
      });

    // Existing verified email and status must NOT be overwritten
    assert.deepEqual(emailPatch, {});
    assert.deepEqual(alternateEmailToRecord, {
      email: "elena@stellar.io",
      source: "serp_signals",
      sourceId: "li:elena-rostova",
    });

    const mergedEnrichmentData = mergeDiscoveryEnrichmentData({
      existingEnrichmentData: existingLeadSnapshot.enrichmentData,
      incomingEnrichmentData: {
        apolloId: "should-not-overwrite",
        discoverySource: "serp_signals",
        domain: "stellar.io",
        webSignals: [{ title: "Series B", link: "https://stellar.io/news", snippet: "News" }],
        discoveryProvenance: serializedProvenance,
      },
      alternateEmailCandidate: alternateEmailToRecord,
    });

    // Existing metadata & emailVerification evidence preserved intact
    assert.equal(mergedEnrichmentData.apolloId, "preexisting-apollo-id");
    assert.equal(mergedEnrichmentData.discoverySource, "csv_import");
    assert.deepEqual(mergedEnrichmentData.discoveryScript, { hook: "Custom opener" });
    assert.deepEqual(mergedEnrichmentData.emailVerification, {
      retryCount: 0,
      exhausted: false,
      verifiedBy: "ZEROBOUNCE",
    });

    // Missing metadata filled and discoveryProvenance carried in with all candidates
    assert.equal(mergedEnrichmentData.domain, "stellar.io");
    const prov = mergedEnrichmentData.discoveryProvenance as Record<string, unknown>;
    assert.ok(prov);
    assert.equal(prov.primarySource, "serp_signals");
    assert.deepEqual(prov.secondaryProviderIds, [
      {
        source: "apollo",
        sourceId: "elena-42",
        qualifiedId: "apollo:elena-42",
        canonicalId: "apollo:elena-42",
      },
    ]);
    const candidates = prov.emailCandidates as Array<{ email: string; source: string }>;
    assert.ok(candidates.some((c) => c.email === "elena@stellar.io"));
    assert.ok(candidates.some((c) => c.email === "elena.rostova@stellar.io"));
  });
});

// ─── 2b. Aggregate Candidate Ranking & Limit Strategy tests ─────────

describe("Production rankDiscoveryProspects & aggregate candidate limit strategy", () => {
  it("ranks corroborated signal-rich contactable prospects first and skeletal/conflicted prospects last", () => {
    const deduplicator = new ProspectDeduplicator(DEFAULT_QUERY);

    // 1. Skeletal uncontactable Stage 1 prospect
    const skeletal = makeProspect({
      id: "serp:skeletal-1",
      first_name: "Alex",
      last_name: undefined,
      email: undefined,
      title: undefined,
      linkedin_url: undefined,
      organization: { name: "Mystery LLC", website_url: undefined, primary_domain: undefined },
      _source: "serp_xray",
      _sourceId: "serp:skeletal-1",
      _confidence: 0.6,
    });

    // 2. Conflicted identity pair (second person loses claimed email and carries hard conflict penalty)
    const emailOwner = makeProspect({
      id: "li:owner-one",
      first_name: "Nina",
      last_name: "Patel",
      email: "team@sharedco.io",
      title: "CEO",
      linkedin_url: "https://linkedin.com/in/nina-patel",
      organization: { name: "SharedCo", primary_domain: "sharedco.io" },
      _source: "serp_xray",
      _sourceId: "li:owner-one",
      _confidence: 0.85,
    });
    const conflictedPeer = makeProspect({
      id: "li:conflicted-two",
      first_name: "Omar",
      last_name: "Khan",
      email: "team@sharedco.io",
      title: "CTO",
      linkedin_url: "https://linkedin.com/in/omar-khan",
      organization: { name: "OtherOrg", primary_domain: "otherorg.io" },
      _source: "serp_xray",
      _sourceId: "li:conflicted-two",
      _confidence: 0.85,
    });

    // 3. Paid Stage 2 contactable prospect
    const paidDirect = makeProspect({
      id: "pdl:paid-direct-1",
      first_name: "Rachel",
      last_name: "Green",
      email: "rachel@ralphco.com",
      title: "VP Marketing",
      linkedin_url: "https://linkedin.com/in/rachel-green",
      organization: { name: "RalphCo", website_url: "https://ralphco.com", primary_domain: "ralphco.com" },
      _source: "pdl",
      _sourceId: "paid-direct-1",
      _confidence: 0.9,
    });

    // 4. Cross-provider merged prospect with buying signals + email + Apollo corroboration
    const mergedStage1 = makeProspect({
      id: "li:star-cro",
      first_name: "Maya",
      last_name: "Lin",
      email: undefined,
      title: "Chief Revenue Officer",
      linkedin_url: "https://linkedin.com/in/maya-lin-cro",
      organization: { name: "HyperScale AI" },
      _source: "serp_signals",
      _sourceId: "li:star-cro",
      _confidence: 0.88,
      _signals: [
        {
          type: "FUNDING_SIGNAL",
          value: "Raised $32M Series B",
          confidence: 0.95,
          explanation: "Series B announcement",
          source: "funding_news",
        },
      ],
    });
    const mergedStage2 = makeProspect({
      id: "apollo:maya-777",
      first_name: "Maya",
      last_name: "Lin",
      email: "maya@hyperscale.ai",
      title: "Chief Revenue Officer",
      linkedin_url: "https://www.linkedin.com/in/maya-lin-cro/",
      organization: {
        name: "HyperScale AI",
        website_url: "https://hyperscale.ai",
        primary_domain: "hyperscale.ai",
      },
      _source: "apollo",
      _sourceId: "maya-777",
      _confidence: 0.94,
      _signals: [
        {
          type: "HIRING_SIGNAL",
          value: "Hiring 6 Enterprise AEs",
          confidence: 0.9,
          explanation: "ATS job board",
          source: "apollo",
        },
      ],
    });

    const unique = deduplicator.acceptBatch([
      skeletal,
      emailOwner,
      conflictedPeer,
      paidDirect,
      mergedStage1,
      mergedStage2,
    ]);
    assert.equal(unique.length, 5);

    const ranked = rankDiscoveryProspects(unique);
    assert.equal(ranked[0].id, "li:star-cro", "Corroborated signal-rich contactable prospect must rank #1");
    assert.equal(ranked[1].id, "pdl:paid-direct-1", "Paid complete contactable prospect must rank ahead of uncorroborated/conflicted Stage 1 rows");
    assert.equal(ranked[ranked.length - 1].id, "serp:skeletal-1", "Skeletal uncontactable prospect must rank last");

    const conflictedRank = ranked.findIndex((p) => p.id === "li:conflicted-two");
    const cleanOwnerRank = ranked.findIndex((p) => p.id === "li:owner-one");
    assert.ok(cleanOwnerRank < conflictedRank, "Clean identity must rank ahead of conflicted identity");
  });

  it("applies progressive company-concentration dampening so one company cannot monopolize the candidate cap", () => {
    const megaCorpProspects = Array.from({ length: 5 }, (_, i) =>
      makeProspect({
        id: `li:megacorp-${i}`,
        first_name: `Exec${i}`,
        last_name: "Leader",
        email: `exec${i}@megacorp.io`,
        title: "VP Sales",
        linkedin_url: `https://linkedin.com/in/megacorp-${i}`,
        organization: {
          name: "MegaCorp",
          website_url: "https://megacorp.io",
          primary_domain: "megacorp.io",
        },
        _source: "serp_xray",
        _sourceId: `li:megacorp-${i}`,
        _confidence: 0.9,
      }),
    );

    const peerCompanyProspects = Array.from({ length: 2 }, (_, i) =>
      makeProspect({
        id: `li:peerco-${i}`,
        first_name: `Founder${i}`,
        last_name: "Builder",
        email: `founder${i}@peerco-${i}.io`,
        title: "CEO",
        linkedin_url: `https://linkedin.com/in/peerco-${i}`,
        organization: {
          name: `PeerCo_${i}`,
          website_url: `https://peerco-${i}.io`,
          primary_domain: `peerco-${i}.io`,
        },
        _source: "serp_xray",
        _sourceId: `li:peerco-${i}`,
        _confidence: 0.88,
      }),
    );

    const selection = selectRankedDiscoveryCandidates(
      [...megaCorpProspects, ...peerCompanyProspects],
      {
        limit: 4,
        maxCandidates: 4,
        maxPerCompanySoftCap: 2,
      },
    );

    assert.equal(selection.selected.length, 4);
    assert.equal(selection.droppedCount, 3);

    const selectedPeerCount = selection.selected.filter((p) =>
      p.id.startsWith("li:peerco-"),
    ).length;
    const selectedMegaCount = selection.selected.filter((p) =>
      p.id.startsWith("li:megacorp-"),
    ).length;

    assert.equal(selectedPeerCount, 2, "Both peer companies must enter top-4 ahead of MegaCorp's 3rd-5th contacts");
    assert.equal(selectedMegaCount, 2, "First 2 MegaCorp contacts are kept without penalty while 3rd-5th are dampened");
  });

  it("caps parallel Stage 1 over-collection to targetPoolSize while retaining the highest-ranked prospects", async () => {
    const stage1A = makeFakeProvider({
      name: "serp_xray",
      tier: 1,
      prospects: Array.from({ length: 6 }, (_, i) =>
        makeProspect({
          id: `li:xray-${i}`,
          first_name: `Xray${i}`,
          last_name: "User",
          email: undefined,
          linkedin_url: `https://linkedin.com/in/xray-${i}`,
          organization: { name: `XrayCo_${i}`, primary_domain: `xray-${i}.io` },
          _source: "serp_xray",
          _confidence: 0.8,
        }),
      ),
    });

    const stage1B = makeFakeProvider({
      name: "serp_signals",
      tier: 1,
      prospects: Array.from({ length: 6 }, (_, i) =>
        makeProspect({
          id: `li:sig-${i}`,
          first_name: `Sig${i}`,
          last_name: "Leader",
          email: `sig${i}@sigco-${i}.io`,
          linkedin_url: `https://linkedin.com/in/sig-${i}`,
          organization: { name: `SigCo_${i}`, primary_domain: `sigco-${i}.io` },
          _source: "serp_signals",
          _confidence: 0.92,
          _signals: [
            {
              type: "FUNDING_SIGNAL",
              value: "Series A",
              confidence: 0.9,
              explanation: "Recent round",
              source: "funding_news",
            },
          ],
        }),
      ),
    });

    const stage1C = makeFakeProvider({
      name: "unipile",
      tier: 1,
      prospects: Array.from({ length: 6 }, (_, i) =>
        makeProspect({
          id: `li:uni-${i}`,
          first_name: `Uni${i}`,
          last_name: "Member",
          email: undefined,
          linkedin_url: `https://linkedin.com/in/uni-${i}`,
          organization: { name: `UniCo_${i}` },
          _source: "unipile",
          _confidence: 0.75,
        }),
      ),
    });

    const result = await _runStagedDiscoveryCore(
      {
        ...DEFAULT_QUERY,
        limit: 4,
        oversampleMultiplier: 1.5, // targetPoolSize = 6 (while 3 Stage 1 providers return 18 total)
        targetContactableYield: 4,
      },
      {
        providers: [stage1A, stage1B, stage1C],
        log: makeSilentLogger(),
      },
    );

    assert.equal(result.totalUniqueDiscovered, 18);
    assert.equal(result.prospects.length, 6, "Aggregate candidate limit must trim parallel Stage 1 surplus to targetPoolSize (6)");
    assert.equal(result.droppedByCandidateLimit, 12);
    assert.ok(
      result.prospects.every((p) => p._source === "serp_signals"),
      "All 6 signal-rich direct-email prospects must beat uncontactable Stage 1 surplus",
    );
  });

  it("prevents Stage 1 volume bloat from masking low window yield and ranks paid Stage 2 prospects ahead under explicit maxCandidates", async () => {
    // Three parallel Stage 1 providers each return 6 skeletal prospects (18 total):
    // 18 * 0.2125 = 3.825 raw yield > targetContactableYield (3.0), which would
    // falsely early-stop Stage 2 if uncapped, even though maxCandidates=6 only
    // holds 6 * 0.2125 = 1.275 yield!
    const bloatA = makeFakeProvider({
      name: "serp_xray",
      tier: 1,
      prospects: Array.from({ length: 6 }, (_, i) =>
        makeProspect({
          id: `serp:bloat-a-${i}`,
          first_name: `BloatA${i}`,
          last_name: undefined,
          email: undefined,
          linkedin_url: undefined,
          organization: { name: `BloatCoA_${i}`, website_url: undefined, primary_domain: undefined },
          _source: "serp_xray",
          _confidence: 0.85,
        }),
      ),
    });
    const bloatB = makeFakeProvider({
      name: "serp_signals",
      tier: 1,
      prospects: Array.from({ length: 6 }, (_, i) =>
        makeProspect({
          id: `serp:bloat-b-${i}`,
          first_name: `BloatB${i}`,
          last_name: undefined,
          email: undefined,
          linkedin_url: undefined,
          organization: { name: `BloatCoB_${i}`, website_url: undefined, primary_domain: undefined },
          _source: "serp_signals",
          _confidence: 0.85,
        }),
      ),
    });
    const bloatC = makeFakeProvider({
      name: "unipile",
      tier: 1,
      prospects: Array.from({ length: 6 }, (_, i) =>
        makeProspect({
          id: `serp:bloat-c-${i}`,
          first_name: `BloatC${i}`,
          last_name: undefined,
          email: undefined,
          linkedin_url: undefined,
          organization: { name: `BloatCoC_${i}`, website_url: undefined, primary_domain: undefined },
          _source: "unipile",
          _confidence: 0.85,
        }),
      ),
    });

    let apolloCalled = false;
    let apolloRequestedLimit = 0;
    const paidApollo = makeFakeProvider({
      name: "apollo",
      tier: 3,
      estimatedCostPerProspectCents: 1,
      onSearch: (q) => {
        apolloCalled = true;
        apolloRequestedLimit = q.limit;
      },
      prospects: Array.from({ length: 4 }, (_, i) =>
        makeProspect({
          id: `apollo:gapfill-${i}`,
          first_name: `Paid${i}`,
          last_name: "Executive",
          email: `paid${i}@gapfill-${i}.io`,
          title: "VP of Sales",
          linkedin_url: `https://linkedin.com/in/paid-exec-${i}`,
          organization: {
            name: `GapFill_${i}`,
            website_url: `https://gapfill-${i}.io`,
            primary_domain: `gapfill-${i}.io`,
          },
          _source: "apollo",
          _sourceId: `gapfill-${i}`,
          _confidence: 0.95,
        }),
      ),
    });

    const result = await _runStagedDiscoveryCore(
      {
        ...DEFAULT_QUERY,
        limit: 6,
        maxCandidates: 6,
        targetContactableYield: 3.0,
      },
      {
        providers: [bloatA, bloatB, bloatC, paidApollo],
        log: makeSilentLogger(),
      },
    );

    assert.equal(apolloCalled, true, "Stage 2 must run because top-6 Stage 1 window yield (1.275) is below 3.0 despite 3.825 raw Stage 1 sum");
    assert.equal(apolloRequestedLimit, 3, "Replacement-aware shortfall must request 3 paid leads so net yield reaches >= 3.0");
    assert.equal(result.prospects.length, 6, "Explicit maxCandidates=6 must cap final returned pool");
    assert.equal(result.totalUniqueDiscovered, 21);
    assert.equal(result.droppedByCandidateLimit, 15);
    assert.deepEqual(
      result.prospects.slice(0, 3).map((p) => p.id),
      ["apollo:gapfill-0", "apollo:gapfill-1", "apollo:gapfill-2"],
      "Paid Stage 2 contactable prospects must be retained and ranked at the front of the capped pool",
    );
    assert.ok((result.estimatedContactableYield ?? 0) >= 3.0);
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

  it("PDL title filters match role abbreviations as whole words", () => {
    const ordinaryIcp = "B2B SaaS founders in Europe with 75–750 employees";

    assert.equal(extractTitleSQL(ordinaryIcp), null);
    assert.equal(
      extractTitleSQL("Seeking an IT Director"),
      "job_title LIKE '%it%'",
    );
    assert.equal(
      extractTitleSQL("Seeking an HR Manager"),
      "job_title LIKE '%hr%'",
    );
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
