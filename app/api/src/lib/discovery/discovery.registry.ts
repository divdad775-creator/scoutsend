import { Prisma } from "@prisma/client";
import { logger } from "../logger";
import { prisma } from "../prisma";
import {
  normaliseLinkedInUrl,
  extractDomainFromUrlOrEmail,
  estimateProspectContactableYield,
  type CostTier,
  type DiscoveryProvider,
  type DiscoveryProviderResult,
  type DiscoveryProspect,
  type DiscoveryQuery,
  type DiscoveryResult,
} from "./types";

// ─── Dependency Injection Interfaces ────────────────────────────────

export interface DiscoveryRunPersistence {
  recordRun(params: {
    campaignId: string;
    query: string;
    status: "COMPLETED" | "PARTIAL" | "FAILED";
    companiesFound: number;
    leadsFound: number;
    signalsFound: number;
    errorMessage?: string;
    metadata: Record<string, unknown>;
  }): Promise<void>;
}

export interface DiscoveryOrchestratorDeps {
  providers: DiscoveryProvider[];
  persistence?: DiscoveryRunPersistence;
  log?: Pick<typeof logger, "info" | "warn" | "error" | "debug">;
}

// ─── Default Prisma DiscoveryRun Persistence ────────────────────────

const defaultPersistence: DiscoveryRunPersistence = {
  async recordRun(params) {
    try {
      await prisma.discoveryRun.create({
        data: {
          sourceType: "SERPER_SEARCH",
          status: params.status,
          campaignId: params.campaignId,
          query: params.query.slice(0, 500),
          companiesFound: params.companiesFound,
          leadsFound: params.leadsFound,
          signalsFound: params.signalsFound,
          errorMessage: params.errorMessage ?? null,
          metadata: params.metadata as unknown as Prisma.InputJsonValue,
          startedAt: new Date(),
          completedAt: new Date(),
        },
      });
    } catch (err) {
      logger.warn(
        { err, campaignId: params.campaignId },
        "[discovery] Failed to record DiscoveryRun telemetry (non-fatal)",
      );
    }
  },
};

// ─── Registry State ─────────────────────────────────────────────────

const PROVIDERS: DiscoveryProvider[] = [];
let _initialised = false;

export function registerDiscoveryProvider(p: DiscoveryProvider): void {
  const existingIdx = PROVIDERS.findIndex((item) => item.name === p.name);
  if (existingIdx >= 0) {
    PROVIDERS[existingIdx] = p;
  } else {
    PROVIDERS.push(p);
  }
}

export function clearDiscoveryProviders(): void {
  PROVIDERS.length = 0;
  _initialised = false;
}

export function getRegisteredDiscoveryProviders(): readonly DiscoveryProvider[] {
  return PROVIDERS;
}

// ─── Stateful Cross-Source Deduplicator ─────────────────────────────

export class ProspectDeduplicator {
  private readonly seenIds = new Set<string>();
  private readonly seenEmails = new Set<string>();
  private readonly seenLinkedIn = new Set<string>();
  private readonly seenNameDomain = new Set<string>();
  private readonly seenNameCompany = new Set<string>();
  private readonly suppressedEmails: ReadonlySet<string>;
  private readonly suppressedDomains: ReadonlySet<string>;

  constructor(query?: DiscoveryQuery) {
    if (query?.existingExternalIds) {
      for (const id of query.existingExternalIds) {
        this.seenIds.add(id);
        this.seenIds.add(id.replace(/^apollo:/i, ""));
      }
    }
    if (query?.existingEmails) {
      for (const email of query.existingEmails) {
        this.seenEmails.add(email.toLowerCase());
      }
    }
    this.suppressedEmails = query?.suppressedEmails ?? new Set<string>();
    this.suppressedDomains = query?.suppressedDomains ?? new Set<string>();
  }

  accept(prospect: DiscoveryProspect): boolean {
    const id = prospect.id?.trim();
    const rawId = prospect._sourceId?.trim();
    if (id && this.seenIds.has(id)) return false;
    if (rawId && this.seenIds.has(rawId)) return false;

    const email = prospect.email?.trim().toLowerCase();
    if (email) {
      if (this.seenEmails.has(email) || this.suppressedEmails.has(email)) {
        return false;
      }
      const emailDomain = email.split("@")[1];
      if (emailDomain && this.suppressedDomains.has(emailDomain)) {
        return false;
      }
    }

    const domain =
      prospect.organization?.primary_domain?.trim().toLowerCase() ??
      extractDomainFromUrlOrEmail(prospect.organization?.website_url, prospect.email);

    if (domain && this.suppressedDomains.has(domain)) {
      return false;
    }

    const li = normaliseLinkedInUrl(prospect.linkedin_url);
    if (li && this.seenLinkedIn.has(li)) return false;

    const nameDomainKey = makeNameDomainKey(prospect, domain);
    if (nameDomainKey && this.seenNameDomain.has(nameDomainKey)) return false;

    const nameCompanyKey = makeNameCompanyKey(prospect);
    if (nameCompanyKey && this.seenNameCompany.has(nameCompanyKey)) return false;

    if (id) this.seenIds.add(id);
    if (rawId) this.seenIds.add(rawId);
    if (email) this.seenEmails.add(email);
    if (li) this.seenLinkedIn.add(li);
    if (nameDomainKey) this.seenNameDomain.add(nameDomainKey);
    if (nameCompanyKey) this.seenNameCompany.add(nameCompanyKey);

    return true;
  }

  acceptBatch(prospects: DiscoveryProspect[]): DiscoveryProspect[] {
    const accepted: DiscoveryProspect[] = [];
    for (const p of prospects) {
      if (this.accept(p)) {
        accepted.push(p);
      }
    }
    return accepted;
  }
}

function makeNameDomainKey(
  p: DiscoveryProspect,
  resolvedDomain?: string,
): string | undefined {
  const first = p.first_name?.toLowerCase().trim();
  const last = p.last_name?.toLowerCase().trim();
  const domain =
    resolvedDomain ?? p.organization?.primary_domain?.toLowerCase().trim();

  if (!first || !last || !domain) return undefined;
  return `${first}|${last}|${domain}`;
}

function makeNameCompanyKey(p: DiscoveryProspect): string | undefined {
  const first = p.first_name?.toLowerCase().trim();
  const last = p.last_name?.toLowerCase().trim();
  const company = p.organization?.name
    ?.toLowerCase()
    .replace(/\b(inc|llc|ltd|corp|corporation|co|company)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();

  if (!first || !last || !company) return undefined;
  return `${first}|${last}|${company}`;
}

export function deduplicateProspects(
  providerResults: DiscoveryProviderResult[],
  query?: DiscoveryQuery,
): DiscoveryProspect[] {
  const deduplicator = new ProspectDeduplicator(query);
  const unique: DiscoveryProspect[] = [];

  for (const result of providerResults) {
    unique.push(...deduplicator.acceptBatch(result.prospects));
  }

  return unique;
}

// ─── Core Staged Discovery Orchestrator (DI-Testable) ───────────────

export async function _runStagedDiscoveryCore(
  query: DiscoveryQuery,
  deps: DiscoveryOrchestratorDeps,
): Promise<DiscoveryResult> {
  const log = deps.log ?? logger;
  const providers = deps.providers;
  const persistence = deps.persistence;

  if (providers.length === 0) {
    throw new Error(
      "[discovery] No discovery providers registered. " +
        "Register at least one provider before calling runDiscovery().",
    );
  }

  const deduplicator = new ProspectDeduplicator(query);
  const uniqueProspects: DiscoveryProspect[] = [];
  const providerResults: DiscoveryProviderResult[] = [];
  const failedProviders: string[] = [];
  const skippedProviders: string[] = [];

  let earlyStopped = false;
  let totalEstimatedCostCents = 0;
  let totalCreditsUsed = 0;
  let succeededProvidersCount = 0;
  let availableProvidersCount = 0;

  const oversampleMultiplier =
    typeof query.oversampleMultiplier === "number" &&
    Number.isFinite(query.oversampleMultiplier) &&
    query.oversampleMultiplier > 1
      ? query.oversampleMultiplier
      : 1;
  const targetPoolSize = Math.ceil(query.limit * oversampleMultiplier);
  const yieldEvaluator =
    query.assessCandidateYield ?? estimateProspectContactableYield;

  // Partition providers into Stage 1 (Tier 0/1 cheap sources) and Stage 2 (Tier 2/3 gap-fill sources).
  // Note: if a custom provider omits `tier`, it defaults to Stage 1 (tier 1).
  const stage1Providers = providers.filter((p) => (p.tier ?? 1) <= 1);
  const stage2Providers = [...providers.filter((p) => (p.tier ?? 1) >= 2)].sort(
    (a, b) =>
      (a.estimatedCostPerProspectCents ?? 0) -
      (b.estimatedCostPerProspectCents ?? 0),
  );

  // ── STAGE 1: Low-Cost Public & Connected Discovery (Parallel) ─────
  const availableStage1: DiscoveryProvider[] = [];
  for (const provider of stage1Providers) {
    const ok = await provider.isAvailable(query);
    if (!ok) {
      skippedProviders.push(provider.name);
      providerResults.push({
        provider: provider.name,
        tier: provider.tier ?? 1,
        status: "unavailable",
        prospects: [],
        uniqueAdded: 0,
        creditsUsed: 0,
        estimatedCostCents: 0,
        durationMs: 0,
      });
      log.info(
        { provider: provider.name },
        "[discovery] Stage 1 provider skipped — not available",
      );
    } else {
      availableProvidersCount++;
      availableStage1.push(provider);
    }
  }

  if (availableStage1.length > 0) {
    const stage1Query: DiscoveryQuery =
      targetPoolSize !== query.limit
        ? { ...query, limit: targetPoolSize }
        : query;
    const settledStage1 = await Promise.allSettled(
      availableStage1.map(async (provider) => {
        const t0 = Date.now();
        try {
          const result = await provider.search(stage1Query);
          const durationMs = Date.now() - t0;
          return { provider, result, durationMs };
        } catch (err) {
          const durationMs = Date.now() - t0;
          const message = err instanceof Error ? err.message : String(err);
          log.error(
            { provider: provider.name, durationMs, err: message },
            "[discovery] Stage 1 provider search FAILED — not treated as zero results",
          );
          throw Object.assign(
            err instanceof Error ? err : new Error(message),
            { _durationMs: durationMs },
          );
        }
      }),
    );

    for (let i = 0; i < settledStage1.length; i++) {
      const outcome = settledStage1[i];
      const provider = availableStage1[i];

      if (outcome.status === "fulfilled") {
        succeededProvidersCount++;
        const { result, durationMs } = outcome.value;
        const accepted = deduplicator.acceptBatch(result.prospects);
        uniqueProspects.push(...accepted);

        const cost = result.estimatedCostCents ?? 0;
        const credits = result.creditsUsed ?? 0;
        totalEstimatedCostCents += cost;
        totalCreditsUsed += credits;

        const enrichedResult: DiscoveryProviderResult = {
          ...result,
          provider: provider.name,
          tier: provider.tier ?? 1,
          status: result.prospects.length > 0 ? "ok" : "empty",
          uniqueAdded: accepted.length,
          creditsUsed: credits,
          estimatedCostCents: cost,
          durationMs,
        };
        providerResults.push(enrichedResult);

        log.info(
          {
            provider: provider.name,
            rawCount: result.prospects.length,
            uniqueAdded: accepted.length,
            poolSize: uniqueProspects.length,
            targetLimit: query.limit,
            durationMs,
          },
          "[discovery] Stage 1 provider complete",
        );
      } else {
        const err = outcome.reason;
        const message = err instanceof Error ? err.message : String(err);
        const durationMs =
          typeof (err as { _durationMs?: number })?._durationMs === "number"
            ? (err as { _durationMs: number })._durationMs
            : 0;

        failedProviders.push(provider.name);
        providerResults.push({
          provider: provider.name,
          tier: provider.tier ?? 1,
          status: "failed",
          prospects: [],
          uniqueAdded: 0,
          creditsUsed: 0,
          estimatedCostCents: 0,
          durationMs,
          error: message,
        });
      }
    }
  }

  // ── STAGE 2: Paid / People-DB Gap-Fill (Sequential, Shortfall-Capped) ──
  const hasBudgetLimit =
    query.enrichmentBudgetCents != null && query.enrichmentBudgetCents > 0;

  for (const provider of stage2Providers) {
    const currentYield = uniqueProspects.reduce(
      (sum, p) => sum + yieldEvaluator(p),
      0,
    );
    const rawShortfall = Math.max(0, targetPoolSize - uniqueProspects.length);
    const yieldShortfall =
      typeof query.targetQualifiedContactable === "number" &&
      query.targetQualifiedContactable > 0
        ? Math.ceil(
            Math.max(0, query.targetQualifiedContactable - currentYield),
          )
        : 0;
    const shortfall = Math.max(rawShortfall, yieldShortfall);

    // Early stop: Stage 1 (or earlier Stage 2 provider) satisfied both the pool target
    // and any required qualified, contactable lead yield target!
    if (shortfall <= 0) {
      earlyStopped = true;
      skippedProviders.push(provider.name);
      providerResults.push({
        provider: provider.name,
        tier: provider.tier ?? 3,
        status: "skipped_early_stop",
        prospects: [],
        uniqueAdded: 0,
        creditsUsed: 0,
        estimatedCostCents: 0,
        durationMs: 0,
      });
      log.info(
        {
          provider: provider.name,
          poolSize: uniqueProspects.length,
          targetPoolSize,
          currentYield: Number(currentYield.toFixed(2)),
          targetQualifiedContactable: query.targetQualifiedContactable ?? null,
        },
        "[discovery] Skipping paid/gap-fill provider — candidate pool and contactable yield meet target",
      );
      continue;
    }

    const available = await provider.isAvailable(query);
    if (!available) {
      skippedProviders.push(provider.name);
      providerResults.push({
        provider: provider.name,
        tier: provider.tier ?? 3,
        status: "unavailable",
        prospects: [],
        uniqueAdded: 0,
        creditsUsed: 0,
        estimatedCostCents: 0,
        durationMs: 0,
      });
      log.info(
        { provider: provider.name },
        "[discovery] Stage 2 provider skipped — not available or capability quarantined",
      );
      continue;
    }

    availableProvidersCount++;

    // Enforce campaign budget cap before calling credit-consuming discovery sources
    const unitCostCents = provider.estimatedCostPerProspectCents ?? 0;
    let effectiveLimit = shortfall;

    if (hasBudgetLimit && unitCostCents > 0) {
      const remainingBudgetCents = Math.max(
        0,
        query.enrichmentBudgetCents! - totalEstimatedCostCents,
      );
      const maxAffordable = Math.floor(remainingBudgetCents / unitCostCents);

      if (maxAffordable <= 0) {
        skippedProviders.push(provider.name);
        providerResults.push({
          provider: provider.name,
          tier: provider.tier ?? 3,
          status: "skipped_budget",
          prospects: [],
          uniqueAdded: 0,
          creditsUsed: 0,
          estimatedCostCents: 0,
          durationMs: 0,
        });
        log.info(
          {
            provider: provider.name,
            remainingBudgetCents,
            unitCostCents,
          },
          "[discovery] Stage 2 provider skipped — insufficient campaign budget",
        );
        continue;
      }

      effectiveLimit = Math.min(shortfall, maxAffordable);
    }

    const t0 = Date.now();
    try {
      const result = await provider.search({
        ...query,
        limit: effectiveLimit,
      });
      const durationMs = Date.now() - t0;
      succeededProvidersCount++;

      const accepted = deduplicator.acceptBatch(result.prospects);
      uniqueProspects.push(...accepted);

      const credits =
        result.creditsUsed ??
        (unitCostCents > 0 ? result.prospects.length : 0);
      const cost =
        result.estimatedCostCents ?? credits * unitCostCents;
      totalCreditsUsed += credits;
      totalEstimatedCostCents += cost;

      providerResults.push({
        ...result,
        provider: provider.name,
        tier: provider.tier ?? 3,
        status: result.prospects.length > 0 ? "ok" : "empty",
        uniqueAdded: accepted.length,
        creditsUsed: credits,
        estimatedCostCents: cost,
        durationMs,
      });

      log.info(
        {
          provider: provider.name,
          requestedShortfall: effectiveLimit,
          rawCount: result.prospects.length,
          uniqueAdded: accepted.length,
          poolSize: uniqueProspects.length,
          costCents: cost,
          durationMs,
        },
        "[discovery] Stage 2 gap-fill provider complete",
      );
    } catch (err) {
      const durationMs = Date.now() - t0;
      const message = err instanceof Error ? err.message : String(err);
      failedProviders.push(provider.name);
      providerResults.push({
        provider: provider.name,
        tier: provider.tier ?? 3,
        status: "failed",
        prospects: [],
        uniqueAdded: 0,
        creditsUsed: 0,
        estimatedCostCents: 0,
        durationMs,
        error: message,
      });
      log.error(
        { provider: provider.name, durationMs, err: message },
        "[discovery] Stage 2 provider search FAILED — not treated as zero results",
      );
    }
  }

  // ── Outcome Validation & Telemetry ─────────────────────────────────
  const querySummary = `ICP: ${query.icpDescription.slice(0, 120)} | Industry: ${
    query.targetIndustry ?? "any"
  } | Region: ${query.targetRegion ?? "any"}`;

  if (availableProvidersCount === 0 && succeededProvidersCount === 0) {
    const errorMsg =
      "[discovery] No discovery providers are available. " +
      "Configure at least one active discovery API key (SERPER_API_KEY, APOLLO_API_KEY(S), or PDL_API_KEY) " +
      "to enable lead discovery.";

    if (query.campaignId && persistence) {
      await persistence.recordRun({
        campaignId: query.campaignId,
        query: querySummary,
        status: "FAILED",
        companiesFound: 0,
        leadsFound: 0,
        signalsFound: 0,
        errorMessage: errorMsg,
        metadata: {
          providerResults,
          failedProviders,
          skippedProviders,
          earlyStopped,
          totalEstimatedCostCents,
          totalCreditsUsed,
        },
      });
    }

    throw new Error(errorMsg);
  }

  if (succeededProvidersCount === 0) {
    const errorMsg =
      `[discovery] All attempted discovery providers failed: [${failedProviders.join(", ")}]. ` +
      "Cannot proceed — this is NOT a zero-results search. " +
      "Check provider API keys, plan entitlements, rate limits, and network connectivity.";

    if (query.campaignId && persistence) {
      await persistence.recordRun({
        campaignId: query.campaignId,
        query: querySummary,
        status: "FAILED",
        companiesFound: 0,
        leadsFound: 0,
        signalsFound: 0,
        errorMessage: errorMsg,
        metadata: {
          providerResults,
          failedProviders,
          skippedProviders,
          earlyStopped,
          totalEstimatedCostCents,
          totalCreditsUsed,
        },
      });
    }

    throw new Error(errorMsg);
  }

  const limited = uniqueProspects.slice(0, targetPoolSize);
  const estimatedContactableYield = Number(
    limited.reduce((sum, p) => sum + yieldEvaluator(p), 0).toFixed(2),
  );
  const overallStatus: DiscoveryResult["status"] =
    failedProviders.length > 0
      ? "PARTIAL"
      : limited.length > 0
        ? "COMPLETED"
        : "EMPTY";

  const uniqueCompanies = new Set(
    limited
      .map(
        (p) =>
          p.organization?.primary_domain?.toLowerCase() ||
          p.organization?.name?.toLowerCase(),
      )
      .filter(Boolean),
  );
  const signalsFound = limited.reduce(
    (sum, p) => sum + (p._signals?.length ?? 0),
    0,
  );

  if (query.campaignId && persistence) {
    await persistence.recordRun({
      campaignId: query.campaignId,
      query: querySummary,
      status: overallStatus === "EMPTY" ? "COMPLETED" : overallStatus,
      companiesFound: uniqueCompanies.size,
      leadsFound: limited.length,
      signalsFound,
      ...(failedProviders.length > 0
        ? {
            errorMessage: `Partial discovery — failed providers: ${failedProviders.join(", ")}`,
          }
        : {}),
      metadata: {
        overallStatus,
        earlyStopped,
        totalEstimatedCostCents,
        totalCreditsUsed,
        estimatedContactableYield,
        targetPoolSize,
        targetQualifiedContactable: query.targetQualifiedContactable ?? null,
        failedProviders,
        skippedProviders,
        providers: providerResults.map((r) => ({
          provider: r.provider,
          tier: r.tier,
          status: r.status,
          rawCount: r.prospects.length,
          uniqueAdded: r.uniqueAdded ?? 0,
          creditsUsed: r.creditsUsed ?? 0,
          estimatedCostCents: r.estimatedCostCents ?? 0,
          durationMs: r.durationMs ?? 0,
          error: r.error,
        })),
      },
    });
  }

  log.info(
    {
      status: overallStatus,
      returned: limited.length,
      estimatedContactableYield,
      earlyStopped,
      failedProviders,
      skippedProviders,
      totalEstimatedCostCents,
      totalCreditsUsed,
    },
    "[discovery] Staged discovery orchestration complete",
  );

  return {
    status: overallStatus,
    prospects: limited,
    providerResults,
    failedProviders,
    skippedProviders,
    earlyStopped,
    totalEstimatedCostCents,
    totalCreditsUsed,
    estimatedContactableYield,
  };
}

// ─── Public Wrappers ────────────────────────────────────────────────

export async function runDiscovery(
  query: DiscoveryQuery,
  depsOverride?: Partial<DiscoveryOrchestratorDeps>,
): Promise<DiscoveryResult> {
  return _runStagedDiscoveryCore(query, {
    providers: depsOverride?.providers ?? PROVIDERS,
    persistence: depsOverride?.persistence ?? defaultPersistence,
    log: depsOverride?.log ?? logger,
  });
}

export function initDiscoveryProviders(): void {
  if (_initialised) return;
  _initialised = true;

  // Stage 1 (Tier 1 — low-cost public & connected intelligence)
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SerpXrayDiscoveryProvider } = require("./providers/serp-xray.discovery");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SerpSignalsDiscoveryProvider } = require("./providers/serp-signals.discovery");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { UnipileDiscoveryProvider } = require("./providers/unipile.discovery");

  // Stage 2 (Tier 3 — paid / gap-fill people databases)
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ApolloDiscoveryProvider } = require("./providers/apollo.discovery");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { PDLDiscoveryProvider } = require("./providers/pdl.discovery");

  registerDiscoveryProvider(new SerpXrayDiscoveryProvider());
  registerDiscoveryProvider(new SerpSignalsDiscoveryProvider());
  registerDiscoveryProvider(new UnipileDiscoveryProvider());
  registerDiscoveryProvider(new ApolloDiscoveryProvider());
  registerDiscoveryProvider(new PDLDiscoveryProvider());
}

export async function discoverProspects(
  query: DiscoveryQuery,
  depsOverride?: Partial<DiscoveryOrchestratorDeps>,
): Promise<DiscoveryResult> {
  if (!depsOverride?.providers) {
    initDiscoveryProviders();
  }
  return runDiscovery(query, depsOverride);
}
