import pLimit from "p-limit";
import { logger } from "../../logger";
import { ApiKeyVault } from "../../key-manager";
import {
  expandAtsQueryIngredients,
  buildAtsSerperQueries,
  buildGenericHiringQuery,
  extractLeadsFromSerperResults,
} from "../../../modules/gemini/discoveryLib/gemini.provider";
import {
  searchAtsPostings,
  searchHiringSignals,
  searchFundingSignals,
  searchGrowthSignals,
} from "../../../modules/gemini/discoveryLib/serper.provider";
import type { DiscoveredLead } from "../../../modules/gemini/discoveryLib/discovery.types";
import { searchSerpPeople } from "../../prospect-discovery/serp-people-search";
import { buildXrayTitleClusters } from "./serp-xray.discovery";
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
const MAX_COMPANY_PIVOTS = 4;
const PIVOT_CONCURRENCY = 2;

function mapSignalLeadToProspect(lead: DiscoveredLead): DiscoveryProspect | null {
  if (!lead.companyName?.trim()) return null;

  const websiteUrl = lead.website
    ? lead.website.startsWith("http")
      ? lead.website
      : `https://${lead.website}`
    : undefined;
  const primaryDomain = extractDomainFromUrlOrEmail(lead.website, lead.email);

  const canonicalId = buildCanonicalExternalId({
    source: "serp_signals",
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
    first_name: lead.firstName ?? undefined,
    last_name: lead.lastName ?? undefined,
    email: lead.email ?? undefined,
    title: lead.title ?? undefined,
    linkedin_url: lead.linkedinUrl ?? undefined,
    organization: {
      name: lead.companyName.trim(),
      website_url: websiteUrl,
      primary_domain: primaryDomain,
    },
    _source: "serp_signals",
    _sourceId: canonicalId,
    _confidence: lead.rawConfidence,
    _signals: [
      {
        type: lead.signalType,
        value: lead.signalValue,
        confidence: lead.rawConfidence,
        explanation: lead.explanation,
        source: lead.source,
      },
    ],
  };
}

/**
 * Tier 1 SERP Signal & Company-to-Person Discovery Provider.
 *
 * 1. Discovers high-intent companies & contacts from public ATS postings,
 *    hiring pages, funding announcements, and growth news via Serper.
 * 2. Performs a "Company -> Person Pivot" for discovered companies that
 *    lack a named contact, finding real decision-makers at those companies
 *    via LinkedIn X-Ray while preserving the underlying buying signal.
 */
export class SerpSignalsDiscoveryProvider implements DiscoveryProvider {
  readonly name = "serp_signals";
  readonly tier: CostTier = 1;
  readonly capabilities: readonly SourceCapability[] = [
    "COMPANY_DISCOVERY",
    "SIGNAL_DISCOVERY",
    "PERSON_DISCOVERY",
  ];
  readonly estimatedCostPerProspectCents = 0;

  async isAvailable(): Promise<boolean> {
    return Boolean(process.env.GEMINI_API_KEY) && (await serperVault.hasAvailableKey());
  }

  async search(query: DiscoveryQuery): Promise<DiscoveryProviderResult> {
    if (!(await this.isAvailable())) {
      throw new Error(
        "[serp_signals.discovery] SERPER_API_KEY or GEMINI_API_KEY is not available.",
      );
    }

    const industry = query.targetIndustry ?? "";
    const region = query.targetRegion ?? "";
    const currentYear = new Date().getFullYear();

    const atsIngredients = await expandAtsQueryIngredients({
      icpDescription: query.icpDescription,
      targetIndustry: industry,
    });

    const atsQueries = buildAtsSerperQueries({ ingredients: atsIngredients, region });
    const hiringQuery = buildGenericHiringQuery({
      icpDescription: query.icpDescription,
      region,
      currentYear,
    });

    const searchTasks = [
      searchAtsPostings(atsQueries, { throwOnError: true }),
      searchHiringSignals(hiringQuery, { throwOnError: true }),
      ...(industry
        ? [
            searchFundingSignals(industry, region, currentYear, { throwOnError: true }),
            searchGrowthSignals(industry, region, currentYear, { throwOnError: true }),
          ]
        : []),
    ];

    const settledSearches = await Promise.allSettled(searchTasks);
    const anySearchFulfilled = settledSearches.some((s) => s.status === "fulfilled");
    if (!anySearchFulfilled) {
      const firstReason = settledSearches.find((s) => s.status === "rejected") as
        | PromiseRejectedResult
        | undefined;
      throw firstReason?.reason instanceof Error
        ? firstReason.reason
        : new Error("[serp_signals.discovery] All Serper signal searches failed");
    }

    const atsResults =
      settledSearches[0]?.status === "fulfilled" ? settledSearches[0].value : [];
    const hiringResults =
      settledSearches[1]?.status === "fulfilled" ? settledSearches[1].value : [];
    const fundingResults =
      settledSearches[2]?.status === "fulfilled" ? settledSearches[2].value : [];
    const growthResults =
      settledSearches[3]?.status === "fulfilled" ? settledSearches[3].value : [];

    const extractedBatches = await Promise.allSettled([
      atsResults.length > 0
        ? extractLeadsFromSerperResults({
            results: atsResults,
            icpDescription: query.icpDescription,
            signalType: "HIRING_SIGNAL",
            source: "job_posting",
            enforceAtsSignal: true,
          })
        : Promise.resolve([] as DiscoveredLead[]),
      hiringResults.length > 0
        ? extractLeadsFromSerperResults({
            results: hiringResults,
            icpDescription: query.icpDescription,
            signalType: "INTENT_SIGNAL",
            source: "web_intelligence",
            enforceAtsSignal: false,
          })
        : Promise.resolve([] as DiscoveredLead[]),
      fundingResults.length > 0
        ? extractLeadsFromSerperResults({
            results: fundingResults,
            icpDescription: query.icpDescription,
            signalType: "FUNDING_SIGNAL",
            source: "funding_news",
            enforceAtsSignal: false,
          })
        : Promise.resolve([] as DiscoveredLead[]),
      growthResults.length > 0
        ? extractLeadsFromSerperResults({
            results: growthResults,
            icpDescription: query.icpDescription,
            signalType: "GROWTH_SIGNAL",
            source: "web_intelligence",
            enforceAtsSignal: false,
          })
        : Promise.resolve([] as DiscoveredLead[]),
    ]);

    const discoveredLeads: DiscoveredLead[] = [];
    for (const batch of extractedBatches) {
      if (batch.status === "fulfilled") {
        discoveredLeads.push(...batch.value);
      }
    }

    const directProspects: DiscoveryProspect[] = [];
    const companiesNeedingPersonPivot: DiscoveredLead[] = [];
    const seenPivotCompany = new Set<string>();

    for (const lead of discoveredLeads) {
      if (!lead.companyName?.trim()) continue;
      if (lead.firstName || lead.email || lead.linkedinUrl) {
        const mapped = mapSignalLeadToProspect(lead);
        if (mapped) directProspects.push(mapped);
      } else {
        const companyKey = lead.companyName.trim().toLowerCase();
        if (!seenPivotCompany.has(companyKey)) {
          seenPivotCompany.add(companyKey);
          companiesNeedingPersonPivot.push(lead);
        }
      }
    }

    // ── Stage 1c: Company -> Person Pivot for high-signal companies lacking a contact ──
    const pivotTargets = companiesNeedingPersonPivot
      .sort((a, b) => b.rawConfidence - a.rawConfidence)
      .slice(0, MAX_COMPANY_PIVOTS);

    if (pivotTargets.length > 0 && directProspects.length < query.limit) {
      const primaryTitles = buildXrayTitleClusters(query.icpDescription)[0] ?? [
        "CEO",
        "Founder",
        "VP Sales",
      ];
      const pivotLimit = pLimit(PIVOT_CONCURRENCY);

      const pivotOutcomes = await Promise.allSettled(
        pivotTargets.map((companyLead) =>
          pivotLimit(async () => {
            const people = await searchSerpPeople({
              q: companyLead.companyName,
              titles: primaryTitles,
              locations: region ? [region] : [],
              industries: [companyLead.companyName],
              numResults: 5,
            });

            return people.slice(0, 2).map((p): DiscoveryProspect => {
              const websiteUrl =
                companyLead.website ??
                (p.website
                  ? p.website.startsWith("http")
                    ? p.website
                    : `https://${p.website}`
                  : undefined);
              const primaryDomain = extractDomainFromUrlOrEmail(websiteUrl, p.email);
              const canonicalId = buildCanonicalExternalId({
                source: "serp_signals",
                sourceId: p.externalId,
                linkedinUrl: p.linkedinUrl,
                companyName: companyLead.companyName,
                domain: primaryDomain,
                firstName: p.firstName,
                lastName: p.lastName,
                title: p.title,
              });

              return {
                id: canonicalId,
                first_name: p.firstName || undefined,
                last_name: p.lastName || undefined,
                email: p.email ?? undefined,
                title: p.title || undefined,
                linkedin_url: p.linkedinUrl ?? undefined,
                organization: {
                  name: companyLead.companyName,
                  website_url: websiteUrl,
                  primary_domain: primaryDomain,
                },
                _source: "serp_signals",
                _sourceId: canonicalId,
                _confidence: companyLead.rawConfidence,
                _signals: [
                  {
                    type: companyLead.signalType,
                    value: companyLead.signalValue,
                    confidence: companyLead.rawConfidence,
                    explanation: companyLead.explanation,
                    source: companyLead.source,
                  },
                ],
              };
            });
          }),
        ),
      );

      for (const outcome of pivotOutcomes) {
        if (outcome.status === "fulfilled") {
          directProspects.push(...outcome.value);
        }
      }
    }

    logger.info(
      {
        signalLeads: discoveredLeads.length,
        pivotedCompanies: pivotTargets.length,
        finalProspects: directProspects.length,
      },
      "[serp_signals.discovery] SERP signal discovery + company pivot complete",
    );

    const baseQueriesExecuted = settledSearches.filter(
      (s) => s.status === "fulfilled",
    ).length;
    const pivotQueriesExecuted =
      pivotTargets.length > 0 && directProspects.length < query.limit
        ? pivotTargets.length
        : 0;
    const creditsUsed = baseQueriesExecuted + pivotQueriesExecuted;
    const estimatedCostCents = Math.max(0, creditsUsed);

    return {
      provider: this.name,
      tier: this.tier,
      status: directProspects.length > 0 ? "ok" : "empty",
      prospects: directProspects.slice(0, query.limit),
      totalAvailable: directProspects.length,
      creditsUsed,
      estimatedCostCents,
    };
  }
}

