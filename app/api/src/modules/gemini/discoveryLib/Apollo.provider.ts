import { logger } from "../../../lib/logger";
import { ApiKeyVault } from "../../../lib/key-manager";
import { circuitBreakerAllow, circuitBreakerFailure, circuitBreakerSuccess } from "./circuit.breaker";
import {
    APOLLO_SEARCH_PER_PAGE,
    APOLLO_MAX_PAGES,
    APOLLO_PAGE_CONCURRENCY,
    APOLLO_INTERPAGE_DELAY_MS,
    APOLLO_FAILED_PAGE_RETRY_DELAY_MS,
    APOLLO_CONFIDENCE,
    EXTERNAL_FETCH_TIMEOUT_MS,
    RETRY_MAX_ATTEMPTS,
    RETRY_BASE_DELAY_MS,
    SOURCE_WEIGHTS,
} from "./discovery.constants";
import { computeWeightedScore } from "./discovery";
import type { ApolloPersonResult, ApolloPageResult, DiscoveredLead } from "./discovery.types";

const CB = "apollo";
const apolloVault = new ApiKeyVault("apollo", "APOLLO_API_KEYS");

export const APOLLO_API_SEARCH_URL = "https://api.apollo.io/api/v1/mixed_people/api_search";

export function buildApolloApiSearchUrl(body: Record<string, unknown>): string {
    const url = new URL(APOLLO_API_SEARCH_URL);
    for (const [key, val] of Object.entries(body)) {
        if (val === undefined || val === null) continue;
        if (Array.isArray(val)) {
            for (const item of val) {
                if (item !== undefined && item !== null && String(item).trim() !== "") {
                    url.searchParams.append(`${key}[]`, String(item));
                }
            }
        } else {
            url.searchParams.set(key, String(val));
        }
    }
    return url.toString();
}

export function sanitizeApolloLastName(raw?: string | null): string | null {
    if (!raw || typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes("*")) return null;
    return trimmed;
}

export interface NormalizedApolloApiSearchPerson extends ApolloPersonResult {
    id: string;
    first_name: string | null;
    last_name: string | null;
    email: string | null;
    title: string | null;
    linkedin_url: string | null;
    organization_name: string | null;
    organization: {
        name: string | null;
        website_url: string | null;
        linkedin_url: string | null;
        primary_domain: string | null;
    } | null;
}

export interface NormalizedApolloApiSearchResponse {
    people: NormalizedApolloApiSearchPerson[];
    totalEntries: number | null;
    totalPages: number | null;
}

/**
 * Shared normalizer for `/api/v1/mixed_people/api_search` responses used across
 * both `Apollo.provider.ts` and `gemini.agent.ts` / `apollo.discovery.ts`.
 *
 * - Extracts top-level `total_entries` or `pagination.total_entries`
 * - Computes `totalPages` from `pagination.total_pages` or `Math.ceil(totalEntries / perPage)`
 * - Sanitizes asterisk-obfuscated `last_name` / `last_name_obfuscated`
 * - Normalizes `organization` (`name`, `website_url`, `primary_domain`) and `organization_name`
 */
export function normalizeApolloApiSearchResponse(
    raw: unknown,
    perPage = APOLLO_SEARCH_PER_PAGE,
): NormalizedApolloApiSearchResponse {
    const obj = (raw && typeof raw === "object" ? raw : {}) as {
        total_entries?: number | null;
        pagination?: {
            total_entries?: number | null;
            total_pages?: number | null;
        } | null;
        people?: Array<Record<string, unknown>>;
        contacts?: Array<Record<string, unknown>>;
    };

    const totalEntries =
        typeof obj.total_entries === "number"
            ? obj.total_entries
            : typeof obj.pagination?.total_entries === "number"
              ? obj.pagination.total_entries
              : null;

    const totalPages =
        typeof obj.pagination?.total_pages === "number"
            ? obj.pagination.total_pages
            : totalEntries !== null && perPage > 0
              ? Math.ceil(totalEntries / perPage)
              : null;

    const rawPeople = Array.isArray(obj.people)
        ? obj.people
        : Array.isArray(obj.contacts)
          ? obj.contacts
          : [];

    const people: NormalizedApolloApiSearchPerson[] = rawPeople.map((p) => {
        const rawOrg =
            p.organization && typeof p.organization === "object"
                ? (p.organization as Record<string, unknown>)
                : null;
        const orgName =
            (typeof p.organization_name === "string" && p.organization_name.trim()
                ? p.organization_name.trim()
                : null) ??
            (typeof rawOrg?.name === "string" && rawOrg.name.trim()
                ? rawOrg.name.trim()
                : null);
        const websiteUrl =
            typeof rawOrg?.website_url === "string" && rawOrg.website_url.trim()
                ? rawOrg.website_url.trim()
                : null;
        const primaryDomain =
            typeof rawOrg?.primary_domain === "string" && rawOrg.primary_domain.trim()
                ? rawOrg.primary_domain.trim().toLowerCase()
                : null;
        const orgLinkedInUrl =
            typeof rawOrg?.linkedin_url === "string" && rawOrg.linkedin_url.trim()
                ? rawOrg.linkedin_url.trim()
                : null;

        const cleanLastName = sanitizeApolloLastName(
            (typeof p.last_name === "string" ? p.last_name : null) ??
                (typeof p.last_name_obfuscated === "string"
                    ? p.last_name_obfuscated
                    : null),
        );

        return {
            ...(p as unknown as ApolloPersonResult),
            id: typeof p.id === "string" ? p.id : String(p.id ?? ""),
            first_name:
                typeof p.first_name === "string" && p.first_name.trim()
                    ? p.first_name.trim()
                    : null,
            last_name: cleanLastName,
            email:
                typeof p.email === "string" &&
                p.email.includes("@") &&
                !p.email.includes("email_not_unlocked")
                    ? p.email.trim()
                    : null,
            title:
                typeof p.title === "string" && p.title.trim()
                    ? p.title.trim()
                    : null,
            linkedin_url:
                typeof p.linkedin_url === "string" && p.linkedin_url.trim()
                    ? p.linkedin_url.trim()
                    : null,
            organization_name: orgName,
            organization:
                orgName || websiteUrl || primaryDomain || orgLinkedInUrl
                    ? {
                          name: orgName,
                          website_url: websiteUrl,
                          linkedin_url: orgLinkedInUrl,
                          primary_domain: primaryDomain,
                      }
                    : null,
        };
    });

    return {
        people,
        totalEntries,
        totalPages,
    };
}

interface ApolloSearchParams {
    titles: string[];
    q?: string;
    industry?: string;
    region?: string;
    seniority?: string[];
    employeeRanges?: string[];
    fundingStages?: string[];
    technologies?: string[];
    startPage?: number;
}

const SENIORITY_MAP: Record<string, string> = {
    owner: "owner",
    founder: "founder",
    "c-suite": "c_suite",
    c_suite: "c_suite",
    "c-level": "c_suite",
    cxo: "c_suite",
    partner: "partner",
    vp: "vp",
    "vice president": "vp",
    head: "head",
    director: "director",
    manager: "manager",
    senior: "senior",
    entry: "entry",
    intern: "intern",
};

function normalizeApolloSeniorities(seniorities?: string[]): string[] {
    if (!Array.isArray(seniorities)) return [];
    const normalized = seniorities
        .map((s) => {
            if (typeof s !== "string") return "";
            const key = s.trim().toLowerCase();
            return SENIORITY_MAP[key] ?? key.replace(/[\s-]+/g, "_");
        })
        .filter(Boolean);
    return Array.from(new Set(normalized));
}

function normalizeApolloTechnologies(technologies?: string[]): string[] {
    if (!Array.isArray(technologies)) return [];
    const normalized = technologies
        .map((t) => (typeof t === "string" ? t.trim().toLowerCase().replace(/\s+/g, "_") : ""))
        .filter(Boolean);
    return Array.from(new Set(normalized));
}

async function apolloPageFetch(params: ApolloSearchParams & { page: number }): Promise<ApolloPageResult> {
    let key: string;
    try {
        key = await apolloVault.acquireKey("search");
    } catch (acquireErr) {
        return { ok: false, page: params.page, error: acquireErr };
    }

    if (!(await circuitBreakerAllow(CB))) {
        logger.warn({ page: params.page }, "[discovery/apollo] Circuit breaker open — skipping page fetch");
        return { ok: false, page: params.page, error: new Error("Circuit breaker open for apollo") };
    }

    const body: Record<string, unknown> = {
        person_titles: params.titles,
        page: params.page,
        per_page: APOLLO_SEARCH_PER_PAGE,
    };
    const keywords = [params.q?.trim(), params.industry?.trim()].filter(Boolean).join(" ");
    if (keywords) body.q_keywords = keywords;
    if (params.region) body.person_locations = [params.region];
    const normalizedSeniorities = normalizeApolloSeniorities(params.seniority);
    if (normalizedSeniorities.length) body.person_seniorities = normalizedSeniorities;
    if (params.employeeRanges?.length) body.organization_num_employees_ranges = params.employeeRanges;
    if (params.fundingStages?.length) body.organization_latest_funding_stage_cd = params.fundingStages;
    const normalizedTech = normalizeApolloTechnologies(params.technologies);
    if (normalizedTech.length) body.currently_using_any_of_technology_uids = normalizedTech;

    const requestUrl = buildApolloApiSearchUrl(body);
    let lastRateLimitDelay = 0;

    for (let attempt = 0; attempt < RETRY_MAX_ATTEMPTS; attempt++) {
        if (attempt > 0) {
            const backoff = lastRateLimitDelay > 0
                ? lastRateLimitDelay
                : RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
            await new Promise(r => setTimeout(r, backoff));
            lastRateLimitDelay = 0;
        }

        let res: Response;
        try {
            res = await fetch(requestUrl, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Cache-Control": "no-cache",
                    "X-Api-Key": key,
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
            });
        } catch (fetchErr) {
            if (attempt < RETRY_MAX_ATTEMPTS - 1) continue;
            await circuitBreakerFailure(CB);
            return { ok: false, page: params.page, error: fetchErr };
        }

        if (res.status === 429 || res.status === 401 || res.status === 402 || res.status === 403) {
            await apolloVault.reportFailure(key, res.status, "search");
            try {
                key = await apolloVault.acquireKey("search");
            } catch (exhaustedErr) {
                await circuitBreakerFailure(CB);
                return {
                    ok: false,
                    page: params.page,
                    error:
                        exhaustedErr instanceof Error
                            ? exhaustedErr
                            : new Error(`Apollo key exhausted (HTTP ${res.status}) on page ${params.page}`),
                };
            }
            const retryAfter = res.status === 429 ? Number(res.headers.get("retry-after") ?? 2) * 1_000 : 0;
            lastRateLimitDelay = retryAfter;
            if (attempt < RETRY_MAX_ATTEMPTS - 1) continue;
            await circuitBreakerFailure(CB);
            return {
                ok: false,
                page: params.page,
                error: new Error(`Apollo key exhausted on page ${params.page} after ${RETRY_MAX_ATTEMPTS} attempts`),
            };
        }

        if (res.status >= 500) {
            if (attempt < RETRY_MAX_ATTEMPTS - 1) continue;
            await circuitBreakerFailure(CB);
            return { ok: false, page: params.page, error: new Error(`Apollo ${res.status} on page ${params.page}`) };
        }

        if (!res.ok) {
            logger.warn({ status: res.status, page: params.page }, "[discovery/apollo] Non-OK response");
            return {
                ok: false,
                page: params.page,
                error: new Error(`Apollo HTTP ${res.status} on page ${params.page}`),
            };
        }

        const rawData = await res.json();
        await circuitBreakerSuccess(CB);
        const normalized = normalizeApolloApiSearchResponse(rawData, APOLLO_SEARCH_PER_PAGE);
        return { ok: true, page: params.page, people: normalized.people };
    }

    await circuitBreakerFailure(CB);
    return { ok: false, page: params.page, error: new Error(`Apollo page ${params.page} exhausted all retry attempts`) };
}

export async function apolloPeopleSearchMultiPage(
    params: ApolloSearchParams & { maxPages?: number; throwOnAllFailed?: boolean },
): Promise<ApolloPersonResult[]> {
    const startPage = Math.max(1, params.startPage ?? 1);
    const maxPagesCount = params.maxPages ?? APOLLO_MAX_PAGES;
    const endPage = startPage + maxPagesCount - 1;
    const {
        maxPages: _dropped,
        startPage: _droppedStart,
        throwOnAllFailed,
        ...searchParams
    } = { ...params, maxPages: maxPagesCount };
    const all: ApolloPersonResult[] = [];
    const failedPages: number[] = [];
    let succeededPages = 0;
    let lastFailure: unknown = null;

    for (let pageStart = startPage; pageStart <= endPage; pageStart += APOLLO_PAGE_CONCURRENCY) {
        if (!(await circuitBreakerAllow(CB))) {
            logger.warn({ pageStart }, "[discovery/apollo] Circuit breaker open — aborting pagination");
            lastFailure = lastFailure ?? new Error("Circuit breaker open for apollo");
            break;
        }

        const batchSize = Math.min(APOLLO_PAGE_CONCURRENCY, endPage - pageStart + 1);
        const pages = Array.from({ length: batchSize }, (_, i) => pageStart + i);

        const batchResults = await Promise.all(
            pages.map(page => apolloPageFetch({ ...searchParams, page })),
        );

        let exhausted = false;
        let anySucceededInBatch = false;
        for (const result of batchResults) {
            if (result.ok) {
                succeededPages++;
                anySucceededInBatch = true;
                all.push(...result.people);
                if (result.people.length < APOLLO_SEARCH_PER_PAGE) exhausted = true;
            } else {
                lastFailure = result.error;
                logger.warn({ page: result.page, error: result.error }, "[discovery/apollo] Page fetch failed — queued for retry");
                failedPages.push(result.page);
            }
        }

        // If every page in the first batch failed (e.g. key missing/403), don't hammer remaining pages
        if (!anySucceededInBatch && !(await apolloVault.hasAvailableKey("search"))) {
            break;
        }

        if (exhausted) break;
        if (pageStart + batchSize <= endPage) {
            await new Promise(r => setTimeout(r, APOLLO_INTERPAGE_DELAY_MS));
        }
    }

    if (failedPages.length > 0 && (await apolloVault.hasAvailableKey("search"))) {
        logger.info({ failedPages }, "[discovery/apollo] Retrying failed pages individually");
        for (const page of failedPages) {
            if (!(await circuitBreakerAllow(CB))) {
                logger.warn({ page }, "[discovery/apollo] Circuit breaker open — skipping failed page retry");
                break;
            }
            await new Promise(r => setTimeout(r, APOLLO_FAILED_PAGE_RETRY_DELAY_MS));
            const result = await apolloPageFetch({ ...searchParams, page });
            if (result.ok) {
                succeededPages++;
                all.push(...result.people);
                logger.info({ page, count: result.people.length }, "[discovery/apollo] Failed page recovered");
            } else {
                lastFailure = result.error;
                logger.warn({ page, error: result.error }, "[discovery/apollo] Page unrecoverable after dedicated retry");
            }
        }
    }

    if (throwOnAllFailed && succeededPages === 0 && lastFailure) {
        throw lastFailure instanceof Error ? lastFailure : new Error(String(lastFailure));
    }

    return all;
}

export function apolloPersonToDiscoveredLead(person: ApolloPersonResult): DiscoveredLead | null {
    const orgName = person.organization_name ?? (person.organization as { name?: string | null } | null)?.name ?? null;
    if (!orgName?.trim()) return null;

    const title = person.title ?? undefined;
    const website = person.organization?.website_url ?? undefined;
    const source = "apollo_search";
    const rawConfidence = APOLLO_CONFIDENCE;
    const sw = SOURCE_WEIGHTS[source]!;

    return {
        companyName: orgName,
        website,
        linkedinUrl: person.linkedin_url ?? person.organization?.linkedin_url ?? undefined,
        firstName: person.first_name ?? undefined,
        lastName: sanitizeApolloLastName(person.last_name) ?? undefined,
        title,
        email: person.email ?? undefined,
        externalId: person.id ? `apollo:${person.id.replace(/^apollo:/, "")}` : undefined,
        signalType: "INTENT_SIGNAL",
        signalValue: title
            ? `${title} at ${orgName}`
            : `Decision-maker at ${orgName}`,
        rawConfidence,
        sourceWeight: sw,
        weightedScore: computeWeightedScore(rawConfidence, source),
        explanation: "Direct contact identified via Apollo people search",
        source,
    };
}
