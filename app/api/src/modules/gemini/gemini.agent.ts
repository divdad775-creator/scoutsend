import { hasMailboxVerifier } from "../../lib/mail/verifier-chain";
import { unknownSendWhereClauses } from "../../lib/email-verification";
import { Prisma, SignalType } from "@prisma/client";
import pLimit from "p-limit";
import { createHash } from "crypto";
import { prisma } from "../../lib/prisma";
import { redis } from "../../lib/ioredis";
import { callGemini, extractJSON, MODELS } from "./gemini.client";
import {
  BreakdownScores,
  calculateLeadQualification,
  LEAD_SCORING_JSON_SYSTEM_PROMPT,
  runBatchLeadScoringAgent,
} from "./lead-scoring.agent";
import { logger } from "../../lib/logger";
import { enqueueEnrichmentBatches, enqueueEmailRevealForQualifiedLeads } from "./email-enrichment.queue";
import { EMAIL_SOURCE, EMAIL_STATUS, runBatchEmailEnrichmentAgent, verifyEnrichmentBarrier } from "./email-enrichment.agent";
import { emitCampaignEvent } from "../../lib/campaign-events";
import { initializeLeadSequence } from "./linkedin-outreach.agent";
import { assertPauseGuard } from "./orchestration.graph";
import { ApiKeyVault } from "../../lib/key-manager";
import { serperSearch } from "../../lib/serper";
import {
  buildLeadEmailUpdatePreservingVerification,
  discoverProspects,
  mergeDiscoveryEnrichmentData,
  normaliseProviderNamespace,
  qualifyCanonicalProspectId,
  qualifyProviderSourceId,
  serializeDiscoveryProvenance,
} from "../../lib/discovery";
import type {
  DiscoveryProspect,
  DiscoveryProvenance,
  DiscoverySignalItem,
} from "../../lib/discovery";
import { upsertCompany } from "../../lib/company/company.upsert";
import {
  buildApolloApiSearchUrl,
  sanitizeApolloLastName,
  normalizeApolloApiSearchResponse,
} from "./discoveryLib/Apollo.provider";
import { getCampaignEnrichmentSpend } from "../leads/enrichment-cost.service";

const APOLLO_FETCH_MULTIPLIER = 3;
const APOLLO_MAX_PER_PAGE = 100;
const APOLLO_MAX_TOTAL_CONTACTS = 500;
const APOLLO_MIN_ACCEPTABLE_RESULTS = 5;
const APOLLO_MAX_RETRIES = 3;
const APOLLO_RETRY_BASE_MS = 2_000;
const APOLLO_PERSIST_MULTIPLIER = 2;

const DEFAULT_QUALIFICATION_THRESHOLD = 0.5;
const EXTERNAL_FETCH_TIMEOUT_MS = 10_000;
const APOLLO_SEARCH_TIMEOUT_MS = 120_000;

const SCORING_FAILURE_RATE_THRESHOLD = 0.5;
const ENRICHMENT_MISS_RATE_WARNING_THRESHOLD = 0.5;

const VALID_SIGNAL_TYPES = new Set<string>(Object.values(SignalType));

const apolloResearchVault = new ApiKeyVault("apollo-research", "APOLLO_API_KEYS");
const placesVault = new ApiKeyVault("google-places", "GOOGLE_PLACES_API_KEYS");

const VALID_EMPLOYEE_RANGES = new Set([
  "1,10",
  "11,50",
  "51,200",
  "201,500",
  "501,1000",
  "1001,5000",
]);

const VALID_FUNDING_STAGES = new Set([
  "seed",
  "series_a",
  "series_b",
  "series_c",
  "series_d",
  "series_e",
  "private_equity",
  "ipo",
]);

const VALID_SENIORITY = new Set([
  "owner",
  "founder",
  "c_suite",
  "vp",
  "director",
  "manager",
  "senior",
]);

function sanitizeApolloFilters(filters: ApolloFilters): ApolloFilters {
  return {
    ...filters,
    employee_ranges: (filters.employee_ranges ?? []).filter((r) =>
      VALID_EMPLOYEE_RANGES.has(r)
    ),
    funding_stages: (filters.funding_stages ?? []).filter((s) =>
      VALID_FUNDING_STAGES.has(s)
    ),
    seniority: (filters.seniority ?? []).filter((s) =>
      VALID_SENIORITY.has(s)
    ),
    technologies: (filters.technologies ?? []).filter((t) =>
      /^[a-z0-9_]{2,64}$/.test(t)
    ),
  };
}

const LEAD_SCORE_TIMEOUT_MS = 30_000;
const PLACES_CACHE_TTL_S = 60 * 60 * 24 * 7;
const SERPER_CACHE_TTL_S = 60 * 60 * 24 * 7;

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`Operation timed out after ${ms}ms`)), ms)
    ),
  ]);

async function withRetry<T>(
  fn: () => Promise<T>,
  retries = 2,
  baseDelayMs = 1_000
): Promise<T> {
  let lastErr: unknown;

  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;

      if (i < retries) {
        await new Promise((r) => setTimeout(r, baseDelayMs * (i + 1)));
      }
    }
  }

  throw lastErr;
}

interface ApolloContact {
  id: string;
  first_name?: string;
  last_name?: string;
  last_name_obfuscated?: string;
  email?: string;
  title?: string;
  linkedin_url?: string;
  organization?: {
    name?: string;
    website_url?: string;
    primary_domain?: string;
  };
  _source?: string;
  _sourceId?: string;
  _signals?: DiscoverySignalItem[];
  _provenance?: DiscoveryProvenance;
  _rankScore?: number;
}

export interface ApolloFilters {
  titles?: string[];
  seniority?: string[];
  industry_tags?: string[];
  employee_ranges?: string[];
  funding_stages?: string[];
  technologies?: string[];
}

interface ApolloPeopleResponse {
  people?: ApolloContact[];
  total_entries?: number;
  pagination?: {
    page: number;
    per_page: number;
    total_entries: number;
    total_pages: number;
  };
}

interface GooglePlaceResult {
  name: string;
  formatted_address?: string;
  rating?: number;
  website?: string;
  types?: string[];
  business_status?: string;
}

interface SerperResult {
  title: string;
  link: string;
  snippet: string;
}

interface ResearchScoringResult {
  qualificationScore: number;
  qualificationReason: string;
  breakdownScores: BreakdownScores;
  evidenceTriggers: string[];
  recommendedAction: "HIGH_PRIORITY" | "STANDARD" | "NURTURE" | "DISQUALIFY";
  signals: Array<{
    type: string;
    value: string;
    confidence: number;
    explanation: string;
  }>;
}

interface ScoredLead {
  companyName: string;
  website?: string;
  domain?: string | null;
  linkedinUrl?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  title?: string;
  qualificationScore: number;
  qualificationReason: string;
  breakdownScores: BreakdownScores;
  recommendedAction: string;
  enrichmentData: Record<string, unknown>;
  signals: Array<{
    type: string;
    value: string;
    confidence: number;
    source: string;
    explanation: string;
  }>;
  apolloId: string;
  source: string;
  rawSourceId: string;
}

interface DeduplicationSets {
  suppressedEmails: Set<string>;
  suppressedDomains: Set<string>;
  existingEmailsInCampaign: Set<string>;
  existingExternalIdsInCampaign: Set<string>;
}

export function assertEnv(): void {
  const hasApollo = Boolean(
    process.env.APOLLO_API_KEY || process.env.APOLLO_API_KEYS
  );
  const hasPDL = Boolean(process.env.PDL_API_KEY);
  const hasGemini = Boolean(process.env.GEMINI_API_KEY);
  const hasPlaces = Boolean(
    process.env.GOOGLE_PLACES_API_KEY ||
    process.env.GOOGLE_PLACES_API_KEYS
  );
  const hasSerper = Boolean(
    process.env.SERPER_API_KEY || process.env.SERPER_API_KEYS
  );

  const missing: string[] = [];

  // At least one discovery provider (Serper, Apollo, or PDL) is required.
  if (!hasApollo && !hasPDL && !hasSerper) {
    missing.push("SERPER_API_KEY(S), APOLLO_API_KEY(S), or PDL_API_KEY (at least one discovery provider)");
  }
  if (!hasGemini) missing.push("GEMINI_API_KEY");
  if (!hasPlaces) missing.push("GOOGLE_PLACES_API_KEY(S)");
  if (!hasSerper) missing.push("SERPER_API_KEY(S)");

  if (missing.length > 0) {
    throw new Error(
      `[research.agent] Missing required environment variables: ${missing.join(
        ", "
      )}. ` +
      "Check your .env / deployment config before running the research agent."
    );
  }
}

const RESEARCH_SCORING_SYSTEM_PROMPT = `${LEAD_SCORING_JSON_SYSTEM_PROMPT}

For this research pipeline, return a JSON object containing:
- breakdownScores: icpMatch, intentStrength, fundingSignals, hiringVelocity, techFit, and recency, each a number from 0 to 100.
- qualificationReason: a concise explanation grounded in the supplied evidence.
- evidenceTriggers: an array of specific supporting observations.
- signals: an array of { "type": string, "value": string, "confidence": number from 0 to 1, "explanation": string }.

Signal types: HIRING_SIGNAL, FUNDING_SIGNAL, GROWTH_SIGNAL, TECH_SIGNAL, INTENT_SIGNAL, RISK_SIGNAL, WEBSITE_COPY.

Do not return an overall qualificationScore. The application calculates it from the six breakdown scores.
You may return recommendedAction = "DISQUALIFY" only when direct evidence establishes a hard exclusion. Otherwise omit recommendedAction; the application calculates all other actions.

Treat the ICP market context as general background, NOT evidence that this particular company matches the ICP.
Do not invent employee counts, industry, location, technologies, funding, hiring activity, or other company attributes.
Prefer evidence explicitly tied to the prospect's company name or website/domain. Distinguish unknown information from confirmed mismatches.`;

export function validateScoringResult(
  raw: unknown,
  hasPersonEnrichment: boolean,
): ResearchScoringResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Scoring result is not an object");
  }

  const r = raw as Record<string, unknown>;
  const rawBreakdown = r.breakdownScores;

  if (
    !rawBreakdown ||
    typeof rawBreakdown !== "object" ||
    Array.isArray(rawBreakdown)
  ) {
    throw new Error("Scoring result is missing breakdownScores");
  }

  const scoreRecord = rawBreakdown as Record<string, unknown>;
  const readScore = (key: string): number => {
    const value = scoreRecord[key];

    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < 0 ||
      value > 100
    ) {
      throw new Error(`Invalid breakdownScores.${key}; expected a number from 0 to 100`);
    }

    return value;
  };

  const breakdownScores: BreakdownScores = {
    icpMatch: readScore("icpMatch"),
    intentStrength: readScore("intentStrength"),
    fundingSignals: readScore("fundingSignals"),
    hiringVelocity: readScore("hiringVelocity"),
    techFit: readScore("techFit"),
    recency: readScore("recency"),
  };

  const decision = calculateLeadQualification(
    breakdownScores,
    hasPersonEnrichment,
  );

  breakdownScores.personEnrichmentHit = decision.personEnrichmentHit;
  breakdownScores.confidenceScore = decision.confidenceScore;

  const qualificationReason =
    typeof r.qualificationReason === "string" && r.qualificationReason.trim()
      ? r.qualificationReason.trim()
      : "No reason provided";

  const evidenceTriggers = Array.isArray(r.evidenceTriggers)
    ? r.evidenceTriggers.filter(
        (trigger): trigger is string => typeof trigger === "string",
      )
    : [];

  const signals = Array.isArray(r.signals)
    ? (r.signals as unknown[])
        .filter(
          (signal): signal is Record<string, unknown> =>
            Boolean(signal) &&
            typeof signal === "object" &&
            !Array.isArray(signal),
        )
        .map((signal) => ({
          type: typeof signal.type === "string" ? signal.type : "UNKNOWN",
          value: typeof signal.value === "string" ? signal.value : "",
          confidence:
            typeof signal.confidence === "number" &&
            Number.isFinite(signal.confidence)
              ? Math.min(1, Math.max(0, signal.confidence))
              : 0,
          explanation:
            typeof signal.explanation === "string"
              ? signal.explanation
              : "",
        }))
    : [];

  // The model may veto a prospect, but it cannot override the deterministic
  // score by supplying a more favourable recommendation.
  const recommendedAction =
    r.recommendedAction === "DISQUALIFY"
      ? "DISQUALIFY"
      : decision.recommendedAction;

  return {
    qualificationScore: decision.qualificationScore / 100,
    qualificationReason,
    breakdownScores,
    evidenceTriggers,
    recommendedAction,
    signals,
  };
}

export function shouldPersistResearchLead(
  lead: Pick<ScoredLead, "qualificationScore" | "recommendedAction">,
  threshold: number,
): boolean {
  const hasPersistableAction =
    lead.recommendedAction === "HIGH_PRIORITY" ||
    lead.recommendedAction === "STANDARD" ||
    lead.recommendedAction === "NURTURE";

  return (
    hasPersistableAction &&
    Number.isFinite(lead.qualificationScore) &&
    lead.qualificationScore >= threshold
  );
}

function resolveQualificationThreshold(
  raw: number | null | undefined
): number {
  if (raw === null || raw === undefined) {
    return DEFAULT_QUALIFICATION_THRESHOLD;
  }

  if (!isFinite(raw) || raw < 0 || raw > 1) {
    logger.warn(
      { raw },
      "[research.agent] qualificationThreshold out of range [0,1] — falling back to default"
    );
    return DEFAULT_QUALIFICATION_THRESHOLD;
  }

  return raw;
}

function logDroppedSignals(
  context: Record<string, unknown>,
  total: number,
  valid: number,
  dropped: string[]
): void {
  if (valid === total) return;

  logger.warn(
    { ...context, total, valid, droppedTypes: dropped },
    "[research.agent] Dropped signals with unrecognized type — check SignalType enum vs prompt"
  );
}

function extractDomain(url?: string | null): string | null {
  if (!url) return null;

  try {
    const hostname = new URL(
      url.startsWith("http") ? url : `https://${url}`
    ).hostname;

    return hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}

export async function extractApolloFilters(
  icpDescription: string,
  targetIndustry: string | undefined,
  targetRegion: string | undefined,
  relaxed: boolean
): Promise<ApolloFilters> {
  const { text } = await callGemini({
    agentName: "research.apollo-filter",
    model: MODELS.RESEARCH,
    systemPrompt: relaxed
      ? `You extract Apollo.io API search parameters from an ICP description.
This is a RELAXED fallback — return only job titles. Drop employee ranges, seniority, and industry tags entirely.
Return ONLY a JSON object: { "titles": string[] }
Keep titles broad (e.g. ["CEO", "Founder", "Director of Sales"] not ultra-specific).`
      : `You extract Apollo.io API search parameters from an ICP description.
Return ONLY a JSON object with these optional fields:
{
  "titles": string[],
  "seniority": string[],
  "industry_tags": string[],
  "employee_ranges": string[],
  "funding_stages": string[],
  "technologies": string[]
}
Seniority options: owner, founder, c_suite, vp, director, manager, senior.
Employee ranges — use EXACTLY these comma-separated strings (no underscores):
  "1,10" | "11,50" | "51,200" | "201,500" | "501,1000" | "1001,5000"
industry_tags: plain-text industry names (e.g. "SaaS", "FinTech", "B2B Software").
  These are sent as keyword search terms, not numeric IDs.
Funding stage options (use when ICP implies growth/scale): seed, series_a, series_b, series_c, series_d.
Technologies: Apollo technology UIDs only when the ICP explicitly mentions specific tools
  (e.g. HubSpot → "hubspot", Salesforce → "salesforce_crm"). Leave empty if unsure.`,
    userPrompt: `ICP: ${icpDescription}\nIndustry: ${targetIndustry ?? "any"
      }\nRegion: ${targetRegion ?? "any"}`,
    metadata: { source: "apollo-filter", relaxed },
    temperature: 0.2,
    responseMimeType: "application/json",
  });

  return sanitizeApolloFilters(
    extractJSON<ApolloFilters>(text)
  );
}

async function callApolloApi(
  filters: ApolloFilters,
  targetRegion: string | undefined,
  limit: number
): Promise<ApolloContact[]> {
  const keywordParts = filters.industry_tags?.filter(Boolean) ?? [];

  const baseBody: Record<string, unknown> = {
    ...(filters.titles?.length && {
      person_titles: filters.titles,
    }),
    ...(filters.seniority?.length && {
      person_seniorities: filters.seniority,
    }),
    ...(filters.employee_ranges?.length && {
      organization_num_employees_ranges: filters.employee_ranges,
    }),
    ...(keywordParts.length > 0 && {
      q_keywords: keywordParts.join(" "),
    }),
    ...(filters.funding_stages?.length && {
      organization_latest_funding_stage_cd:
        filters.funding_stages,
    }),
    ...(filters.technologies?.length && {
      currently_using_any_of_technology_uids:
        filters.technologies,
    }),
    ...(targetRegion && {
      person_locations: [targetRegion],
    }),
  };

  const allContacts: ApolloContact[] = [];
  let page = 1;
  let totalPages: number | null = null;

  while (allContacts.length < limit) {
    if (totalPages !== null && page > totalPages) break;

    const perPage = Math.min(
      APOLLO_MAX_PER_PAGE,
      limit - allContacts.length
    );

    const body = {
      ...baseBody,
      page,
      per_page: perPage,
    };

    const pageContacts = await fetchApolloPage(body, page);
    const normalizedPage = normalizeApolloApiSearchResponse(pageContacts, perPage);

    if (totalPages === null && normalizedPage.totalPages !== null) {
      totalPages = normalizedPage.totalPages;
    }

    const sanitizedPeople: ApolloContact[] = normalizedPage.people.map((p) => ({
      id: p.id,
      first_name: p.first_name ?? undefined,
      last_name: p.last_name ?? undefined,
      email: p.email ?? undefined,
      title: p.title ?? undefined,
      linkedin_url: p.linkedin_url ?? undefined,
      organization: p.organization
        ? {
          name: p.organization.name ?? undefined,
          website_url: p.organization.website_url ?? undefined,
          primary_domain: p.organization.primary_domain ?? undefined,
        }
        : undefined,
    }));

    allContacts.push(...sanitizedPeople);

    if (sanitizedPeople.length < perPage) break;

    page++;
  }

  return allContacts;
}

async function fetchApolloPage(
  body: Record<string, unknown>,
  page: number
): Promise<ApolloPeopleResponse> {
  let lastError: Error | null = null;

  let apolloKey: string;

  apolloKey = await apolloResearchVault.acquireKey("search");

  const requestUrl = buildApolloApiSearchUrl(body);

  for (
    let attempt = 1;
    attempt <= APOLLO_MAX_RETRIES;
    attempt++
  ) {
    let res: Response;

    try {
      res = await fetch(
        requestUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-cache",
            "X-Api-Key": apolloKey,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
        }
      );
    } catch (err) {
      lastError =
        err instanceof Error ? err : new Error(String(err));

      if (attempt < APOLLO_MAX_RETRIES) {
        const backoffMs =
          APOLLO_RETRY_BASE_MS * Math.pow(2, attempt - 1);

        logger.warn(
          {
            attempt,
            backoffMs,
            err: lastError.message,
          },
          "[research.agent] Apollo network error — retrying after backoff"
        );

        await new Promise((r) => setTimeout(r, backoffMs));
        continue;
      }

      throw new Error(
        `Apollo API network error after ${APOLLO_MAX_RETRIES} attempts: ${lastError.message}`
      );
    }

    if (res.ok) {
      return res.json() as Promise<ApolloPeopleResponse>;
    }

    if (res.status === 429 || res.status >= 500) {
      if (attempt < APOLLO_MAX_RETRIES) {
        const backoffMs =
          APOLLO_RETRY_BASE_MS * Math.pow(2, attempt - 1);

        logger.warn(
          {
            attempt,
            backoffMs,
            status: res.status,
          },
          "[research.agent] Apollo transient error — retrying after backoff"
        );

        await new Promise((r) => setTimeout(r, backoffMs));
        continue;
      }

      if (res.status === 429) {
        await apolloResearchVault.reportFailure(
          apolloKey,
          429,
          "search"
        );

        try {
          apolloKey =
            await apolloResearchVault.acquireKey("search");
        } catch { }

        throw new Error(
          `Apollo API quota exhausted (HTTP 429) after ${APOLLO_MAX_RETRIES} attempts. ` +
          "Check your Apollo plan limits or retry the campaign later."
        );
      }

      throw new Error(
        `Apollo API server error (HTTP ${res.status}) after ${APOLLO_MAX_RETRIES} attempts. ` +
        "Check Apollo API status and retry the campaign later."
      );
    }

    if (
      res.status === 403 ||
      res.status === 401 ||
      res.status === 402
    ) {
      await apolloResearchVault.reportFailure(
        apolloKey,
        res.status,
        "search"
      );

      try {
        apolloKey =
          await apolloResearchVault.acquireKey("search");
        continue;
      } catch {
        throw new Error(
          `Apollo API access denied (HTTP ${res.status}) — all keys exhausted. ` +
          "Check APOLLO_API_KEYS configuration."
        );
      }
    }

    if (res.status === 422) {
      const responseBody = await res
        .text()
        .catch(() => "(unreadable)");

      let parsed: {
        error?: string;
        error_code?: string;
      } = {};

      try {
        parsed = JSON.parse(responseBody);
      } catch {
        logger.warn(
          {
            responseBody: responseBody.slice(0, 200),
          },
          "[research.agent] Apollo 422 response was not valid JSON — treating as payload error"
        );
      }

      if (
        parsed.error_code === "INVALID_API_KEY_LOCATION" ||
        parsed.error_code === "INVALID_API_KEY"
      ) {
        throw new Error(
          `Apollo API key configuration error (${parsed.error_code}): ${parsed.error ?? responseBody
          }. Ensure APOLLO_API_KEY is set and passed in the X-Api-Key header.`
        );
      }

      throw new Error(
        `Apollo rejected the search filter payload (HTTP 422). ` +
        `Common causes: employee_ranges must use comma format ("11,50" not "11_50"), ` +
        `funding_stages must be valid Apollo slugs, technology UIDs must exist in Apollo's catalog. ` +
        `Apollo response: ${responseBody.slice(0, 300)}`
      );
    }

    throw new Error(
      `Apollo API returned unexpected status ${res.status} on page ${page}. ` +
      "Check Apollo API status and re-run the campaign."
    );
  }

  throw (
    lastError ??
    new Error("Apollo fetch failed after retries")
  );
}

export async function searchApollo(params: {
  icpDescription: string;
  targetIndustry?: string;
  targetRegion?: string;
  limit: number;
}): Promise<ApolloContact[]> {
  const {
    icpDescription,
    targetIndustry,
    targetRegion,
    limit,
  } = params;

  const primaryFilters = await extractApolloFilters(
    icpDescription,
    targetIndustry,
    targetRegion,
    false
  );

  logger.info(
    { filters: primaryFilters },
    "[research.agent] Apollo primary filters extracted"
  );

  const primaryResults = await callApolloApi(
    primaryFilters,
    targetRegion,
    limit
  );

  logger.info(
    {
      count: primaryResults.length,
      threshold: APOLLO_MIN_ACCEPTABLE_RESULTS,
    },
    "[research.agent] Apollo primary query returned contacts"
  );

  if (
    primaryResults.length <
    APOLLO_MIN_ACCEPTABLE_RESULTS
  ) {
    logger.warn(
      { count: primaryResults.length },
      "[research.agent] Too few contacts from primary query — retrying with relaxed filters"
    );

    const relaxedFilters = await extractApolloFilters(
      icpDescription,
      targetIndustry,
      targetRegion,
      true
    );

    logger.info(
      { filters: relaxedFilters },
      "[research.agent] Apollo relaxed filters extracted"
    );

    const relaxedResults = await callApolloApi(
      relaxedFilters,
      targetRegion,
      limit
    );

    logger.info(
      { count: relaxedResults.length },
      "[research.agent] Apollo relaxed query returned contacts (region constraint preserved)"
    );

    const primaryIds = new Set(
      primaryResults.map((c) => c.id)
    );

    return [
      ...primaryResults,
      ...relaxedResults.filter(
        (c) => !primaryIds.has(c.id)
      ),
    ].slice(0, limit);
  }

  return primaryResults;
}

interface ResearchRunLimiters {
  places: ReturnType<typeof pLimit>;
  serper: ReturnType<typeof pLimit>;
  scoring: ReturnType<typeof pLimit>;
  persist: ReturnType<typeof pLimit>;
}

export function createResearchRunLimiters(): ResearchRunLimiters {
  return {
    places: pLimit(3),
    serper: pLimit(5),
    scoring: pLimit(5),
    persist: pLimit(5),
  };
}

class QuotaExhaustedError extends Error {
  constructor(service: string, status: number) {
    super(
      `[research.agent] ${service} quota or auth error (HTTP ${status}) — halt pipeline and check API key/quota.`
    );
    this.name = "QuotaExhaustedError";
  }
}

async function enrichWithGooglePlaces(
  companyName: string,
  expectedDomain: string | null | undefined,
  region: string | undefined,
  limiters: ResearchRunLimiters
): Promise<GooglePlaceResult | null> {
  const cacheKey = `places:${createHash("md5")
    .update(
      `${companyName}:${expectedDomain ?? ""}:${region ?? ""}`
    )
    .digest("hex")}`;

  try {
    const cached = await redis.get(cacheKey);

    if (cached) {
      return JSON.parse(cached) as GooglePlaceResult;
    }
  } catch (err) {
    logger.debug(
      { err },
      "[gemini.agent] cache read failed"
    );
  }

  return limiters.places(async () => {
    let placesKey: string;

    try {
      placesKey = await placesVault.acquireKey();
    } catch {
      return null;
    }

    const query = `${companyName}${region ? ` ${region}` : ""
      }`;

    const url = new URL(
      "https://maps.googleapis.com/maps/api/place/textsearch/json"
    );

    url.searchParams.set("query", query);
    url.searchParams.set("key", placesKey);

    let res: Response;

    try {
      res = await fetch(url.toString(), {
        signal: AbortSignal.timeout(
          EXTERNAL_FETCH_TIMEOUT_MS
        ),
      });
    } catch (err) {
      logger.warn(
        { err, companyName },
        "[research.agent] Google Places network error"
      );
      return null;
    }

    if (res.status === 401 || res.status === 403) {
      await placesVault.reportFailure(
        placesKey,
        res.status
      );

      throw new QuotaExhaustedError(
        "Google Places",
        res.status
      );
    }

    if (res.status === 429) {
      await placesVault.reportFailure(
        placesKey,
        429
      );

      throw new QuotaExhaustedError(
        "Google Places",
        429
      );
    }

    if (!res.ok) {
      logger.warn(
        {
          status: res.status,
          companyName,
        },
        "[research.agent] Google Places non-ok — skipping company"
      );

      return null;
    }

    let data: {
      results?: GooglePlaceResult[];
      status?: string;
    };

    try {
      data =
        (await res.json()) as {
          results?: GooglePlaceResult[];
          status?: string;
        };
    } catch {
      return null;
    }

    if (data.status === "INVALID_REQUEST") {
      return null;
    }

    if (
      data.status === "REQUEST_DENIED" ||
      data.status === "OVER_QUERY_LIMIT"
    ) {
      await placesVault.reportFailure(
        placesKey,
        data.status === "OVER_QUERY_LIMIT" ? 429 : 403
      );
      logger.warn(
        { status: data.status, companyName },
        "[research.agent] Google Places key denied or rate-limited — marking key unavailable and continuing without Places data"
      );
      return null;
    }

    const results = data.results ?? [];

    if (results.length === 0) return null;

    const normalizedExpected =
      expectedDomain?.toLowerCase() ?? null;

    if (normalizedExpected) {
      const matched = results.find(
        (r) =>
          extractDomain(r.website) ===
          normalizedExpected
      );

      if (matched) {
        try {
          await redis.setex(
            cacheKey,
            PLACES_CACHE_TTL_S,
            JSON.stringify(matched)
          );
        } catch (err) {
          logger.debug(
            { err },
            "[gemini.agent] cache write failed"
          );
        }

        return matched;
      }
    }

    const result = results[0];

    try {
      await redis.setex(
        cacheKey,
        PLACES_CACHE_TTL_S,
        JSON.stringify(result)
      );
    } catch (err) {
      logger.debug(
        { err },
        "[gemini.agent] cache write failed"
      );
    }

    return result;
  });
}

async function searchWeb(
  query: string,
  limiters: ResearchRunLimiters
): Promise<SerperResult[]> {
  const cacheKey = `serper:${createHash("md5")
    .update(query)
    .digest("hex")}`;

  try {
    const cached = await redis.get(cacheKey);

    if (cached) {
      return JSON.parse(cached) as SerperResult[];
    }
  } catch (err) {
    logger.debug(
      { err },
      "[gemini.agent] cache read failed"
    );
  }

  return limiters.serper(async () => {
    if (!query.trim()) return [];

    let results: SerperResult[];
    try {
      results = await serperSearch(query, "search", 10);
    } catch (err) {
      logger.warn(
        { err, query },
        "[research.agent] Serper search failed — skipping query"
      );
      return [];
    }

    try {
      await redis.setex(
        cacheKey,
        SERPER_CACHE_TTL_S,
        JSON.stringify(results)
      );
    } catch (err) {
      logger.debug(
        { err },
        "[gemini.agent] cache write failed"
      );
    }

    return results;
  });
}

const CURRENT_YEAR = new Date().getFullYear();

async function scoreAndQualifyLead(params: {
  contact: ApolloContact;
  placeData: GooglePlaceResult | null;
  companyWebResults: SerperResult[];
  icpWebContext: SerperResult[];
  icpDescription: string;
  campaignId: string;
}): Promise<ScoredLead> {
  const {
    contact,
    placeData,
    companyWebResults,
    icpWebContext,
    icpDescription,
    campaignId,
  } = params;

  const companyName =
    contact.organization?.name ?? "Unknown";

  const { text } = await callGemini({
    agentName: "research.lead-scorer",
    model: MODELS.RESEARCH,
    systemPrompt: RESEARCH_SCORING_SYSTEM_PROMPT,
    userPrompt: `ICP: ${icpDescription}

Company: ${companyName}
Contact: ${contact.first_name ?? ""} ${contact.last_name ?? ""
      } — ${contact.title ?? "unknown title"}
Website: ${contact.organization?.website_url ?? "none"
      }
LinkedIn: ${contact.linkedin_url ?? "none"}
Discovery source: ${contact._source ?? "unknown"}
Provider-discovered company/person signals:
${(contact._signals ?? [])
        .slice(0, 8)
        .map(
          (signal, index) =>
            `${index + 1}. ${signal.type} | confidence=${signal.confidence} | source=${signal.source ?? "unknown"} | evidence=${signal.value} | ${signal.explanation}`,
        )
        .join("\n") || "None discovered"}
Google Places: ${placeData
        ? JSON.stringify({
          rating: placeData.rating,
          types: placeData.types,
          status: placeData.business_status,
        })
        : "not found"
      }
ICP Market Context (top 3 results for this target segment; general background only, not company-specific evidence):
${icpWebContext
        .slice(0, 3)
        .map(
          (r, i) =>
            `${i + 1}. ${r.title}: ${r.snippet}`
        )
        .join("\n")}
Company Web Signals (top 5; include the source URL for evidence review):
${companyWebResults
        .slice(0, 5)
        .map(
          (r, i) =>
            `${i + 1}. ${r.title} (${r.link}): ${r.snippet}`
        )
        .join("\n")}`,
    metadata: {
      campaignId,
      companyName,
    },
    temperature: 0.3,
    responseMimeType: "application/json",
  });

  let scored: ResearchScoringResult;

  try {
    const raw = extractJSON<unknown>(text);
    scored = validateScoringResult(
      raw,
      Boolean(contact.title?.trim() || contact.linkedin_url?.trim()),
    );
  } catch (firstParseErr) {
    logger.warn(
      {
        firstParseErr,
        companyName,
      },
      "[research.agent] Scoring parse failed — attempting self-correction"
    );

    try {
      const { text: correctedText } =
        await callGemini({
          agentName: "research.lead-scorer-repair",
          model: MODELS.RESEARCH,
          systemPrompt:
            "You are a JSON repair assistant. The previous model output could not be parsed as valid JSON. Return ONLY a valid JSON object matching the required schema, with no markdown, no explanation, no code fences.",
          userPrompt: `Original malformed output:\n${text.slice(
            0,
            2000
          )}\n\nParse error: ${firstParseErr instanceof Error
            ? firstParseErr.message
            : String(firstParseErr)
            }\n\nReturn the corrected JSON object only.`,
          metadata: {
            campaignId,
            companyName,
            repair: true,
          },
          temperature: 0.0,
          responseMimeType: "application/json",
        });

      const raw =
        extractJSON<unknown>(correctedText);

      scored = validateScoringResult(
      raw,
      Boolean(contact.title?.trim() || contact.linkedin_url?.trim()),
    );
    } catch (repairErr) {
      logger.error(
        {
          repairErr,
          companyName,
        },
        "[research.agent] Self-correction failed — marking lead as DISQUALIFY"
      );

      scored = {
        qualificationScore: 0,
        qualificationReason:
          "Scoring output could not be parsed after self-correction attempt",
        breakdownScores: {} as BreakdownScores,
        evidenceTriggers: [],
        recommendedAction: "DISQUALIFY",
        signals: [],
      };
    }
  }

  const reasonWithTriggers = [
    scored.qualificationReason,
    scored.evidenceTriggers.length
      ? `Evidence: ${scored.evidenceTriggers.join(
        " | "
      )}`
      : null,
  ]
    .filter(Boolean)
    .join(" — ");

  const resolvedWebsite =
    contact.organization?.website_url ?? placeData?.website;
  const resolvedDomain =
    contact.organization?.primary_domain?.toLowerCase() ??
    extractDomain(resolvedWebsite) ??
    (contact.email ? contact.email.split("@")[1]?.toLowerCase() ?? null : null);
  const resolvedSource = contact._source ?? "apollo";
  const rawSourceId = contact._sourceId ?? contact.id;
  const isApolloSource =
    resolvedSource === "apollo" || resolvedSource === "apollo_search";
  const cleanApolloPersonId = isApolloSource
    ? rawSourceId.replace(/^apollo:/i, "")
    : undefined;

  const preDiscoveredSignals = (contact._signals ?? []).map((s) => ({
    type: s.type,
    value: s.value,
    confidence: s.confidence,
    source: s.source ?? resolvedSource,
    explanation: s.explanation,
  }));

  const scoredSignals = scored.signals.map((s) => ({
    ...s,
    source: placeData
      ? "google-places+serper"
      : "serper",
  }));

  const serializedProvenance = serializeDiscoveryProvenance(
    contact._provenance,
  );

  return {
    companyName,
    website: resolvedWebsite,
    domain: resolvedDomain,
    linkedinUrl: contact.linkedin_url,
    firstName: contact.first_name,
    lastName: contact.last_name,
    email: contact.email,
    title: contact.title,
    qualificationScore: scored.qualificationScore,
    qualificationReason: reasonWithTriggers,
    breakdownScores: scored.breakdownScores,
    recommendedAction: scored.recommendedAction,
    enrichmentData: {
      ...(cleanApolloPersonId ? { apolloId: cleanApolloPersonId } : {}),
      discoverySource: resolvedSource,
      externalId: contact.id,
      domain: resolvedDomain,
      googlePlaces: placeData,
      webSignals: companyWebResults.slice(0, 5),
      icpMarketContext:
        icpWebContext.slice(0, 3),
      ...(serializedProvenance
        ? { discoveryProvenance: serializedProvenance }
        : {}),
      ...(typeof contact._rankScore === "number"
        ? { discoveryRankScore: contact._rankScore }
        : {}),
    },
    signals: [...preDiscoveredSignals, ...scoredSignals],
    apolloId: contact.id,
    source: resolvedSource,
    rawSourceId,
  };
}

async function loadDeduplicationSets(
  campaignId: string,
  userId: string,
  emails: string[],
  domains: string[],
  apolloIds: string[]
): Promise<DeduplicationSets> {
  const emailDomains = emails
    .map((e) => e.split("@")[1])
    .filter(Boolean) as string[];

  const allDomains = [
    ...new Set([...emailDomains, ...domains]),
  ];

  const suppressionRows =
    await prisma.suppression.findMany({
      where: {
        userId,
        OR: [
          ...(emails.length > 0
            ? [{ email: { in: emails } }]
            : []),
          ...(allDomains.length > 0
            ? [{ domain: { in: allDomains } }]
            : []),
        ],
      },
      select: {
        email: true,
        domain: true,
      },
    });

  const suppressedEmails = new Set(
    suppressionRows
      .map((s) => s.email)
      .filter(Boolean) as string[]
  );

  const suppressedDomains = new Set(
    suppressionRows
      .map((s) => s.domain)
      .filter(Boolean) as string[]
  );

  const existingLeads =
    await prisma.lead.findMany({
      where: {
        campaignId,
        deletedAt: null,
        OR: [
          ...(emails.length > 0
            ? [{ email: { in: emails } }]
            : []),
          ...(apolloIds.length > 0
            ? [{ externalId: { in: apolloIds } }]
            : []),
        ],
      },
      select: {
        email: true,
        externalId: true,
        source: true,
      },
    });

  const existingEmailsInCampaign =
    new Set(
      existingLeads
        .map((l) => l.email?.toLowerCase())
        .filter(Boolean) as string[]
    );

  const existingExternalIdsInCampaign =
    new Set<string>();
  for (const l of existingLeads) {
    if (l.externalId) {
      const trimmed = l.externalId.trim();
      existingExternalIdsInCampaign.add(trimmed);
      const qualified = qualifyCanonicalProspectId({
        id: trimmed,
        _source: l.source ?? "apollo",
      });
      if (qualified) {
        existingExternalIdsInCampaign.add(qualified);
      }
      if (!trimmed.includes(":") && normaliseProviderNamespace(l.source ?? "apollo") === "apollo") {
        existingExternalIdsInCampaign.add(`apollo:${trimmed}`);
      }
    }
  }

  return {
    suppressedEmails,
    suppressedDomains,
    existingEmailsInCampaign,
    existingExternalIdsInCampaign,
  };
}

function isDuplicate(
  contact: ApolloContact,
  sets: DeduplicationSets,
  seenEmailsInBatch: Set<string>,
  seenApolloIdsInBatch: Set<string>
): {
  duplicate: boolean;
  reason: string;
} {
  const email = contact.email?.toLowerCase();
  const apolloId = contact.id;
  const orgDomain =
    contact.organization?.primary_domain?.toLowerCase();

  if (seenApolloIdsInBatch.has(apolloId)) {
    return {
      duplicate: true,
      reason: "intra-batch duplicate apolloId",
    };
  }

  if (email && seenEmailsInBatch.has(email)) {
    return {
      duplicate: true,
      reason: "intra-batch duplicate email",
    };
  }

  if (
    email &&
    sets.suppressedEmails.has(email)
  ) {
    return {
      duplicate: true,
      reason: "suppressed email",
    };
  }

  if (
    email &&
    sets.suppressedDomains.has(
      email.split("@")[1]
    )
  ) {
    return {
      duplicate: true,
      reason: "suppressed domain",
    };
  }

  if (
    orgDomain &&
    sets.suppressedDomains.has(orgDomain)
  ) {
    return {
      duplicate: true,
      reason: "suppressed domain",
    };
  }

  if (
    email &&
    sets.existingEmailsInCampaign.has(email)
  ) {
    return {
      duplicate: true,
      reason: "email already in campaign",
    };
  }

  const qualifiedCanonicalId = qualifyCanonicalProspectId({
    id: apolloId,
    _source: contact._source ?? "apollo",
  });
  const qualifiedSourceId = qualifyProviderSourceId(
    contact._source ?? "apollo",
    contact._sourceId,
  );

  if (
    sets.existingExternalIdsInCampaign.has(apolloId) ||
    (qualifiedCanonicalId != null &&
      sets.existingExternalIdsInCampaign.has(qualifiedCanonicalId)) ||
    (qualifiedSourceId != null &&
      sets.existingExternalIdsInCampaign.has(qualifiedSourceId))
  ) {
    return {
      duplicate: true,
      reason: "apolloId already in campaign",
    };
  }

  return {
    duplicate: false,
    reason: "",
  };
}

/**
 * Map a DiscoveryProspect (from the multi-provider discovery layer)
 * back to the ApolloContact shape that the downstream deduplication,
 * scoring, and lead-creation pipeline expects.
 */
function prospectToApolloContact(
  prospect: DiscoveryProspect
): ApolloContact {
  return {
    id: prospect.id,
    first_name: prospect.first_name,
    last_name: prospect.last_name,
    email: prospect.email,
    title: prospect.title,
    linkedin_url: prospect.linkedin_url,
    organization: prospect.organization
      ? {
        name: prospect.organization.name,
        website_url:
          prospect.organization.website_url,
        primary_domain:
          prospect.organization
            .primary_domain,
      }
      : undefined,
    _source: prospect._source,
    _sourceId: prospect._sourceId,
    _signals: prospect._signals,
    _provenance: prospect._provenance,
    _rankScore: prospect._rankScore,
  };
}

/**
 * Prospect discovery & enrichment agent.
 * Renamed from `runResearchAgent` to disambiguate from the drawer
 * intelligence agent (research.agent.ts) and the lead research card
 * agent (lead-research.agent.ts).
 */
export async function runProspectResearchAgent(
  campaignId: string,
  leadId?: string
): Promise<void> {
  assertEnv();

  const limiters = createResearchRunLimiters();

  const campaign =
    await prisma.campaign.findUnique({
      where: { id: campaignId },
    });

  if (!campaign) {
    throw new Error(
      `Campaign ${campaignId} not found`
    );
  }

  const sequenceStepCount =
    await prisma.sequenceStep.count({
      where: { campaignId },
    });

  if (leadId) {
    logger.info(
      {
        campaignId,
        leadId,
      },
      "[research.agent] Running single lead research/enrichment"
    );

    const lead = await prisma.lead.findUnique({
      where: { id: leadId },
      include: { signals: true },
    });

    if (!lead) {
      throw new Error(`Lead ${leadId} not found`);
    }

    const icpWebQuery =
      `${campaign.icpDescription} companies ${campaign.targetRegion ?? ""
        } ${campaign.targetIndustry ?? ""}`.trim();

    let resolvedWebsite = lead.website;
    let resolvedDomain = lead.domain;
    let resolvedLinkedinUrl =
      lead.linkedinUrl;

    if (!resolvedWebsite && lead.companyName) {
      const websiteResults = await searchWeb(
        `"${lead.companyName}" official website`,
        limiters
      ).catch(() => [] as SerperResult[]);

      const firstUrl =
        websiteResults.find(
          (r) =>
            r.link &&
            !r.link.includes("linkedin.com")
        )?.link ?? null;

      if (firstUrl) {
        try {
          const parsed = new URL(
            firstUrl.startsWith("http")
              ? firstUrl
              : `https://${firstUrl}`
          );

          resolvedWebsite = parsed.origin;
          resolvedDomain = parsed.hostname
            .replace(/^www\./, "")
            .toLowerCase();

          await prisma.lead.update({
            where: { id: leadId },
            data: {
              website: resolvedWebsite,
              domain: resolvedDomain,
            },
          });
        } catch { }
      }
    }

    if (
      !resolvedLinkedinUrl &&
      lead.firstName &&
      lead.lastName &&
      lead.companyName
    ) {
      const liResults = await searchWeb(
        `site:linkedin.com/in/ "${lead.firstName} ${lead.lastName}" "${lead.companyName}"`,
        limiters
      ).catch(() => [] as SerperResult[]);

      const liUrl =
        liResults.find((r) =>
          r.link?.includes("linkedin.com/in/")
        )?.link ?? null;

      if (liUrl) {
        resolvedLinkedinUrl = liUrl
          .replace(
            /\/(en|no|de|fr|es|pt|nl|it|sv|da|fi|nb|ru|zh|ja|ko|ar|he|tr|pl|cs|hu|ro|uk|bg|sk|hr|sl|et|lv|lt|sr|mk|sq|bs|ca|gl|eu)\/?$/,
            ""
          )
          .replace(/\/$/, "");

        await prisma.lead.update({
          where: { id: leadId },
          data: {
            linkedinUrl: resolvedLinkedinUrl,
          },
        });
      }
    }

    const singleLeadWebQuery =
      resolvedDomain
        ? `"${lead.companyName}" "${resolvedDomain}" funding hiring news ${CURRENT_YEAR}`
        : `${lead.companyName} funding hiring news ${CURRENT_YEAR}`;

    const [
      rawPlaceData,
      companyWebResults,
      icpWebResults,
    ] = await Promise.all([
      lead.companyName
        ? enrichWithGooglePlaces(
          lead.companyName,
          resolvedDomain ?? undefined,
          campaign.targetRegion ??
          undefined,
          limiters
        ).catch((err) => {
          logger.warn(
            {
              err,
              leadId,
              campaignId,
            },
            "[research.agent] Google Places enrichment failed for single lead"
          );
          return null;
        })
        : Promise.resolve(null),

      lead.companyName
        ? searchWeb(
          singleLeadWebQuery,
          limiters
        ).catch((err) => {
          logger.warn(
            {
              err,
              leadId,
              campaignId,
            },
            "[research.agent] Company web enrichment failed for single lead"
          );
          return [] as SerperResult[];
        })
        : Promise.resolve([]),

      searchWeb(
        icpWebQuery,
        limiters
      ).catch((err) => {
        logger.warn(
          {
            err,
            leadId,
            campaignId,
          },
          "[research.agent] ICP web enrichment failed for single lead"
        );
        return [] as SerperResult[];
      }),
    ]);

    const placeData = (() => {
      if (!rawPlaceData) return null;
      if (!resolvedDomain) return rawPlaceData;

      const placeDomain =
        extractDomain(rawPlaceData.website);

      return placeDomain &&
        placeDomain !== resolvedDomain
        ? null
        : rawPlaceData;
    })();

    const contact: ApolloContact = {
      id: lead.externalId ?? lead.id,
      first_name:
        lead.firstName ?? undefined,
      last_name:
        lead.lastName ?? undefined,
      email: lead.email ?? undefined,
      title: lead.title ?? undefined,
      linkedin_url:
        resolvedLinkedinUrl ?? undefined,
      organization: {
        name: lead.companyName,
        website_url:
          resolvedWebsite ?? undefined,
        primary_domain:
          resolvedDomain ?? undefined,
      },
    };

    const scored =
      await scoreAndQualifyLead({
        contact,
        placeData,
        companyWebResults,
        icpWebContext: icpWebResults,
        icpDescription:
          campaign.icpDescription,
        campaignId,
      });

    const singleLeadNeedsVerification =
      !campaign.linkedInAccountId ||
      hasMailboxVerifier() ||
      Boolean(campaign.requireVerifiedEmailForGeneration);

    const incomingSingleEmailStatus =
      scored.email && !singleLeadNeedsVerification
        ? EMAIL_STATUS.FOUND
        : EMAIL_STATUS.NOT_ATTEMPTED;

    const incomingSingleEmailSource = scored.email
      ? scored.source === "pdl"
        ? EMAIL_SOURCE.PDL_SEARCH
        : EMAIL_SOURCE.APOLLO_SEARCH
      : lead.emailSource;

    const {
      emailPatch: singleLeadEmailPatch,
      alternateEmailToRecord: singleLeadAltEmail,
    } = buildLeadEmailUpdatePreservingVerification({
      existingLead: lead,
      incomingEmail: scored.email,
      incomingEmailStatus: incomingSingleEmailStatus,
      incomingEmailSource: incomingSingleEmailSource,
      incomingDiscoverySource: scored.source,
      incomingSourceId: scored.rawSourceId,
    });

    const mergedSingleEnrichmentData = mergeDiscoveryEnrichmentData({
      existingEnrichmentData: lead.enrichmentData,
      incomingEnrichmentData: scored.enrichmentData,
      alternateEmailCandidate: singleLeadAltEmail,
    });

    await prisma.$transaction(
      async (tx) => {
        await tx.lead.update({
          where: { id: leadId },
          data: {
            qualificationScore:
              scored.qualificationScore,
            qualificationReason:
              scored.qualificationReason,
            breakdownScores:
              scored.breakdownScores as unknown as Prisma.InputJsonValue,
            recommendedAction:
              scored.recommendedAction,
            enrichmentData:
              mergedSingleEnrichmentData as Prisma.InputJsonValue,
            ...(singleLeadEmailPatch.email
              ? {
                  email: singleLeadEmailPatch.email,
                  emailStatus:
                    singleLeadEmailPatch.emailStatus as typeof EMAIL_STATUS[keyof typeof EMAIL_STATUS],
                  emailSource: singleLeadEmailPatch.emailSource,
                }
              : {}),
          },
        });

        const validSignals =
          scored.signals.filter((s) =>
            VALID_SIGNAL_TYPES.has(s.type)
          );

        logDroppedSignals(
          { leadId },
          scored.signals.length,
          validSignals.length,
          scored.signals
            .filter(
              (s) =>
                !VALID_SIGNAL_TYPES.has(
                  s.type
                )
            )
            .map((s) => s.type)
        );

        if (validSignals.length > 0) {
          await tx.leadSignal.createMany({
            data: validSignals.map((s) => ({
              leadId,
              signalType:
                s.type as SignalType,
              value: s.value,
              confidence: s.confidence,
              source: s.source,
              explanation: s.explanation,
            })),
            skipDuplicates: true,
          });
        }
      }
    );

    if (
      campaign.linkedInAccountId ||
      sequenceStepCount > 0
    ) {
      try {
        await initializeLeadSequence(
          leadId,
          campaignId
        );
      } catch (err) {
        logger.error(
          {
            err,
            leadId,
            campaignId,
          },
          "[research.agent] Lead enriched but sequence initialization failed — needs manual retry"
        );
      }
    }

    const hasEmail = !!(
      scored.email || lead.email
    );

    const qualifiesForEmailReveal =
      scored.qualificationScore >=
      resolveQualificationThreshold(
        campaign.qualificationThreshold
      ) &&
      scored.recommendedAction !==
      "DISQUALIFY";

    if (
      !hasEmail &&
      qualifiesForEmailReveal
    ) {
      enqueueEmailRevealForQualifiedLeads(
        [leadId],
        campaignId
      ).catch((err) =>
        logger.warn(
          {
            err,
            leadId,
            campaignId,
          },
          "[research.agent] Email reveal enqueue failed for single lead"
        )
      );
    }

    logger.info(
      {
        leadId,
        campaignId,
      },
      "[research.agent] Single lead research/enrichment complete"
    );

    return;
  }

  const allowedStatuses = [
    "RESEARCHING",
    "QUEUED",
    "SENDING",
    "GENERATING",
  ];

  if (!allowedStatuses.includes(campaign.status)) {
    logger.warn(
      {
        campaignId,
        status: campaign.status,
      },
      "[research.agent] Campaign status is not allowed for research — aborting"
    );

    return;
  }

  logger.info(
    {
      campaignId,
      campaignName: campaign.name,
    },
    "[research.agent] Starting research"
  );

  const apolloLimit = Math.min(
    Math.max(
      25,
      campaign.dailySendLimit * APOLLO_FETCH_MULTIPLIER
    ),
    APOLLO_MAX_TOTAL_CONTACTS
  );

  let remainingDiscoveryBudgetCents: number | null = null;
  if (
    campaign.enrichmentBudgetCents != null &&
    campaign.enrichmentBudgetCents > 0
  ) {
    const spentSoFar = await getCampaignEnrichmentSpend(campaignId);
    remainingDiscoveryBudgetCents = Math.max(
      0,
      campaign.enrichmentBudgetCents - spentSoFar
    );
  }

  const icpWebQuery =
    `${campaign.icpDescription} companies ${campaign.targetRegion ?? ""
      } ${campaign.targetIndustry ?? ""
      }`.trim();

  emitCampaignEvent({
    campaignId,
    type: "active",
    jobName: "run-research",
    label: "Research Agent",
    detail:
      "Searching providers & ICP context…",
    progress: 0,
  });

  let apolloContacts: ApolloContact[];
  let icpWebResults: SerperResult[];

  try {
    // ── Staged, cost-aware multi-provider discovery ─────────────
    // Stage 1 runs low-cost sources (SERP X-Ray, SERP Signals +
    // Company->Person pivot, Unipile if connected) and stops early
    // if the candidate pool already covers `apolloLimit`.
    // Stage 2 (Apollo / PDL) only runs to fill any remaining shortfall.
    const [discoveryResult, webResults] =
      await Promise.race([
        Promise.all([
          discoverProspects({
            icpDescription:
              campaign.icpDescription,
            targetIndustry:
              campaign.targetIndustry ??
              undefined,
            targetRegion:
              campaign.targetRegion ??
              undefined,
            limit: apolloLimit,
            oversampleMultiplier: 1.5,
            maxCandidates: Math.min(
              APOLLO_MAX_TOTAL_CONTACTS,
              Math.ceil(apolloLimit * 1.5),
            ),
            targetContactableYield: Math.max(
              10,
              campaign.dailySendLimit * 2
            ),
            campaignId,
            linkedInAccountId:
              campaign.linkedInAccountId,
            enrichmentBudgetCents:
              remainingDiscoveryBudgetCents,
          }),
          searchWeb(
            icpWebQuery,
            limiters
          ),
        ]),
        new Promise<never>(
          (_, reject) =>
            setTimeout(
              () =>
                reject(
                  new Error(
                    `[research.agent] discovery+searchWeb timed out after ${APOLLO_SEARCH_TIMEOUT_MS /
                    1000
                    }s — check provider API health`
                  )
                ),
              APOLLO_SEARCH_TIMEOUT_MS
            )
        ),
      ]);

    icpWebResults = webResults;

    // Map DiscoveryProspect[] → ApolloContact[] so the downstream
    // dedup, scoring, and lead-creation pipeline works unchanged.
    apolloContacts =
      discoveryResult.prospects.map(
        prospectToApolloContact
      );

    if (
      discoveryResult.failedProviders
        .length > 0
    ) {
      logger.warn(
        {
          failed:
            discoveryResult.failedProviders,
          campaignId,
        },
        "[research.agent] Some discovery providers failed — results are partial"
      );
    }
  } catch (err) {
    logger.error(
      {
        err,
        campaignId,
      },
      "[research.agent] Initial discovery/web search failed"
    );

    throw err;
  }

  logger.info(
    { count: apolloContacts.length },
    "[research.agent] Discovery returned contacts"
  );

  logger.info(
    { count: icpWebResults.length },
    "[research.agent] ICP web context fetched"
  );

  emitCampaignEvent({
    campaignId,
    type: "progress",
    jobName: "run-research",
    label: "Research Agent",
    detail: `Found ${apolloContacts.length} contacts from discovery · scoring against ICP`,
    progress: 5,
  });

  const existingLeadCount =
    await prisma.lead.count({
      where: {
        campaignId,
        deletedAt: null,
      },
    });

  if (
    apolloContacts.length === 0 &&
    existingLeadCount === 0
  ) {
    throw new Error(
      "Discovery returned zero contacts for the given ICP and filters. " +
      "Broaden the ICP description, remove restrictive employee ranges, or widen the target region."
    );
  }

  const contactsWithEmail =
    apolloContacts.filter((c) => c.email);

  const allEmails =
    contactsWithEmail.map((c) =>
      c.email!.toLowerCase()
    );

  const allApolloIds = [
    ...new Set(
      apolloContacts
        .flatMap((c) => {
          const isApollo =
            normaliseProviderNamespace(c._source ?? "apollo") === "apollo";
          const qualifiedSource = qualifyProviderSourceId(
            c._source ?? "apollo",
            c._sourceId,
          );
          const legacyBareApollo =
            isApollo && c._sourceId
              ? c._sourceId.replace(/^apollo:/i, "")
              : undefined;
          return [c.id, qualifiedSource, legacyBareApollo];
        })
        .filter((id): id is string => Boolean(id))
    ),
  ];

  const allOrgDomains = [
    ...new Set(
      apolloContacts
        .map((c) =>
          c.organization?.primary_domain?.toLowerCase()
        )
        .filter(
          (d): d is string => !!d
        )
    ),
  ];

  const dedupSets =
    await loadDeduplicationSets(
      campaignId,
      campaign.createdById,
      allEmails,
      allOrgDomains,
      allApolloIds
    );

  const seenEmailsInBatch =
    new Set<string>();

  const seenApolloIdsInBatch =
    new Set<string>();

  let suppressedCount = 0;
  let crossRunDuplicateCount = 0;
  let intraBatchDuplicateCount = 0;

  const contactsToProcess: ApolloContact[] =
    [];

  for (const contact of apolloContacts) {
    const email =
      contact.email?.toLowerCase();

    const {
      duplicate,
      reason,
    } = isDuplicate(
      contact,
      dedupSets,
      seenEmailsInBatch,
      seenApolloIdsInBatch
    );

    if (duplicate) {
      if (
        reason.startsWith("intra-batch")
      ) {
        intraBatchDuplicateCount++;
      } else if (
        reason.includes("suppressed")
      ) {
        suppressedCount++;
      } else {
        crossRunDuplicateCount++;
      }

      logger.debug(
        {
          contactId: contact.id,
          email,
          reason,
        },
        "[research.agent] Contact skipped"
      );

      continue;
    }

    if (email) {
      seenEmailsInBatch.add(email);
    }

    seenApolloIdsInBatch.add(
      contact.id
    );

    contactsToProcess.push(contact);
  }

  logger.info(
    {
      total: apolloContacts.length,
      toProcess:
        contactsToProcess.length,
      suppressed: suppressedCount,
      crossRunDuplicates:
        crossRunDuplicateCount,
      intraBatchDuplicates:
        intraBatchDuplicateCount,
    },
    "[research.agent] Contacts after deduplication"
  );

  if (contactsToProcess.length === 0) {
    if (existingLeadCount === 0) {
      throw new Error(
        "No new contacts were available after deduplication and there are no existing leads to process. " +
        "Broaden the ICP description, remove restrictive filters, or widen the target region."
      );
    }

    logger.info(
      {
        campaignId,
        existingLeadCount,
      },
      "[research.agent] No new Apollo contacts — scoring and enriching existing leads before GENERATING"
    );

    const unscoredLeads =
      await prisma.lead.findMany({
        where: {
          campaignId,
          deletedAt: null,
          outreachMessages: {
            none: {},
          },
          OR: [
            {
              qualificationScore: null,
            },
            {
              recommendedAction: null,
            },
          ],
          recommendedAction: {
            not: "DISQUALIFY",
          },
        },
        select: {
          id: true,
        },
        orderBy: {
          createdAt: "asc",
        },
      });

    const unscoredIds =
      unscoredLeads.map(
        (l) => l.id
      );

    const icpDescription =
      campaign.icpDescription;

    const qualificationThreshold =
      resolveQualificationThreshold(
        campaign.qualificationThreshold
      );

    let qualifiedIds: string[] = [];
    let disqualifiedCount = 0;

    if (
      unscoredIds.length > 0 &&
      icpDescription?.trim()
    ) {
      logger.info(
        {
          campaignId,
          unscoredCount:
            unscoredIds.length,
        },
        "[research.agent] Scoring existing unscored leads"
      );

      const SCORE_CHUNK = 10;

      for (
        let i = 0;
        i < unscoredIds.length;
        i += SCORE_CHUNK
      ) {
        const chunk =
          unscoredIds.slice(
            i,
            i + SCORE_CHUNK
          );

        try {
          const resultsMap =
            await runBatchLeadScoringAgent(
              chunk,
              icpDescription,
              false,
              qualificationThreshold
            );

          for (const [
            leadId,
            qualifies,
          ] of Object.entries(
            resultsMap
          )) {
            if (qualifies) {
              qualifiedIds.push(
                leadId
              );
            } else {
              disqualifiedCount++;
            }
          }
        } catch (err) {
          logger.warn(
            {
              err,
              campaignId,
              chunkStart: i,
            },
            "[research.agent] Batch scoring chunk failed for existing leads — skipping chunk"
          );
        }

        if (
          i + SCORE_CHUNK <
          unscoredIds.length
        ) {
          await assertPauseGuard(
            campaignId
          );
        }
      }

      logger.info(
        {
          campaignId,
          qualified:
            qualifiedIds.length,
          disqualified:
            disqualifiedCount,
          unscoredCount:
            unscoredIds.length,
        },
        "[research.agent] Existing lead scoring complete"
      );
    } else {
      const alreadyScoredLeads =
        await prisma.lead.findMany({
          where: {
            campaignId,
            deletedAt: null,
            outreachMessages: {
              none: {},
            },
            qualificationScore: {
              gte: qualificationThreshold,
            },
            recommendedAction: {
              not: "DISQUALIFY",
            },
          },
          select: {
            id: true,
          },
        });

      qualifiedIds =
        alreadyScoredLeads.map(
          (l) => l.id
        );
    }

    if (qualifiedIds.length > 0) {
      const needEnrichment =
        await prisma.lead.findMany({
          where: {
            id: {
              in: qualifiedIds,
            },
            OR: [
              {
                emailStatus: {
                  notIn: [
                    EMAIL_STATUS.FOUND,
                  ],
                },
              },
              {
                emailStatus: EMAIL_STATUS.FOUND,
                emailVerified: false,
                emailValidationStatus: "UNKNOWN",
                emailVerificationProvider: null,
              },
            ],
          },
          select: {
            id: true,
          },
        });

      const enrichIds =
        needEnrichment.map(
          (l) => l.id
        );

      if (enrichIds.length > 0) {
        logger.info(
          {
            campaignId,
            enrichIds:
              enrichIds.length,
          },
          "[research.agent] Running email enrichment inline for qualified leads"
        );

        let enrichmentError: unknown = null;
        try {
          await runBatchEmailEnrichmentAgent(
            enrichIds
          );
        } catch (err) {
          enrichmentError = err;
        }

        const contactableLeadCount = await prisma.lead.count({
          where: {
            campaignId,
            deletedAt: null,
            email: { not: null },
            emailStatus: EMAIL_STATUS.FOUND,
            ...(!campaign.linkedInAccountId
              ? campaign.catchAllPolicy === "SEND"
                ? {
                    OR: [
                      { emailVerified: true, emailValidationStatus: "VALID" },
                      { emailValidationStatus: "CATCH_ALL" },
                      { emailCatchAll: true },
                      ...unknownSendWhereClauses(),
                    ],
                  }
                : {
                    OR: [
                      {
                        emailVerified: true,
                        emailValidationStatus: "VALID",
                        emailCatchAll: false,
                      },
                      ...unknownSendWhereClauses(),
                    ],
                  }
              : {}),
          },
        });

        const pendingVerificationCount = await prisma.lead.count({
          where: {
            campaignId,
            deletedAt: null,
            emailStatus: "PENDING_VERIFICATION",
          },
        });

        verifyEnrichmentBarrier({
          campaignId,
          isLinkedInCampaign: Boolean(campaign.linkedInAccountId),
          contactableLeadCount,
          enrichmentError,
          pendingVerificationCount,
        });
      }
    }

    await prisma.campaign.update({
      where: {
        id: campaignId,
      },
      data: {
        status: "GENERATING",
      },
    });

    emitCampaignEvent({
      campaignId,
      type: "completed",
      jobName: "run-research",
      label: "Research Agent",
      detail: `${qualifiedIds.length} leads qualified (${disqualifiedCount} disqualified)`,
    });

    return;
  }

  const CHUNK_SIZE = 5;

  const qualificationThreshold =
    resolveQualificationThreshold(
      campaign.qualificationThreshold
    );

  const persistCap =
    Math.max(
      1,
      campaign.dailySendLimit
    ) * APOLLO_PERSIST_MULTIPLIER;

  let scoredCount = 0;
  let scoringFailureCount = 0;
  let placesEnrichmentMisses = 0;
  let webEnrichmentMisses = 0;

  const scoringTotal =
    contactsToProcess.length;

  let persistedCount = 0;
  let newlyCreatedCount = 0;
  let updatedCount = 0;
  let persistFailedCount = 0;
  let sequenceInitFailedCount = 0;

  const leadsNeedingEnrichment: string[] =
    [];

  for (
    let chunkStart = 0;
    chunkStart < contactsToProcess.length;
    chunkStart += CHUNK_SIZE
  ) {
    if (
      persistedCount >= persistCap
    ) {
      break;
    }

    if (
      chunkStart > 0 &&
      chunkStart %
      (CHUNK_SIZE * 2) ===
      0
    ) {
      await assertPauseGuard(
        campaignId
      );
    }

    const chunk =
      contactsToProcess.slice(
        chunkStart,
        chunkStart + CHUNK_SIZE
      );

    const chunkResults =
      await Promise.allSettled(
        chunk.map((contact) =>
          limiters.scoring(
            async () => {
              const companyName =
                contact.organization?.name ??
                "";

              const contactDomain =
                contact.organization?.primary_domain?.toLowerCase() ??
                null;

              const webQuery =
                contactDomain
                  ? `"${companyName}" "${contactDomain}" funding hiring news ${CURRENT_YEAR}`
                  : `${companyName} funding hiring news ${CURRENT_YEAR}`;

              const [
                rawPlaceData,
                companyWebResults,
              ] = await Promise.all([
                companyName
                  ? enrichWithGooglePlaces(
                    companyName,
                    contactDomain ??
                    undefined,
                    campaign.targetRegion ??
                    undefined,
                    limiters
                  ).catch(
                    () => null
                  )
                  : Promise.resolve(
                    null
                  ),

                companyName
                  ? searchWeb(
                    webQuery,
                    limiters
                  ).catch(
                    () =>
                      [] as SerperResult[]
                  )
                  : Promise.resolve(
                    []
                  ),
              ]);

              const placeData = (() => {
                if (!rawPlaceData)
                  return null;

                if (!contactDomain)
                  return rawPlaceData;

                const placeDomain =
                  extractDomain(
                    rawPlaceData.website
                  );

                return placeDomain &&
                  placeDomain !==
                  contactDomain
                  ? null
                  : rawPlaceData;
              })();

              if (!placeData) {
                placesEnrichmentMisses++;
              }

              if (
                companyWebResults.length ===
                0
              ) {
                webEnrichmentMisses++;
              }

              return withRetry(() =>
                withTimeout(
                  scoreAndQualifyLead({
                    contact,
                    placeData,
                    companyWebResults,
                    icpWebContext:
                      icpWebResults,
                    icpDescription:
                      campaign.icpDescription,
                    campaignId,
                  }),
                  LEAD_SCORE_TIMEOUT_MS
                )
              );
            }
          )
        )
      );

    const chunkScored: ScoredLead[] =
      [];

    for (const r of chunkResults) {
      scoredCount++;

      if (
        r.status ===
        "fulfilled"
      ) {
        chunkScored.push(
          r.value
        );
      } else {
        scoringFailureCount++;

        if (
          r.reason instanceof
          QuotaExhaustedError
        ) {
          throw r.reason;
        }

        logger.error(
          {
            err: r.reason,
          },
          "[research.agent] Failed to score contact"
        );
      }
    }

    const failureRate =
      scoringFailureCount /
      scoredCount;

    if (
      scoringFailureCount >=
      CHUNK_SIZE &&
      failureRate >
      SCORING_FAILURE_RATE_THRESHOLD
    ) {
      logger.warn(
        {
          campaignId,
          failureRate: `${(
            failureRate * 100
          ).toFixed(1)}%`,
          scoredCount,
        },
        "[research.agent] High scoring failure rate detected — proceeding with remaining contacts"
      );
    }

    emitCampaignEvent({
      campaignId,
      type: "progress",
      jobName: "run-research",
      label: "Research Agent",
      progress: Math.round(
        (scoredCount /
          scoringTotal) *
        80
      ),
      detail: `Scored ${scoredCount}/${scoringTotal} · ${chunkScored.length} qualified`,
      count: persistedCount,
    });

    const chunkQualified =
      chunkScored
        .filter(
          (l) =>
            shouldPersistResearchLead(l, qualificationThreshold) &&
            persistedCount < persistCap
        )
        .sort(
          (a, b) =>
            b.qualificationScore -
            a.qualificationScore
        );

    const persistResults =
      await Promise.allSettled(
        chunkQualified.map((lead) =>
          limiters.persist(
            async () => {
              const needsEmailVerification =
                !campaign.linkedInAccountId ||
                hasMailboxVerifier() ||
                Boolean(campaign.requireVerifiedEmailForGeneration);

              const emailStatus =
                lead.email && !needsEmailVerification
                  ? EMAIL_STATUS.FOUND
                  : EMAIL_STATUS.NOT_ATTEMPTED;

              const emailSource =
                lead.email
                  ? lead.source === "pdl"
                    ? EMAIL_SOURCE.PDL_SEARCH
                    : EMAIL_SOURCE.APOLLO_SEARCH
                  : null;

              const leadDomain =
                lead.domain ??
                extractDomain(lead.website) ??
                (lead.email
                  ? lead.email.split("@")[1]?.toLowerCase() ?? null
                  : null);

              const companyId =
                lead.companyName && lead.companyName !== "Unknown"
                  ? await upsertCompany({
                    name: lead.companyName,
                    website: lead.website,
                  }).catch(() => null)
                  : null;

              const {
                record,
                wasCreated,
              } =
                await prisma.$transaction(
                  async (tx) => {
                    const isApolloLead =
                      normaliseProviderNamespace(lead.source) === "apollo";
                    const legacyBareApolloId =
                      isApolloLead && lead.rawSourceId
                        ? lead.rawSourceId.replace(/^apollo:/i, "")
                        : null;

                    const existingLead =
                      await tx.lead.findFirst(
                        {
                          where: {
                            campaignId,
                            OR: [
                              { externalId: lead.apolloId },
                              ...(legacyBareApolloId &&
                                legacyBareApolloId !== lead.apolloId
                                ? [{ externalId: legacyBareApolloId }]
                                : []),
                              ...(lead.email
                                ? [{ email: lead.email.toLowerCase() }]
                                : []),
                            ],
                          },
                          select: {
                            id: true,
                            email: true,
                            emailStatus: true,
                            emailSource: true,
                            emailVerified: true,
                            emailValidationStatus: true,
                            emailVerifiedAddress: true,
                            emailVerifiedAt: true,
                            emailVerificationProvider: true,
                            enrichmentData: true,
                          },
                        }
                      );

                    const createdNew =
                      !existingLead;

                    const recordResult =
                      existingLead
                        ? await (() => {
                          const {
                            emailPatch,
                            alternateEmailToRecord,
                          } = buildLeadEmailUpdatePreservingVerification({
                            existingLead,
                            incomingEmail: lead.email,
                            incomingEmailStatus: emailStatus,
                            incomingEmailSource: emailSource,
                            incomingDiscoverySource: lead.source,
                            incomingSourceId: lead.rawSourceId,
                          });

                          const mergedEnrichment = mergeDiscoveryEnrichmentData({
                            existingEnrichmentData: existingLead.enrichmentData,
                            incomingEnrichmentData: lead.enrichmentData,
                            alternateEmailCandidate: alternateEmailToRecord,
                          });

                          return tx.lead.update(
                            {
                              where: {
                                id: existingLead.id,
                              },
                              data: {
                                qualificationScore:
                                  lead.qualificationScore,
                                qualificationReason:
                                  lead.qualificationReason,
                                breakdownScores:
                                  lead.breakdownScores as unknown as Prisma.InputJsonValue,
                                recommendedAction:
                                  lead.recommendedAction,
                                enrichmentData:
                                  mergedEnrichment as Prisma.InputJsonValue,
                                sequenceInitError:
                                  null,
                                ...(leadDomain ? { domain: leadDomain } : {}),
                                ...(companyId ? { companyId } : {}),
                                ...(emailPatch.email
                                  ? {
                                      email: emailPatch.email,
                                      emailStatus:
                                        emailPatch.emailStatus as typeof EMAIL_STATUS[keyof typeof EMAIL_STATUS],
                                      emailSource: emailPatch.emailSource,
                                    }
                                  : {}),
                              },
                            }
                          );
                        })()
                        : await tx.lead.create(
                          {
                            data: {
                              campaignId,
                              companyId,
                              companyName:
                                lead.companyName,
                              website:
                                lead.website,
                              domain:
                                leadDomain,
                              linkedinUrl:
                                lead.linkedinUrl,
                              firstName:
                                lead.firstName,
                              lastName:
                                lead.lastName,
                              email:
                                lead.email
                                  ? lead.email.toLowerCase()
                                  : undefined,
                              title:
                                lead.title,
                              qualificationScore:
                                lead.qualificationScore,
                              qualificationReason:
                                lead.qualificationReason,
                              breakdownScores:
                                lead.breakdownScores as unknown as Prisma.InputJsonValue,
                              recommendedAction:
                                lead.recommendedAction,
                              enrichmentData:
                                lead.enrichmentData as Prisma.InputJsonValue,
                              source:
                                lead.source,
                              externalId:
                                lead.apolloId,
                              emailStatus,
                              emailSource,
                              emailVerified:
                                false,
                            },
                          }
                        );

                    const validSignals =
                      lead.signals.filter(
                        (s) =>
                          VALID_SIGNAL_TYPES.has(
                            s.type
                          )
                      );

                    logDroppedSignals(
                      {
                        leadApolloId:
                          lead.apolloId,
                      },
                      lead.signals
                        .length,
                      validSignals.length,
                      lead.signals
                        .filter(
                          (s) =>
                            !VALID_SIGNAL_TYPES.has(
                              s.type
                            )
                        )
                        .map(
                          (s) =>
                            s.type
                        )
                    );

                    if (
                      validSignals.length >
                      0
                    ) {
                      await tx.leadSignal.createMany(
                        {
                          data: validSignals.map(
                            (s) => ({
                              leadId:
                                recordResult.id,
                              signalType:
                                s.type as SignalType,
                              value:
                                s.value,
                              confidence:
                                s.confidence,
                              source:
                                s.source,
                              explanation:
                                s.explanation,
                            })
                          ),
                          skipDuplicates:
                            true,
                        }
                      );
                    }

                    return {
                      record:
                        recordResult,
                      wasCreated:
                        createdNew,
                    };
                  }
                );

              if (
                campaign.linkedInAccountId ||
                sequenceStepCount >
                0
              ) {
                try {
                  await initializeLeadSequence(
                    record.id,
                    campaignId
                  );

                  if (
                    (
                      await prisma.lead.findUnique(
                        {
                          where: {
                            id: record.id,
                          },
                          select: {
                            sequenceInitError:
                              true,
                          },
                        }
                      )
                    )
                      ?.sequenceInitError
                  ) {
                    await prisma.lead.update(
                      {
                        where: {
                          id: record.id,
                        },
                        data: {
                          sequenceInitError:
                            null,
                        },
                      }
                    );
                  }
                } catch (seqErr) {
                  sequenceInitFailedCount++;

                  const errMsg =
                    seqErr instanceof
                      Error
                      ? seqErr.message
                      : String(seqErr);

                  logger.error(
                    {
                      err: seqErr,
                      leadId:
                        record.id,
                      campaignId,
                    },
                    "[research.agent] Sequence initialization failed"
                  );

                  await prisma.lead
                    .update({
                      where: {
                        id: record.id,
                      },
                      data: {
                        sequenceInitError:
                          errMsg.slice(
                            0,
                            500
                          ),
                      },
                    })
                    .catch(
                      (dbErr) =>
                        logger.error(
                          {
                            dbErr,
                            leadId:
                              record.id,
                          },
                          "[research.agent] Failed to write sequenceInitError"
                        )
                    );
                }
              }

              if (record.emailStatus === EMAIL_STATUS.NOT_ATTEMPTED) {
                leadsNeedingEnrichment.push(
                  record.id
                );
              }

              return {
                wasCreated,
                companyName:
                  record.companyName,
              };
            }
          )
        )
      );

    const chunkNewCompanies: string[] =
      [];

    for (const r of persistResults) {
      if (
        r.status ===
        "fulfilled"
      ) {
        persistedCount++;

        if (r.value.wasCreated) {
          newlyCreatedCount++;

          if (
            r.value.companyName
          ) {
            chunkNewCompanies.push(
              r.value.companyName
            );
          }
        } else {
          updatedCount++;
        }
      } else {
        persistFailedCount++;

        logger.error(
          {
            err: r.reason,
          },
          "[research.agent] Failed to persist lead"
        );
      }
    }

    if (
      chunkNewCompanies.length >
      0
    ) {
      const sample =
        chunkNewCompanies
          .slice(0, 3)
          .join(" · ");

      const overflow =
        chunkNewCompanies.length >
          3
          ? ` +${chunkNewCompanies.length -
          3
          }`
          : "";

      emitCampaignEvent({
        campaignId,
        type: "progress",
        jobName: "run-research",
        label: "Research Agent",
        progress: Math.round(
          80 +
          (persistedCount /
            persistCap) *
          20
        ),
        detail: `Discovered ${sample}${overflow}`,
        count: persistedCount,
      });
    }
  }

  if (scoringTotal > 0) {
    const placesMissRate =
      placesEnrichmentMisses /
      scoringTotal;

    const webMissRate =
      webEnrichmentMisses /
      scoringTotal;

    logger.info(
      {
        scoringTotal,
        placesEnrichmentMisses,
        placesEnrichmentMissRate:
          Number(
            placesMissRate.toFixed(
              2
            )
          ),
        webEnrichmentMisses,
        webEnrichmentMissRate:
          Number(
            webMissRate.toFixed(
              2
            )
          ),
      },
      "[research.agent] Enrichment coverage for this run"
    );

    if (
      placesMissRate >
      ENRICHMENT_MISS_RATE_WARNING_THRESHOLD
    ) {
      logger.warn(
        {
          placesEnrichmentMisses,
          scoringTotal,
        },
        "[research.agent] Google Places enrichment missing for majority of contacts — check GOOGLE_PLACES_API_KEY / quota"
      );
    }

    if (
      webMissRate >
      ENRICHMENT_MISS_RATE_WARNING_THRESHOLD
    ) {
      logger.warn(
        {
          webEnrichmentMisses,
          scoringTotal,
        },
        "[research.agent] Serper web enrichment missing for majority of contacts — check SERPER_API_KEY / quota"
      );
    }
  }

  const qualificationRate =
    scoredCount > 0
      ? (
        (persistedCount /
          scoredCount) *
        100
      ).toFixed(1)
      : "0.0";

  logger.info(
    {
      qualificationRate: `${qualificationRate}%`,
      scored: scoredCount,
      persisted:
        persistedCount,
    },
    "[research.agent] Qualification and persistence rate"
  );

  // ── Inline contact resolution & verification BEFORE entering GENERATING ──
  // generate-message.execution.ts requires `email != null` and `emailStatus = "FOUND"`.
  // Running batch email enrichment inline ensures SERP, LinkedIn, and Apollo leads
  // have resolved, verified emails ready before generatorNode runs.
  const verifiedContactableWhere: Prisma.LeadWhereInput =
    !campaign.linkedInAccountId
      ? campaign.catchAllPolicy === "SEND"
        ? {
            campaignId,
            deletedAt: null,
            email: { not: null },
            emailStatus: EMAIL_STATUS.FOUND,
            OR: [
              { emailVerified: true, emailValidationStatus: "VALID" },
              { emailValidationStatus: "CATCH_ALL" },
              { emailCatchAll: true },
              ...unknownSendWhereClauses(),
            ],
          }
        : {
            campaignId,
            deletedAt: null,
            email: { not: null },
            emailStatus: EMAIL_STATUS.FOUND,
            OR: [
              {
                emailVerified: true,
                emailValidationStatus: "VALID",
                emailCatchAll: false,
              },
              ...unknownSendWhereClauses(),
            ],
          }
      : {
          campaignId,
          deletedAt: null,
          email: { not: null },
          emailStatus: EMAIL_STATUS.FOUND,
        };

  if (
    leadsNeedingEnrichment.length >
    0
  ) {
    logger.info(
      {
        campaignId,
        enrichCount:
          leadsNeedingEnrichment.length,
      },
      "[research.agent] Running cheapest-first email enrichment inline before GENERATING"
    );

    let enrichmentError: unknown = null;
    try {
      await runBatchEmailEnrichmentAgent(
        leadsNeedingEnrichment
      );
    } catch (err) {
      enrichmentError = err;
    }

    const contactableLeadCount = await prisma.lead.count({
      where: verifiedContactableWhere,
    });

    const pendingVerificationCount = await prisma.lead.count({
      where: {
        campaignId,
        deletedAt: null,
        emailStatus: "PENDING_VERIFICATION",
      },
    });

    verifyEnrichmentBarrier({
      campaignId,
      isLinkedInCampaign: Boolean(campaign.linkedInAccountId),
      contactableLeadCount,
      enrichmentError,
      pendingVerificationCount,
    });
  } else {
    const contactableLeadCount = await prisma.lead.count({
      where: verifiedContactableWhere,
    });

    const pendingVerificationCount = await prisma.lead.count({
      where: {
        campaignId,
        deletedAt: null,
        emailStatus: "PENDING_VERIFICATION",
      },
    });

    verifyEnrichmentBarrier({
      campaignId,
      isLinkedInCampaign: Boolean(campaign.linkedInAccountId),
      contactableLeadCount,
      pendingVerificationCount,
    });
  }

  await prisma.campaign.update({
    where: {
      id: campaignId,
    },
    data: {
      status: "GENERATING",
    },
  });

  logger.info(
    {
      persisted:
        persistedCount,
      newlyCreated:
        newlyCreatedCount,
      updated:
        updatedCount,
      failed:
        persistFailedCount,
      sequenceInitFailed:
        sequenceInitFailedCount,
      enrichmentLeads:
        leadsNeedingEnrichment.length,
      total: scoredCount,
    },
    "[research.agent] Lead persistence complete"
  );

  emitCampaignEvent({
    campaignId,
    type: "completed",
    jobName: "run-research",
    label: "Research Agent",
    detail: `${persistedCount} leads persisted (${newlyCreatedCount} new)`,
  });

  logger.info(
    { campaignId },
    "[research.agent] Done. Returning control to orchestrator."
  );
}