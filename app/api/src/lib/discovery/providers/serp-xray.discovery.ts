import pLimit from "p-limit";
import { logger } from "../../logger";
import { ApiKeyVault } from "../../key-manager";
import { searchSerpPeople, type SerpPersonLead } from "../../prospect-discovery/serp-people-search";
import {
  buildCanonicalExternalId,
  extractDomainFromUrlOrEmail,
  type CostTier,
  type DiscoveryProspect,
  type DiscoveryProvider,
  type DiscoveryProviderResult,
  type DiscoveryQuery,
  type SourceCapability,
} from "../types";

const serperVault = new ApiKeyVault("serper", "SERPER_API_KEYS");
const MAX_XRAY_QUERIES = 3;
const XRAY_CONCURRENCY = 2;

const DEFAULT_TITLE_CLUSTERS: string[][] = [
  ["CEO", "Founder", "Co-Founder"],
  ["VP of Sales", "Head of Sales", "Chief Revenue Officer"],
  ["CTO", "VP Engineering", "Head of Product"],
];

/**
 * Extracts up to 3 complementary decision-maker title clusters from an ICP description
 * so SERP LinkedIn X-Ray can fan out across distinct queries and overcome the
 * 15-result-per-query Serper organic cap without making an extra LLM call.
 */
export function buildXrayTitleClusters(icpDescription: string): string[][] {
  const lower = icpDescription.toLowerCase();
  const clusters: string[][] = [];

  if (
    lower.includes("ceo") ||
    lower.includes("founder") ||
    lower.includes("owner") ||
    lower.includes("managing director") ||
    lower.includes("president")
  ) {
    clusters.push(["CEO", "Founder", "Co-Founder"]);
  }

  if (
    lower.includes("sales") ||
    lower.includes("revenue") ||
    lower.includes("cro") ||
    lower.includes("business development") ||
    lower.includes("gtm")
  ) {
    clusters.push(["VP Sales", "Head of Sales", "Chief Revenue Officer"]);
  }

  if (
    lower.includes("marketing") ||
    lower.includes("cmo") ||
    lower.includes("growth") ||
    lower.includes("demand gen")
  ) {
    clusters.push(["CMO", "VP Marketing", "Head of Growth"]);
  }

  if (
    lower.includes("cto") ||
    lower.includes("engineering") ||
    lower.includes("technical") ||
    lower.includes("developer") ||
    lower.includes("software")
  ) {
    clusters.push(["CTO", "VP Engineering", "Head of Engineering"]);
  }

  if (
    lower.includes("ops") ||
    lower.includes("operations") ||
    lower.includes("coo") ||
    lower.includes("finance") ||
    lower.includes("cfo")
  ) {
    clusters.push(["COO", "CFO", "VP Operations"]);
  }

  if (clusters.length === 0) {
    return DEFAULT_TITLE_CLUSTERS;
  }

  // Ensure at least 2 clusters for decent recall when limit > 12
  if (clusters.length === 1) {
    clusters.push(["CEO", "Founder", "Managing Director"]);
  }

  return clusters.slice(0, MAX_XRAY_QUERIES);
}

function mapSerpLeadToProspect(lead: SerpPersonLead): DiscoveryProspect {
  const websiteUrl = lead.website
    ? lead.website.startsWith("http")
      ? lead.website
      : `https://${lead.website}`
    : undefined;
  const primaryDomain = extractDomainFromUrlOrEmail(lead.website, lead.email);
  const canonicalId = buildCanonicalExternalId({
    source: "serp_xray",
    sourceId: lead.externalId,
    linkedinUrl: lead.linkedinUrl,
    companyName: lead.companyName,
    domain: primaryDomain,
    firstName: lead.firstName,
    lastName: lead.lastName,
    title: lead.title,
  });

  return {
    id: canonicalId,
    first_name: lead.firstName || undefined,
    last_name: lead.lastName || undefined,
    email: lead.email ?? undefined,
    title: lead.title || undefined,
    linkedin_url: lead.linkedinUrl ?? undefined,
    organization: {
      name: lead.companyName || undefined,
      website_url: websiteUrl,
      primary_domain: primaryDomain,
    },
    _source: "serp_xray",
    _sourceId: canonicalId,
    _confidence: lead.qualificationScore ?? 0.88,
    _signals: lead.signals?.map((s) => ({
      type: s.signalType,
      value: s.explanation,
      confidence: s.confidence,
      explanation: s.explanation,
      source: "serp_xray",
    })),
  };
}

export class SerpXrayDiscoveryProvider implements DiscoveryProvider {
  readonly name = "serp_xray";
  readonly tier: CostTier = 1;
  readonly capabilities: readonly SourceCapability[] = ["PERSON_DISCOVERY"];
  readonly estimatedCostPerProspectCents = 0;

  async isAvailable(): Promise<boolean> {
    return serperVault.hasAvailableKey();
  }

  async search(query: DiscoveryQuery): Promise<DiscoveryProviderResult> {
    if (!(await this.isAvailable())) {
      throw new Error(
        "[serp_xray.discovery] SERPER_API_KEY is not configured or all keys are quarantined.",
      );
    }

    const clusters = buildXrayTitleClusters(query.icpDescription);
    const neededClusters = query.limit <= 10 ? clusters.slice(0, 1) : clusters;
    const limiter = pLimit(XRAY_CONCURRENCY);

    const settled = await Promise.allSettled(
      neededClusters.map((titles) =>
        limiter(() =>
          searchSerpPeople({
            q: query.icpDescription,
            titles,
            locations: query.targetRegion ? [query.targetRegion] : [],
            industries: query.targetIndustry ? [query.targetIndustry] : [],
            numResults: Math.min(20, Math.max(10, query.limit)),
          }),
        ),
      ),
    );

    const prospects: DiscoveryProspect[] = [];
    let succeededCount = 0;
    let lastError: unknown = null;

    for (const outcome of settled) {
      if (outcome.status === "fulfilled") {
        succeededCount++;
        for (const lead of outcome.value) {
          prospects.push(mapSerpLeadToProspect(lead));
        }
      } else {
        lastError = outcome.reason;
      }
    }

    if (succeededCount === 0 && lastError) {
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    }

    logger.info(
      {
        queriesRun: neededClusters.length,
        queriesSucceeded: succeededCount,
        rawProspects: prospects.length,
      },
      "[serp_xray.discovery] SERP LinkedIn X-Ray search complete",
    );

    const creditsUsed = succeededCount;
    const estimatedCostCents = Math.max(0, succeededCount);

    return {
      provider: this.name,
      tier: this.tier,
      status: prospects.length > 0 ? "ok" : "empty",
      prospects: prospects.slice(0, query.limit),
      totalAvailable: prospects.length,
      creditsUsed,
      estimatedCostCents,
    };
  }
}

