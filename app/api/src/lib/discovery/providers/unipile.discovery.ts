import { logger } from "../../logger";
import { createLinkedInProvider } from "../../linkedIn";
import { buildXrayTitleClusters } from "./serp-xray.discovery";
import {
  buildCanonicalExternalId,
  type CostTier,
  type DiscoveryProspect,
  type DiscoveryProvider,
  type DiscoveryProviderResult,
  type DiscoveryQuery,
  type SourceCapability,
} from "../types";

/**
 * Unipile LinkedIn People Discovery Provider (Tier 1).
 *
 * Activated only when the campaign has a connected `linkedInAccountId`
 * and Unipile credentials (`UNIPILE_API_KEY` + `UNIPILE_BASE_URL`) are configured.
 */
export class UnipileDiscoveryProvider implements DiscoveryProvider {
  readonly name = "unipile";
  readonly tier: CostTier = 1;
  readonly capabilities: readonly SourceCapability[] = ["PERSON_DISCOVERY"];
  readonly estimatedCostPerProspectCents = 0;

  isAvailable(query?: DiscoveryQuery): boolean {
    return Boolean(
      process.env.UNIPILE_API_KEY &&
        process.env.UNIPILE_BASE_URL &&
        query?.campaignId &&
        query?.linkedInAccountId,
    );
  }

  async search(query: DiscoveryQuery): Promise<DiscoveryProviderResult> {
    if (!this.isAvailable(query) || !query.campaignId) {
      throw new Error(
        "[unipile.discovery] Unipile is not configured or campaign has no linkedInAccountId.",
      );
    }

    const linkedin = await createLinkedInProvider(query.campaignId);
    if (!linkedin) {
      throw new Error(
        `[unipile.discovery] Could not initialize LinkedIn provider for campaign ${query.campaignId}`,
      );
    }

    const { provider, account } = linkedin;
    const primaryTitles = buildXrayTitleClusters(query.icpDescription)[0] ?? [
      "CEO",
      "Founder",
    ];
    const keywords = [
      primaryTitles[0],
      query.targetIndustry ?? "",
      query.targetRegion ?? "",
    ]
      .filter(Boolean)
      .join(" ")
      .trim();

    const searchUrl = `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(
      keywords || query.icpDescription.slice(0, 60),
    )}`;

    const result = await provider.searchPeople(account, { queryUrl: searchUrl });
    const prospects: DiscoveryProspect[] = [];

    for (const item of result.items ?? []) {
      if (!item.profileUrl || !item.company) continue;
      const canonicalId = buildCanonicalExternalId({
        source: "unipile",
        linkedinUrl: item.profileUrl,
        companyName: item.company,
        firstName: item.firstName,
        lastName: item.lastName,
        title: item.title,
      });

      prospects.push({
        id: canonicalId,
        first_name: item.firstName ?? undefined,
        last_name: item.lastName ?? undefined,
        title: item.title ?? item.headline ?? undefined,
        linkedin_url: item.profileUrl,
        organization: {
          name: item.company,
        },
        _source: "unipile",
        _sourceId: canonicalId,
        _confidence: 0.85,
      });
    }

    logger.info(
      { campaignId: query.campaignId, count: prospects.length },
      "[unipile.discovery] Unipile LinkedIn search complete",
    );

    return {
      provider: this.name,
      tier: this.tier,
      status: prospects.length > 0 ? "ok" : "empty",
      prospects: prospects.slice(0, query.limit),
      totalAvailable: prospects.length,
      creditsUsed: 1,
      estimatedCostCents: 1,
    };
  }
}

