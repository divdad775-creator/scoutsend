import { createHash } from "crypto";

/**
 * Discovery Orchestrator types & canonical identity helpers.
 *
 * Separates lead discovery from enrichment while assigning each source
 * an explicit capability set, cost tier, availability check, and
 * structured execution status ("ok" | "empty" | "unavailable" |
 * "skipped_early_stop" | "skipped_budget" | "failed").
 *
 * Key invariant: a failed provider MUST throw or report status="failed" —
 * it must NEVER masquerade as a successful search with 0 results.
 */

export type SourceCapability =
  | "PERSON_DISCOVERY"
  | "COMPANY_DISCOVERY"
  | "SIGNAL_DISCOVERY"
  | "COMPANY_ENRICHMENT"
  | "CONTACT_DISCOVERY"
  | "EMAIL_VERIFICATION";

/**
 * Economic cost tiers:
 * - Tier 0: $0 (local DB cache, sibling pattern, robots-compliant website crawler)
 * - Tier 1: <0.2¢ / subscription (Serper LinkedIn X-Ray, Serper ATS/Funding/Growth signals, Unipile)
 * - Tier 2: 2–3¢ (Hunter, ZeroBounce, Apify batch cache)
 * - Tier 3: 5–10¢ (Apollo People Search + Bulk Match, PDL Person Search)
 */
export type CostTier = 0 | 1 | 2 | 3;

export type SourceExecutionStatus =
  | "ok"
  | "empty"
  | "unavailable"
  | "skipped_early_stop"
  | "skipped_budget"
  | "failed";

// ─── Query ──────────────────────────────────────────────────────────

export interface DiscoveryQuery {
  /** Free-text ICP description used by filter/query extraction. */
  icpDescription: string;

  /** Target industry (e.g. "SaaS", "FinTech"). */
  targetIndustry?: string;

  /** Target geographic region. */
  targetRegion?: string;

  /** Maximum number of unique prospects needed. */
  limit: number;

  /**
   * Optional oversampling multiplier (>= 1) applied to `limit` when determining
   * how many candidate prospects to gather before Stage 2 early-stops.
   */
  oversampleMultiplier?: number;

  /**
   * Optional deliberate aggregate candidate limit across all providers.
   * When omitted, defaults to `ceil(limit * oversampleMultiplier)` plus any
   * net-new paid Stage 2 gap-fill prospects added to meet `targetContactableYield`.
   */
  maxCandidates?: number;

  /**
   * Optional soft cap of candidates per company/domain before a progressive
   * concentration penalty diversifies ranking across companies (default: 2).
   */
  maxPerCompanySoftCap?: number;

  /**
   * Optional minimum estimated contactability yield required before Stage 2
   * early-stops. This measures identity/email reachability, not ICP qualification.
   */
  targetContactableYield?: number;

  /**
   * Optional custom contactability-yield estimator (0–1) per prospect.
   * Defaults to `estimateProspectContactableYield`.
   */
  assessContactabilityYield?: (prospect: DiscoveryProspect) => number;

  /** Optional campaign context for telemetry, budget & Unipile LinkedIn. */
  campaignId?: string;
  linkedInAccountId?: string | null;
  enrichmentBudgetCents?: number | null;

  /** Optional pre-loaded deduplication sets so early-stop counts only net-new leads. */
  existingExternalIds?: ReadonlySet<string>;
  existingEmails?: ReadonlySet<string>;
  suppressedEmails?: ReadonlySet<string>;
  suppressedDomains?: ReadonlySet<string>;
}

// ─── Prospect ───────────────────────────────────────────────────────

export interface DiscoverySignalItem {
  type: string;
  value: string;
  confidence: number;
  explanation: string;
  source?: string;
}

export interface DiscoverySecondaryProviderId {
  source: string;
  sourceId: string;
  qualifiedId: string;
  canonicalId?: string;
}

export interface DiscoveryEmailCandidate {
  email: string;
  source: string;
  sourceId?: string;
  isPrimary?: boolean;
  conflicted?: boolean;
}

export interface DiscoveryIdentityConflict {
  reason:
    | "CONFLICTING_LINKEDIN_SLUGS"
    | "CONFLICTING_PERSON_NAMES_ON_SHARED_EMAIL"
    | "CONFLICTING_SAME_PROVIDER_IDS"
    | "MULTIPLE_EMAILS_FOR_PROSPECT";
  matchedOn: "qualified_id" | "linkedin_url" | "email";
  existingValue?: string;
  incomingValue?: string;
  incomingSource: string;
  incomingSourceId: string;
  incomingCanonicalId?: string;
}

export interface DiscoveryReviewSignal {
  type:
    | "SAME_NAME_AT_COMPANY"
    | "SAME_NAME_AT_DOMAIN"
    | "CONFLICTING_IDENTITY";
  detail: string;
  relatedProspectId?: string;
  relatedSource?: string;
  relatedSourceId?: string;
}

export interface DiscoveryProvenance {
  primarySource: string;
  primarySourceId: string;
  primaryQualifiedId?: string;
  mergedSources: string[];
  secondaryProviderIds: DiscoverySecondaryProviderId[];
  emailCandidates: DiscoveryEmailCandidate[];
  identityConflicts: DiscoveryIdentityConflict[];
  reviewSignals: DiscoveryReviewSignal[];
}

export interface ProspectRankBreakdown {
  /** Final composite score in [0, 1] after company-concentration adjustment. */
  totalScore: number;
  /** Composite score in [0, 1] before company-concentration adjustment. */
  baseScore: number;
  /** Reachability/contactability yield score in [0, 1]. */
  contactabilityScore: number;
  /** Pre-discovered buying signal strength in [0, 1]. */
  signalScore: number;
  /** Cross-provider merge & email corroboration score in [0, 1]. */
  corroborationScore: number;
  /** Identity and organization field completeness in [0, 1]. */
  completenessScore: number;
  /** Provider confidence & paid gap-fill weight in [0, 1]. */
  sourceConfidenceScore: number;
  /** Penalty >= 0 applied beyond `maxPerCompanySoftCap` contacts at one company. */
  companyConcentrationPenalty: number;
  /** Penalty >= 0 applied when unresolved hard identity conflicts exist. */
  identityConflictPenalty: number;
  /** True when discovered or corroborated by a paid Stage 2 source. */
  isPaidProspect: boolean;
  /** 1-based ordinal of this candidate within its company/domain group. */
  companyRankOrdinal: number;
}

/**
 * Normalised prospect returned by any discovery provider.
 *
 * Compatible with the ApolloContact shape in gemini.agent.ts while carrying
 * canonical provenance (`_source`, `_sourceId`) and optional pre-discovered
 * signals (`_signals`).
 */
export interface DiscoveryProspect {
  /** Canonical deterministic ID (e.g. "apollo:123", "pdl:456", "li:janedoe", "serp:a1b2..."). */
  id: string;

  first_name?: string;
  last_name?: string;
  email?: string;
  title?: string;
  linkedin_url?: string;

  organization?: {
    name?: string;
    website_url?: string;
    primary_domain?: string;
  };

  /** Provider that discovered this prospect (e.g. "serp_xray", "serp_signals", "apollo", "pdl", "unipile"). */
  _source: string;

  /** Raw provider-specific ID preserved for provider-specific follow-ups (e.g. Apollo bulk_match). */
  _sourceId: string;

  /** Optional discovery confidence (0–1). */
  _confidence?: number;

  /** Optional signals discovered alongside the prospect. */
  _signals?: DiscoverySignalItem[];

  /** Optional cross-provider merge, candidate-email, conflict, and review provenance. */
  _provenance?: DiscoveryProvenance;

  /** Optional deterministic pre-scoring rank score in [0, 1]. */
  _rankScore?: number;

  /** Optional breakdown of pre-scoring rank components. */
  _rankBreakdown?: ProspectRankBreakdown;
}

// ─── Result ─────────────────────────────────────────────────────────

export interface DiscoveryProviderResult {
  provider: string;
  status?: SourceExecutionStatus;
  tier?: CostTier;
  prospects: DiscoveryProspect[];
  uniqueAdded?: number;
  mergedExisting?: number;
  totalAvailable?: number;
  creditsUsed?: number;
  estimatedCostCents?: number;
  durationMs?: number;
  error?: string;
}

export interface DiscoveryResult {
  status: "COMPLETED" | "PARTIAL" | "FAILED" | "EMPTY";
  prospects: DiscoveryProspect[];
  providerResults: DiscoveryProviderResult[];
  failedProviders: string[];
  skippedProviders: string[];
  earlyStopped: boolean;
  totalEstimatedCostCents: number;
  totalCreditsUsed: number;
  estimatedContactableYield?: number;
  totalUniqueDiscovered?: number;
  droppedByCandidateLimit?: number;
}

// ─── Provider interface ─────────────────────────────────────────────

export interface DiscoveryProvider {
  readonly name: string;
  readonly tier?: CostTier;
  readonly capabilities?: readonly SourceCapability[];
  readonly estimatedCostPerProspectCents?: number;

  /**
   * Returns true when the provider has credentials configured and is
   * not quarantined in ApiKeyVault / circuit breaker.
   */
  isAvailable(query?: DiscoveryQuery): boolean | Promise<boolean>;

  /**
   * Search for prospects matching the query.
   *
   * MUST throw on auth errors, network timeouts, or non-OK HTTP status codes.
   * Returning an empty array means "searched OK, found zero matches."
   */
  search(query: DiscoveryQuery): Promise<DiscoveryProviderResult>;
}

// ─── Canonical Identity & URL Helpers ───────────────────────────────

export function normaliseLinkedInUrl(url?: string | null): string | undefined {
  if (!url || typeof url !== "string") return undefined;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  return trimmed
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/\?.*$/, "")
    .replace(/#.*$/, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

export function extractLinkedInProfileSlug(url?: string | null): string | null {
  if (!url || typeof url !== "string") return null;
  const match = url.match(/(?:https?:\/\/)?(?:www\.)?linkedin\.com\/in\/([a-zA-Z0-9_-]+)/i);
  return match?.[1] ? match[1].toLowerCase() : null;
}

export function extractDomainFromUrlOrEmail(
  websiteUrl?: string | null,
  email?: string | null,
): string | undefined {
  if (websiteUrl && typeof websiteUrl === "string") {
    const trimmed = websiteUrl.trim();
    if (trimmed) {
      try {
        const parsed = new URL(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`);
        const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
        if (host && host.includes(".")) return host;
      } catch {
        // fall through
      }
    }
  }
  if (email && typeof email === "string" && email.includes("@")) {
    const host = email.split("@")[1]?.trim().toLowerCase();
    if (host && host.includes(".")) return host;
  }
  return undefined;
}

/**
 * Generates a collision-free, deterministic, provider-namespaced externalId
 * suitable for `@@unique([campaignId, externalId])` on the Lead table.
 */
export function buildCanonicalExternalId(params: {
  source: string;
  sourceId?: string | null;
  linkedinUrl?: string | null;
  companyName?: string | null;
  domain?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  title?: string | null;
}): string {
  const src = params.source.trim().toLowerCase();
  const rawId = typeof params.sourceId === "string" ? params.sourceId.trim() : "";

  if ((src === "apollo" || src === "apollo_search") && rawId) {
    const clean = rawId.replace(/^apollo:/i, "");
    return `apollo:${clean}`;
  }

  if ((src === "pdl" || src === "pdl_search") && rawId && !rawId.startsWith("pdl-")) {
    const clean = rawId.replace(/^pdl:/i, "");
    return `pdl:${clean}`;
  }

  // LinkedIn profile slug is a universal human identifier across SERP X-Ray & Unipile
  const liSlug = extractLinkedInProfileSlug(params.linkedinUrl);
  if (liSlug) {
    return `li:${liSlug}`;
  }

  if (rawId && (rawId.startsWith("li:") || rawId.startsWith("serp:") || rawId.startsWith("apollo:") || rawId.startsWith("pdl:"))) {
    return rawId;
  }

  const fingerprint = [
    (params.domain ?? params.companyName ?? "").trim().toLowerCase(),
    (params.firstName ?? "").trim().toLowerCase(),
    (params.lastName ?? "").trim().toLowerCase(),
    (params.title ?? "").trim().toLowerCase(),
    rawId,
  ].join("|");

  const hash = createHash("sha256").update(fingerprint).digest("hex").slice(0, 24);
  return `${src || "serp"}:${hash}`;
}

/**
 * Estimates the probability (0–1) that a discovered prospect will survive
 * ICP qualification AND email resolution to become a contactable lead.
 *
 * - Direct verified/usable email + company/domain: 1.0
 * - Full name (first + non-obfuscated last) + company domain/website: 0.7
 * - Full name + company name + LinkedIn URL (no domain yet): 0.4
 * - Partial identity (missing last name or missing company): 0.15
 */
export function estimateProspectContactableYield(
  prospect: DiscoveryProspect,
): number {
  const hasDirectEmail =
    typeof prospect.email === "string" &&
    prospect.email.includes("@") &&
    !prospect.email.includes("*");
  const hasFirstName = Boolean(prospect.first_name?.trim());
  const hasCleanLastName =
    Boolean(prospect.last_name?.trim()) &&
    !prospect.last_name!.includes("*");
  const hasDomain = Boolean(
    prospect.organization?.primary_domain?.trim() ||
      extractDomainFromUrlOrEmail(
        prospect.organization?.website_url,
        prospect.email,
      ),
  );
  const hasCompanyName = Boolean(prospect.organization?.name?.trim());
  const hasLinkedIn = Boolean(prospect.linkedin_url?.trim());

  let baseYield = 0.15;
  if (hasDirectEmail && (hasDomain || hasCompanyName)) {
    baseYield = 1.0;
  } else if (hasFirstName && hasCleanLastName && hasDomain) {
    baseYield = 0.7;
  } else if (hasFirstName && hasCleanLastName && hasCompanyName && hasLinkedIn) {
    baseYield = 0.4;
  } else if (hasFirstName && (hasCompanyName || hasDomain)) {
    baseYield = 0.25;
  }

  const confidenceFactor =
    typeof prospect._confidence === "number" &&
    Number.isFinite(prospect._confidence)
      ? Math.max(0.5, Math.min(1, prospect._confidence))
      : 0.85;

  return Number((baseYield * confidenceFactor).toFixed(4));
}
