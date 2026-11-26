import { logger } from "../../logger";
import { ApiKeyVault } from "../../key-manager";
import {
  buildCanonicalExternalId,
  extractDomainFromUrlOrEmail,
  type CostTier,
  type DiscoveryProvider,
  type DiscoveryProviderResult,
  type DiscoveryProspect,
  type DiscoveryQuery,
  type SourceCapability,
} from "../types";

const APOLLO_SEARCH_TIMEOUT_MS = 90_000;
const apolloSearchVault = new ApiKeyVault("apollo-research", "APOLLO_API_KEYS");

/**
 * Apollo discovery provider (Stage 2 / Tier 3 gap-fill).
 *
 * Uses shared capability-scoped quarantine (`"search"`) so if Apollo
 * returns HTTP 403 (e.g. Free plan without People Search entitlement),
 * `isAvailable()` immediately returns false while the key is quarantined.
 */
export class ApolloDiscoveryProvider implements DiscoveryProvider {
  readonly name = "apollo";
  readonly tier: CostTier = 3;
  readonly capabilities: readonly SourceCapability[] = ["PERSON_DISCOVERY"];
  readonly estimatedCostPerProspectCents = 1;

  async isAvailable(): Promise<boolean> {
    return apolloSearchVault.hasAvailableKey("search");
  }

  async search(query: DiscoveryQuery): Promise<DiscoveryProviderResult> {
    if (!(await this.isAvailable())) {
      throw new Error(
        "[apollo.discovery] APOLLO_API_KEY(S) is not configured or search capability is quarantined.",
      );
    }

    const { searchApollo } = await import(
      "../../../modules/gemini/gemini.agent"
    );

    const rawContacts = await Promise.race([
      searchApollo({
        icpDescription: query.icpDescription,
        targetIndustry: query.targetIndustry,
        targetRegion: query.targetRegion,
        limit: query.limit,
      }),
      new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                `[apollo.discovery] Search timed out after ${APOLLO_SEARCH_TIMEOUT_MS / 1000}s`,
              ),
            ),
          APOLLO_SEARCH_TIMEOUT_MS,
        ),
      ),
    ]);

    logger.info(
      { count: rawContacts.length },
      "[apollo.discovery] Raw contacts from Apollo",
    );

    const prospects: DiscoveryProspect[] = rawContacts.map((c: any) => {
      const cleanLastName =
        typeof c.last_name === "string" && !c.last_name.includes("*")
          ? c.last_name
          : undefined;
      const primaryDomain =
        c.organization?.primary_domain ??
        extractDomainFromUrlOrEmail(c.organization?.website_url, c.email);
      const canonicalId = buildCanonicalExternalId({
        source: "apollo",
        sourceId: c.id,
        linkedinUrl: c.linkedin_url,
        companyName: c.organization?.name,
        domain: primaryDomain,
        firstName: c.first_name,
        lastName: cleanLastName,
        title: c.title,
      });

      return {
        id: canonicalId,
        first_name: c.first_name ?? undefined,
        last_name: cleanLastName,
        email: c.email ?? undefined,
        title: c.title ?? undefined,
        linkedin_url: c.linkedin_url ?? undefined,
        organization: c.organization
          ? {
              name: c.organization.name ?? undefined,
              website_url: c.organization.website_url ?? undefined,
              primary_domain: primaryDomain,
            }
          : undefined,
        _source: "apollo",
        _sourceId: String(c.id ?? canonicalId),
        _confidence: 0.9,
      };
    });

    const pagesEstimated = Math.max(1, Math.ceil(rawContacts.length / 25));

    return {
      provider: "apollo",
      tier: this.tier,
      status: prospects.length > 0 ? "ok" : "empty",
      prospects,
      totalAvailable: rawContacts.length,
      creditsUsed: pagesEstimated,
      estimatedCostCents: pagesEstimated,
    };
  }
}
