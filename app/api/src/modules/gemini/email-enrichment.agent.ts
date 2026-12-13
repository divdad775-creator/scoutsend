import { prisma } from "../../lib/prisma";
import { logger } from "../../lib/logger";
import { acquireLeadLock } from "../../lib/prisma-locks";
import { emailGenerationQueue } from "./campaign.queue";
import { emailEnrichmentQueue } from "./email-enrichment.queue";
import { enqueueCompanyScrape, enqueueCompanyScrapes } from "./company-scrape.queue";
import { createLinkedInProvider } from "../../lib/linkedIn";
import pLimit from "p-limit";
import { Prisma } from "@prisma/client";
import { enrichPersonWaterfall } from "../../lib/providers";
import { discoverDomainEmails, matchLeadToDiscovery } from "../../lib/website-email-discovery";
import dns from "dns";
import { ApiKeyVault } from "../../lib/key-manager";
import {
    buildEnrichmentCacheKey,
    getCachedEnrichmentValue,
    setCachedEnrichmentValue,
    type CachedEmailResolution,
} from "./enrichment-cache";
import { populateTechSignals } from "./discoveryLib/builtWith";
import { emitCampaignEvent } from "../../lib/campaign-events";
import { assertPublicHttpUrl } from "../../lib/url-safety";
import { redis } from "../../lib/ioredis";
import { recordEnrichmentCost, isCampaignBudgetExhausted, CampaignBudgetTracker } from "../leads/enrichment-cost.service";
import { inferAndApplyPatternFromSibling } from "../../lib/prospect-discovery/shared";
import { searchSerpEmail } from "../../lib/prospect-discovery/email-reveal";
import {
    hasFreshEmailVerificationProof,
    hasRecentEmailVerificationAttempt,
    isKnownEmailVerificationProvider,
    isUnknownSendAllowed,
    normalizeEmailCandidate,
    normalizeQualificationScoreTo100,
    normalizeQualificationThresholdTo100,
    parseHunterVerificationStatus,
    type EmailVerificationProvider,
    type EmailVerificationStatus,
} from "../../lib/email-verification";
import {
    hasMailboxVerifier,
    verifyEmailChain,
    type ChainProvider,
} from "../../lib/mail/verifier-chain";

const APOLLO_RETRY_BASE_MS = 2_000;
const APOLLO_REVEAL_MAX_RETRIES = 2;

const APOLLO_BULK_MATCH_SIZE = 10;
const EXTERNAL_FETCH_TIMEOUT_MS = 10_000;
const HUNTER_MIN_SCORE = 70;
const PAID_VERIFICATION_MIN_SCORE = 75;
const PAID_VERIFICATION_MIN_ACTION_SCORE = 70;
const apolloEnrichVault = new ApiKeyVault("apollo-enrich", "APOLLO_API_KEYS");
const hunterVault = new ApiKeyVault("hunter", "HUNTER_API_KEYS");

const CROSS_CAMPAIGN_CACHE_MAX_AGE_DAYS = 30;
const COMPANY_CONTEXT_FRESHNESS_MS = 14 * 24 * 60 * 60_000;

const MAX_VERIFICATION_RETRIES = 5;
const VERIFICATION_RETRY_BASE_DELAY_MS = 10 * 60_000;
const VERIFICATION_RETRY_MAX_DELAY_MS = 6 * 60 * 60_000;
const SERPER_TIMEOUT_MS = 5_000;
const WEBSITE_DISCOVERY_CACHE_TTL_S = 60 * 60 * 24 * 7;

export const EMAIL_STATUS = {
    NOT_ATTEMPTED: "NOT_ATTEMPTED",
    PENDING: "PENDING",
    FOUND: "FOUND",
    NOT_FOUND: "NOT_FOUND",
    PENDING_VERIFICATION: "PENDING_VERIFICATION",
} as const;
export type EmailStatus = (typeof EMAIL_STATUS)[keyof typeof EMAIL_STATUS];

export const EMAIL_SOURCE = {
    APOLLO_SEARCH: "APOLLO_SEARCH",
    APOLLO_REVEAL: "APOLLO_REVEAL",
    HUNTER: "HUNTER",
    CAMPAIGN_CACHE: "CAMPAIGN_CACHE",
    SIBLING_PATTERN: "SIBLING_PATTERN",
    SERP_SEARCH: "SERP_SEARCH",
    PDL_SEARCH: "PDL_SEARCH",
    WATERFALL: "WATERFALL",
    WEBSITE_DIRECT: "WEBSITE_DIRECT",
    WEBSITE_PATTERN: "WEBSITE_PATTERN",
    HARVESTAPI: "HARVESTAPI",
} as const;
export type EmailSource = (typeof EMAIL_SOURCE)[keyof typeof EMAIL_SOURCE];

export type EmailVerificationOutcome =
    | {
        kind: "verified";
        verified: boolean;
        catchAll: boolean;
        provider: ChainProvider;
      }
    | {
        kind: "unverified";
        status: "UNKNOWN" | "RISKY";
        provider: ChainProvider;
      }
    | { kind: "blocked" }
    | { kind: "not_configured" }
    | { kind: "transient_failure"; reason: string };

export class EnrichmentBarrierError extends Error {
    readonly campaignId: string;
    readonly reasonCode: "ENRICHMENT_EXECUTION_FAILED" | "ZERO_CONTACTABLE_LEADS";

    constructor(
        campaignId: string,
        reasonCode: "ENRICHMENT_EXECUTION_FAILED" | "ZERO_CONTACTABLE_LEADS",
        detail: string,
    ) {
        super(`[enrichment-barrier] ${detail}`);
        this.name = "EnrichmentBarrierError";
        this.campaignId = campaignId;
        this.reasonCode = reasonCode;
    }
}

/**
 * Enforces the synchronous enrichment barrier before a campaign can transition
 * from RESEARCHING to GENERATING.
 *
 * - Never allows generation to proceed if synchronous email enrichment threw an error.
 * - Never allows an email campaign (non-LinkedIn) to proceed to GENERATING with 0
 *   contactable leads (`email != null` and `emailStatus === "FOUND"`).
 */
export function verifyEnrichmentBarrier(params: {
    campaignId: string;
    isLinkedInCampaign: boolean;
    contactableLeadCount: number;
    enrichmentError?: unknown;
    pendingVerificationCount?: number;
}): void {
    if (params.enrichmentError != null) {
        const msg =
            params.enrichmentError instanceof Error
                ? params.enrichmentError.message
                : String(params.enrichmentError);
        throw new EnrichmentBarrierError(
            params.campaignId,
            "ENRICHMENT_EXECUTION_FAILED",
            `Email enrichment failed for campaign ${params.campaignId} (${msg}). Halting pipeline before message generation to prevent racing against incomplete contact data.`,
        );
    }

    if (!params.isLinkedInCampaign && params.contactableLeadCount <= 0) {
        // Before halting, check if any leads are still being verified — they may
        // become contactable once ZeroBounce transient failures resolve.
        const pendingVerificationCount = params.pendingVerificationCount ?? 0;
        if (pendingVerificationCount > 0) {
            // Don't halt the pipeline — there are leads awaiting verification
            // that may resolve to FOUND once retries succeed.
            return;
        }
        throw new EnrichmentBarrierError(
            params.campaignId,
            "ZERO_CONTACTABLE_LEADS",
            `Email enrichment finished for campaign ${params.campaignId} with 0 contactable leads (emailStatus=FOUND). Halting pipeline before message generation.`,
        );
    }
}

interface CachedEmailResult {
    email: string;
    verified: boolean;
    catchAll: boolean;
    verificationAddress?: string;
    verificationAt?: Date | string;
    verificationProvider?: string;
    validationStatus?: EmailVerificationStatus;
}

interface VerificationRetryState {
    [key: string]: unknown;
    retryCount: number;
    lastFailureReason: string;
    firstFailedAt: string;
    lastAttemptAt: string;
    exhausted: boolean;
}

function assertEnv(): void {
    const hasApollo = Boolean(process.env.APOLLO_API_KEYS || process.env.APOLLO_API_KEY);
    const hasHunter = Boolean(process.env.HUNTER_API_KEYS || process.env.HUNTER_API_KEY);
    if (!hasApollo || !hasHunter) {
        logger.info({ hasApollo, hasHunter }, "[email-enrichment] Checking optional enrichment API keys");
    }
    if (!hasMailboxVerifier()) {
        logger.warn(
            "[email-enrichment] No mailbox verifier is enabled (configure EMAIL_PROBE_* or MAILS_SO_API_KEY) — discovered emails remain unverified and cannot generate or send email outreach",
        );
    }
}

function extractDomain(
    enrichmentData: unknown,
    website: string | null | undefined,
    explicitDomain?: string | null,
): string | null {
    if (typeof explicitDomain === "string" && explicitDomain.trim()) {
        return explicitDomain.trim().replace(/^www\./, "").toLowerCase();
    }
    if (enrichmentData && typeof enrichmentData === "object") {
        const d = enrichmentData as Record<string, unknown>;
        if (typeof d.domain === "string" && d.domain) return d.domain.replace(/^www\./, "").toLowerCase();
    }
    if (website) {
        try {
            const w = website.trim();
            const href = /^https?:\/\//i.test(w) ? w : `https://${w}`;
            return new URL(href).hostname.replace(/^www\./, "").toLowerCase();
        } catch {
            return null;
        }
    }
    return null;
}

/**
 * Extracts a genuine Apollo person ID only when the lead originated from Apollo.
 * Never returns SERP, PDL, LinkedIn, or CSV externalIds so foreign IDs are never
 * sent to Apollo's /api/v1/people/bulk_match endpoint.
 */
export function extractApolloPersonId(lead: {
    externalId?: string | null;
    source?: string | null;
    enrichmentData?: unknown;
}): string | null {
    const ext = typeof lead.externalId === "string" ? lead.externalId.trim() : "";
    if (ext.startsWith("apollo:")) {
        const raw = ext.slice("apollo:".length).trim();
        return raw || null;
    }

    const foreignPrefix = /^(serp[:_-]|pdl[:_-]|li:|lead-|unipile[:_-]|csv[:_-]|linkedin)/i;
    if (foreignPrefix.test(ext)) {
        return null;
    }

    const src = (lead.source ?? "").toLowerCase();
    const isApolloSource = src === "apollo" || src === "apollo_search";

    if (isApolloSource && ext) {
        return ext;
    }

    if (lead.enrichmentData && typeof lead.enrichmentData === "object") {
        const ed = lead.enrichmentData as Record<string, unknown>;
        const rawApolloId = typeof ed.apolloId === "string" ? ed.apolloId.trim() : "";
        if (rawApolloId.startsWith("apollo:")) {
            const stripped = rawApolloId.slice("apollo:".length).trim();
            return stripped || null;
        }
        if (isApolloSource && rawApolloId && !foreignPrefix.test(rawApolloId)) {
            return rawApolloId;
        }
    }

    return null;
}

async function inferSiblingDomainEmail(params: {
    userId: string;
    companyId: string | null;
    domain: string | null;
    firstName: string | null;
    lastName: string | null;
    currentLeadId: string;
}): Promise<string | null> {
    const { userId, companyId, domain, firstName, lastName, currentLeadId } = params;
    if (!domain || !firstName || !lastName) return null;

    const sibling = await prisma.lead.findFirst({
        where: {
            id: { not: currentLeadId },
            deletedAt: null,
            email: { not: null },
            emailStatus: EMAIL_STATUS.FOUND,
            campaign: { createdById: userId },
            OR: [
                { domain },
                ...(companyId ? [{ companyId }] : []),
            ],
        },
        select: { email: true, firstName: true, lastName: true },
        orderBy: { lastEnrichedAt: "desc" },
    });

    if (!sibling?.email) return null;

    return inferAndApplyPatternFromSibling(
        sibling.email,
        sibling.firstName,
        sibling.lastName,
        firstName,
        lastName,
        domain,
    );
}

async function discoverWebsiteViaSerp(companyName: string): Promise<string | null> {
    const serperKey = process.env.SERPER_API_KEY || process.env.SERPER_API_KEYS;
    if (!serperKey) return null;

    const cacheKey = `website-discovery:serp:${Buffer.from(companyName.toLowerCase()).toString("base64url")}`;
    try {
        const cached = await redis.get(cacheKey);
        if (cached) return cached;
    } catch { }

    try {
        const res = await fetch("https://google.serper.dev/search", {
            method: "POST",
            headers: { "X-API-KEY": serperKey, "Content-Type": "application/json" },
            body: JSON.stringify({ q: `${companyName} official website`, num: 5 }),
            signal: AbortSignal.timeout(SERPER_TIMEOUT_MS),
        });
        if (!res.ok) return null;

        const data = (await res.json()) as { organic?: Array<{ link?: string }> };
        const hits = data.organic ?? [];

        for (const hit of hits) {
            const link = hit.link?.trim();
            if (!link) continue;
            try {
                const validated = await assertPublicHttpUrl(link);
                const website = validated.origin;
                await redis.set(cacheKey, website, "EX", WEBSITE_DISCOVERY_CACHE_TTL_S).catch(() => null);
                return website;
            } catch { }
        }
    } catch (err) {
        logger.warn({ err, companyName }, "[email-enrichment] SERP website discovery failed");
    }

    return null;
}

export function resolveCachedEmailVerification(
    input: {
        email: string;
        verified: boolean;
        catchAll: boolean;
        verificationAddress?: string | null;
        verificationAt?: Date | string | null;
        verificationProvider?: string | null;
        validationStatus?: string | null;
    },
    now: Date = new Date(),
): {
    verified: boolean;
    catchAll: boolean;
    verificationAddress?: string;
    verificationAt?: Date | string;
    verificationProvider?: EmailVerificationProvider;
    validationStatus: EmailVerificationStatus;
} {
    const trusted =
        !input.catchAll &&
        hasFreshEmailVerificationProof(
            {
                email: input.email,
                emailVerified: input.verified,
                emailVerifiedAddress: input.verificationAddress ?? null,
                emailVerifiedAt: input.verificationAt ?? null,
                emailVerificationProvider: input.verificationProvider ?? null,
                emailValidationStatus: input.validationStatus ?? "UNKNOWN",
            },
            now,
        );

    if (trusted) {
        return {
            verified: true,
            catchAll: false,
            verificationAddress: input.verificationAddress ?? undefined,
            verificationAt: input.verificationAt ?? undefined,
            verificationProvider: input.verificationProvider as EmailVerificationProvider,
            validationStatus: "VALID",
        };
    }

    const nonTrustedStatus: EmailVerificationStatus = input.catchAll
        ? "CATCH_ALL"
        : input.validationStatus === "RISKY"
            ? "RISKY"
            : "UNKNOWN";

    // Retain provider attribution for explicit CATCH_ALL / RISKY / inconclusive UNKNOWN,
    // never for an expired or malformed VALID proof.
    const retainedProvider: EmailVerificationProvider | undefined =
        input.validationStatus !== "VALID" &&
        isKnownEmailVerificationProvider(input.verificationProvider)
            ? input.verificationProvider
            : undefined;

    return {
        verified: false,
        catchAll: input.catchAll,
        verificationAddress: undefined,
        verificationAt: undefined,
        verificationProvider: retainedProvider,
        validationStatus: nonTrustedStatus,
    };
}

async function maybeResolveFromEnrichmentCache(params: {
    userId: string;
    companyId: string | null;
    firstName: string | null;
    lastName: string | null;
    domain: string | null;
    email: string | null;
}): Promise<CachedEmailResolution | null> {
    const key = buildEnrichmentCacheKey([
        params.companyId,
        params.firstName,
        params.lastName,
        params.domain,
        params.email,
        `tenant_${params.userId}`,
    ]);

    if (key === "enrichment:empty") return null;

    const cached = await getCachedEnrichmentValue<CachedEmailResolution>(
        key,
        "person",
        { createdById: params.userId },
    );

    if (!cached) return null;

    const resolved = resolveCachedEmailVerification(cached);

    return {
        ...cached,
        verified: resolved.verified,
        catchAll: resolved.catchAll,
        verificationAddress: resolved.verificationAddress,
        verificationAt: resolved.verificationAt,
        verificationProvider: resolved.verificationProvider,
        validationStatus: resolved.validationStatus,
    };
}

async function cacheResolvedEmail(params: {
    userId: string;
    companyId: string | null;
    firstName: string | null;
    lastName: string | null;
    domain: string | null;
    email: string | null;
    resolution: CachedEmailResolution;
}): Promise<void> {
    const key = buildEnrichmentCacheKey([
        params.companyId,
        params.firstName,
        params.lastName,
        params.domain,
        params.email,
        `tenant_${params.userId}`,
    ]);

    if (key === "enrichment:empty") return;

    const email = normalizeEmailCandidate(params.email ?? params.resolution.email);
    let resolvedCacheState = resolveCachedEmailVerification({
        email: email ?? params.resolution.email,
        verified: false,
        catchAll: params.resolution.catchAll,
        validationStatus: params.resolution.validationStatus,
        verificationProvider: params.resolution.verificationProvider,
    });

    // Cache input Booleans are not evidence. Recover proof and authoritative status
    // from the exact address's tenant-scoped database record instead.
    if (email) {
        const lead = await prisma.lead.findFirst({
            where: {
                email: { equals: email, mode: "insensitive" },
                emailStatus: EMAIL_STATUS.FOUND,
                deletedAt: null,
                campaign: { createdById: params.userId },
                ...(params.companyId ? { companyId: params.companyId } : {}),
            },
            select: {
                email: true,
                emailVerified: true,
                emailVerifiedAddress: true,
                emailVerifiedAt: true,
                emailVerificationProvider: true,
                emailValidationStatus: true,
            },
            orderBy: { lastEnrichedAt: "desc" },
        });

        if (lead?.email) {
            resolvedCacheState = resolveCachedEmailVerification({
                email: lead.email,
                verified: lead.emailVerified ?? false,
                catchAll: params.resolution.catchAll,
                verificationAddress: lead.emailVerifiedAddress,
                verificationAt: lead.emailVerifiedAt,
                verificationProvider: lead.emailVerificationProvider,
                validationStatus: lead.emailValidationStatus,
            });
        }
    }

    await setCachedEnrichmentValue(key, "person", {
        email: email ?? params.resolution.email,
        source: params.resolution.source,
        verified: resolvedCacheState.verified,
        catchAll: resolvedCacheState.catchAll,
        verificationAddress: resolvedCacheState.verificationAddress,
        verificationAt: resolvedCacheState.verificationAt,
        verificationProvider: resolvedCacheState.verificationProvider,
        validationStatus: resolvedCacheState.validationStatus,
    } satisfies CachedEmailResolution);
}

function readEnrichmentData(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function nextRetryState(existing: Record<string, unknown>, reason: string): VerificationRetryState {
    const prior = existing.emailVerification as Partial<VerificationRetryState> | undefined;
    const now = new Date().toISOString();
    const retryCount = (prior?.retryCount ?? 0) + 1;
    return {
        retryCount,
        lastFailureReason: reason,
        firstFailedAt: prior?.firstFailedAt ?? now,
        lastAttemptAt: now,
        exhausted: retryCount > MAX_VERIFICATION_RETRIES,
    };
}

const NICKNAME_GROUPS: string[][] = [
    ["robert", "rob", "bob", "bobby"],
    ["david", "dave"],
    ["michael", "mike"],
    ["alexander", "alex"],
    ["alexandra", "alex"],
    ["daniel", "dan", "danny"],
    ["christopher", "chris"],
    ["christian", "chris"],
    ["matthew", "matt"],
    ["william", "will", "bill", "billy"],
    ["james", "jim", "jimmy"],
    ["thomas", "tom", "tommy"],
    ["benjamin", "ben"],
    ["samuel", "sam"],
    ["samantha", "sam"],
    ["joseph", "joe", "joey"],
    ["nicholas", "nick"],
    ["gregory", "greg"],
    ["timothy", "tim"],
    ["steven", "stephen", "steve"],
    ["jonathan", "john", "jon", "jack"],
    ["richard", "rick", "dick"],
    ["charles", "charlie", "chuck"],
    ["andrew", "andy"],
    ["anthony", "tony"],
];

function cleanName(raw: string): string {
    return raw
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/\b(jr|sr|iii|ii|iv|esq|phd|md)\b/gi, "")
        .replace(/[^a-z\s]/g, " ")
        .trim();
}

function areFirstNamesEquivalent(firstA: string, firstB: string): boolean {
    const normA = cleanName(firstA).split(/\s+/)[0] ?? "";
    const normB = cleanName(firstB).split(/\s+/)[0] ?? "";

    if (!normA || !normB) return false;
    if (normA === normB) return true;

    for (const group of NICKNAME_GROUPS) {
        if (group.includes(normA) && group.includes(normB)) return true;
    }
    return false;
}

function isNameMatch(
    firstA: string | null | undefined,
    lastA: string | null | undefined,
    firstB: string | null | undefined,
    lastB: string | null | undefined,
): boolean {
    if (!firstA || !lastA || !firstB || !lastB) return false;

    const normLastA = cleanName(lastA).split(/\s+/)[0] ?? "";
    const normLastB = cleanName(lastB).split(/\s+/)[0] ?? "";

    if (!normLastA || !normLastB || normLastA !== normLastB) return false;

    return areFirstNamesEquivalent(firstA, firstB);
}

async function crossCampaignEmailCache(params: {
    companyId: string | null;
    firstName: string | null;
    lastName: string | null;
    campaignId: string;
    currentLeadId: string;
    userId: string;
}): Promise<CachedEmailResult | null> {
    const { companyId, firstName, lastName, campaignId, currentLeadId, userId } = params;

    if (!companyId || !firstName || !lastName) return null;

    const freshnessCutoff = new Date(
        Date.now() - CROSS_CAMPAIGN_CACHE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000,
    );

    const candidates = await prisma.lead.findMany({
        where: {
            companyId,
            campaign: { createdById: userId },
            emailStatus: EMAIL_STATUS.FOUND,
            email: { not: null },
            id: { not: currentLeadId },
            deletedAt: null,
            lastEnrichedAt: { gte: freshnessCutoff },
        },
        select: {
            firstName: true,
            lastName: true,
            email: true,
            emailVerified: true,
            emailCatchAll: true,
            emailVerifiedAddress: true,
            emailVerifiedAt: true,
            emailVerificationProvider: true,
            emailValidationStatus: true,
        },
        orderBy: { lastEnrichedAt: "desc" },
        take: 20,
    });

    for (const candidate of candidates) {
        if (
            !candidate.email ||
            !isNameMatch(firstName, lastName, candidate.firstName, candidate.lastName)
        ) {
            continue;
        }

        const { blocked } = await isEmailBlockedForCampaign(
            candidate.email,
            campaignId,
            userId,
            currentLeadId,
        );

        if (blocked) continue;

        const resolved = resolveCachedEmailVerification({
            email: candidate.email,
            verified: candidate.emailVerified ?? false,
            catchAll: candidate.emailCatchAll,
            verificationAddress: candidate.emailVerifiedAddress,
            verificationAt: candidate.emailVerifiedAt,
            verificationProvider: candidate.emailVerificationProvider,
            validationStatus: candidate.emailValidationStatus,
        });

        return {
            email: candidate.email,
            verified: resolved.verified,
            catchAll: resolved.catchAll,
            verificationAddress: resolved.verificationAddress,
            verificationAt: resolved.verificationAt,
            verificationProvider: resolved.verificationProvider,
            validationStatus: resolved.validationStatus,
        };
    }

    return null;
}

async function revealEmailsViaApollo(apolloIds: string[]): Promise<Map<string, string>> {
    if (apolloIds.length === 0) return new Map();

    let key: string;
    try {
        key = await apolloEnrichVault.acquireKey();
    } catch (err) {
        logger.warn(
            { err: err instanceof Error ? err.message : String(err), apolloIdsCount: apolloIds.length },
            "[email-enrichment] revealEmailsViaApollo key acquisition failed — failing over to Hunter/Website/Waterfall pipeline",
        );
        return new Map();
    }

    const result = new Map<string, string>();
    let lastError: unknown;

    for (let attempt = 0; attempt <= APOLLO_REVEAL_MAX_RETRIES; attempt++) {
        if (attempt > 0) {
            await new Promise(r => setTimeout(r, APOLLO_RETRY_BASE_MS * 2 ** (attempt - 1)));
        }

        try {
            const res = await fetch("https://api.apollo.io/api/v1/people/bulk_match", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "X-Api-Key": key,
                },
                body: JSON.stringify({
                    details: apolloIds.map(id => ({ id })),
                    reveal_personal_emails: false,
                    reveal_phone_number: false,
                }),
                signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
            });

            if (res.status === 429 || res.status === 401 || res.status === 402 || res.status === 403) {
                await apolloEnrichVault.reportFailure(key, res.status);
                try { key = await apolloEnrichVault.acquireKey(); } catch { return result; }
                const retryAfter = res.status === 429 ? Number(res.headers.get("retry-after") ?? 5) * 1000 : 0;
                if (retryAfter > 0) await new Promise(r => setTimeout(r, retryAfter));
                lastError = new Error(`Apollo key exhausted (${res.status})`);
                continue;
            }

            if (!res.ok) {
                lastError = new Error(`Apollo bulk_match HTTP ${res.status}`);
                continue;
            }

            const data = await res.json() as {
                matches?: Array<{ id?: string; email?: string }>;
            };

            for (const match of data.matches ?? []) {
                if (match.id && match.email && match.email.includes("@")) {
                    result.set(match.id, match.email.toLowerCase());
                }
            }

            return result;
        } catch (err) {
            lastError = err;
        }
    }

    logger.warn({ err: lastError, apolloIds }, "[email-enrichment] revealEmailsViaApollo exhausted retries");
    return result;
}

async function findEmailViaHunter(params: {
    domain: string;
    firstName: string;
    lastName: string;
}): Promise<{ email: string; verificationStatus: EmailVerificationStatus } | null> {
    const { domain, firstName, lastName } = params;

    let key: string;
    try {
        key = await hunterVault.acquireKey();
    } catch {
        return null;
    }

    for (let attempt = 0; attempt < 3; attempt++) {
        const url = new URL("https://api.hunter.io/v2/email-finder");
        url.searchParams.set("domain", domain);
        url.searchParams.set("first_name", firstName);
        url.searchParams.set("last_name", lastName);
        url.searchParams.set("api_key", key);

        try {
            const res = await fetch(url.toString(), {
                signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
            });

            if (res.status === 404) return null;

            if (res.status === 429 || res.status === 401 || res.status === 402 || res.status === 403) {
                await hunterVault.reportFailure(key, res.status);
                try { key = await hunterVault.acquireKey(); } catch { return null; }
                continue;
            }

            if (!res.ok) {
                logger.warn({ status: res.status, domain }, "[email-enrichment] Hunter non-OK");
                return null;
            }

            const data = await res.json() as {
                data?: {
                    email?: string;
                    score?: number;
                    verification?: { status?: string };
                };
            };

            const email = data.data?.email;
            const score = data.data?.score ?? 0;

            if (!email || score < HUNTER_MIN_SCORE) return null;

            const verificationStatus = parseHunterVerificationStatus(
                data.data?.verification?.status,
            );
            if (verificationStatus === "INVALID") {
                return null;
            }

            return {
                email,
                verificationStatus,
            };
        } catch (err) {
            logger.warn({ err, domain }, "[email-enrichment] Hunter fetch failed");
            return null;
        }
    }

    return null;
}

async function verifyEmailWithMailboxProvider(
    email: string,
    ctx?: { leadId?: string; campaignId?: string },
): Promise<EmailVerificationOutcome> {
    const outcome = await verifyEmailChain(email, undefined, undefined, ctx);

    switch (outcome.kind) {
        case "not_configured":
            return { kind: "not_configured" };
        case "transient":
            return { kind: "transient_failure", reason: outcome.reason };
        case "inconclusive":
            return { kind: "unverified", status: "UNKNOWN", provider: outcome.provider };
        case "result":
            switch (outcome.status) {
                case "VALID":
                    return {
                        kind: "verified",
                        verified: true,
                        catchAll: false,
                        provider: outcome.provider,
                    };
                case "CATCH_ALL":
                    return {
                        kind: "verified",
                        verified: false,
                        catchAll: true,
                        provider: outcome.provider,
                    };
                case "INVALID":
                    return { kind: "blocked" };
                case "RISKY":
                    return {
                        kind: "unverified",
                        status: "RISKY",
                        provider: outcome.provider,
                    };
            }
    }
}

const inFlightCompanyScrapes = new Map<string, Promise<void>>();

export async function scrapeAndPersistCompanyContext(
    leadId: string,
    website: string,
    forceRefresh = false,
): Promise<void> {
    const current = await prisma.lead.findUnique({
        where: { id: leadId },
        select: { companyId: true, enrichmentData: true },
    });

    if (!current?.companyId) return;
    const companyId = current.companyId;

    const alreadyRunning = inFlightCompanyScrapes.get(companyId);
    if (alreadyRunning) {
        await alreadyRunning;
        return;
    }

    const run = (async () => {
        const company = await prisma.company.findUnique({
            where: { id: companyId },
            select: { enrichmentData: true, lastEnrichedAt: true },
        });

        const existingCompanyData = readEnrichmentData(company?.enrichmentData);
        const isFresh =
            !forceRefresh &&
            !!company?.lastEnrichedAt &&
            Date.now() - company.lastEnrichedAt.getTime() < COMPANY_CONTEXT_FRESHNESS_MS &&
            Array.isArray(existingCompanyData.scrapedPages);

        if (!isFresh) {
            const { scrapeSubpages } = await import("../../lib/scrape");
            const pages = await scrapeSubpages(website);

            if (pages.length > 0) {
                await prisma.company.update({
                    where: { id: companyId },
                    data: {
                        enrichmentData: {
                            ...existingCompanyData,
                            scrapedPages: pages as unknown as Prisma.InputJsonValue,
                            scrapedAt: new Date().toISOString(),
                        },
                        lastEnrichedAt: new Date(),
                    },
                });
            }
        }

        const existingLeadData = readEnrichmentData(current.enrichmentData);
        const domain = extractDomain(existingLeadData, website);
        if (domain) {
            await populateTechSignals([{ companyId, domain }]).catch(() => null);
        }
    })();

    inFlightCompanyScrapes.set(companyId, run);
    try {
        await run;
    } finally {
        inFlightCompanyScrapes.delete(companyId);
    }
}

export async function forceReenrichLead(leadId: string): Promise<void> {
    const lead = await prisma.lead.findUnique({
        where: { id: leadId },
        select: { id: true, website: true, companyId: true },
    });

    if (!lead) return;

    await prisma.lead.update({
        where: { id: leadId },
        data: {
            emailStatus: EMAIL_STATUS.NOT_ATTEMPTED,
            lastEnrichedAt: null,
        },
    });

    if (lead.website) {
        await scrapeAndPersistCompanyContext(leadId, lead.website, true).catch(() => { });
    }

    await runEmailEnrichmentAgent(leadId);
}

async function hydrateLeadFromLinkedIn(lead: {
    id: string;
    linkedinUrl: string | null;
    firstName: string | null;
    lastName: string | null;
    campaignId: string;
}): Promise<boolean> {
    if (!lead.linkedinUrl || (lead.firstName && lead.lastName)) return false;

    try {
        const linkedin = await createLinkedInProvider(lead.campaignId);
        if (!linkedin) return false;

        logger.info({ leadId: lead.id, linkedinUrl: lead.linkedinUrl }, "[email-enrichment] Attempting LinkedIn profile hydration");

        const profile = await linkedin.provider.getProfile(linkedin.account, { profileUrl: lead.linkedinUrl });
        if (!profile) return false;

        const updateData: Record<string, string> = {};
        if (!lead.firstName && profile.firstName) {
            updateData.firstName = profile.firstName;
            lead.firstName = profile.firstName;
        }
        if (!lead.lastName && profile.lastName) {
            updateData.lastName = profile.lastName;
            lead.lastName = profile.lastName;
        }
        if (profile.title) {
            updateData.title = profile.title;
        }

        if (Object.keys(updateData).length === 0) return false;

        await prisma.lead.update({ where: { id: lead.id }, data: updateData });
        logger.info({ leadId: lead.id, updateData }, "[email-enrichment] Hydrated lead fields from LinkedIn profile");
        return true;
    } catch (err) {
        logger.warn(
            { leadId: lead.id, err: err instanceof Error ? err.message : String(err) },
            "[email-enrichment] LinkedIn profile hydration failed",
        );
        return false;
    }
}

function isBlockedByMap(
    email: string,
    userId: string,
    suppressionMap: Map<string, { emails: Set<string>; domains: Set<string> }>,
    existingEmailByCampaign: Map<string, Set<string>>,
    campaignId: string,
    ownEmail?: string | null,
    holderCountsByCampaign?: Map<string, Map<string, number>>,
): { blocked: boolean; reason: string } {
    const domain = email.split("@")[1] ?? "";
    const sets = suppressionMap.get(userId);
    if (sets) {
        if (sets.emails.has(email)) return { blocked: true, reason: "suppressed email" };
        if (sets.domains.has(domain)) return { blocked: true, reason: "suppressed domain" };
    }
    const isSoleOwnHolder =
        ownEmail != null &&
        email === ownEmail.toLowerCase() &&
        (holderCountsByCampaign?.get(campaignId)?.get(email) ?? 0) <= 1;
    if (!isSoleOwnHolder && existingEmailByCampaign.get(campaignId)?.has(email)) {
        return { blocked: true, reason: "email already in campaign" };
    }
    return { blocked: false, reason: "" };
}

function registerFoundEmail(
    email: string,
    campaignId: string,
    existingEmailByCampaign: Map<string, Set<string>>,
): void {
    if (!existingEmailByCampaign.has(campaignId)) {
        existingEmailByCampaign.set(campaignId, new Set());
    }
    existingEmailByCampaign.get(campaignId)!.add(email);
}

async function isEmailBlockedForCampaign(
    email: string,
    campaignId: string,
    userId: string,
    excludeLeadId?: string,
): Promise<{ blocked: boolean; reason: string }> {
    const domain = email.split("@")[1];

    const [suppression, existingLead] = await Promise.all([
        prisma.suppression.findFirst({
            where: { userId, OR: [{ email }, { domain }] },
            select: { email: true, domain: true },
        }),
        prisma.lead.findFirst({
            where: {
                campaignId,
                email,
                deletedAt: null,
                ...(excludeLeadId ? { id: { not: excludeLeadId } } : {}),
            },
            select: { id: true },
        }),
    ]);

    if (suppression) {
        return { blocked: true, reason: suppression.email ? "suppressed email" : "suppressed domain" };
    }
    if (existingLead) {
        return { blocked: true, reason: "email already in campaign" };
    }

    return { blocked: false, reason: "" };
}

async function maybeScheduleGenerate(campaignId: string): Promise<void> {
    const campaign = await prisma.campaign.findUnique({
        where: { id: campaignId },
        select: { status: true },
    });

    if (campaign?.status === "GENERATING") {
        await emailGenerationQueue.add(
            "run-generate",
            { campaignId },
            { jobId: `run-generate-${campaignId}-enriched`, delay: 5_000 },
        );
    }
}

async function shouldTriggerGenerateForSavedEmail(params: {
    campaignId: string;
    hasTrustedProof: boolean;
    catchAll: boolean;
    unknownSendable: boolean;
}): Promise<boolean> {
    if (params.hasTrustedProof || params.unknownSendable) return true;
    if (!params.catchAll) return false;

    const campaign = await prisma.campaign.findUnique({
        where: { id: params.campaignId },
        select: { catchAllPolicy: true, linkedInAccountId: true },
    });
    if (!campaign) return false;
    if (campaign.linkedInAccountId) return true;
    return campaign.catchAllPolicy === "SEND";
}

async function saveFoundEmail(params: {
    leadId: string;
    email: string;
    source: EmailSource;
    verified: boolean;
    catchAll: boolean;
    campaignId: string;
    verificationProvider?: EmailVerificationProvider;
    verificationAddress?: string;
    verificationAt?: Date | string;
    validationStatus?: EmailVerificationStatus;
    expectedCurrentStatus?: EmailStatus;
}): Promise<void> {
    const {
        leadId,
        email,
        source,
        verified,
        catchAll,
        campaignId,
        verificationProvider,
        verificationAddress,
        verificationAt,
        validationStatus,
        expectedCurrentStatus = EMAIL_STATUS.PENDING,
    } = params;

    const normalizedEmail = normalizeEmailCandidate(email);

    if (!normalizedEmail) {
        logger.warn(
            { leadId, source },
            "[email-enrichment] Refusing to save malformed or masked email candidate",
        );
        await markEmailNotFound(leadId, expectedCurrentStatus, "INVALID");
        return;
    }

    const parsedVerifiedAt =
        verificationAt instanceof Date
            ? verificationAt
            : typeof verificationAt === "string"
                ? new Date(verificationAt)
                : null;

    const effectiveValidationStatus =
        validationStatus ?? (catchAll ? "CATCH_ALL" : "UNKNOWN");

    // Require explicit VALID status, address, provider, and original timestamp.
    // Never turn a legacy Boolean into proof.
    const hasTrustedProof =
        verified &&
        !catchAll &&
        hasFreshEmailVerificationProof({
            email: normalizedEmail,
            emailVerified: true,
            emailVerifiedAddress: verificationAddress ?? null,
            emailVerifiedAt: parsedVerifiedAt,
            emailVerificationProvider: verificationProvider ?? null,
            emailValidationStatus: effectiveValidationStatus,
        });

    const persistedValidationStatus: EmailVerificationStatus = hasTrustedProof
        ? "VALID"
        : catchAll
            ? "CATCH_ALL"
            : effectiveValidationStatus === "VALID"
                ? "UNKNOWN"
                : effectiveValidationStatus;

    const persistedVerificationProvider: EmailVerificationProvider | null = hasTrustedProof
        ? verificationProvider!
        : effectiveValidationStatus !== "VALID" &&
              isKnownEmailVerificationProvider(verificationProvider)
            ? verificationProvider
            : null;

    const hasReusableAttempt =
        (persistedValidationStatus === "UNKNOWN" ||
            persistedValidationStatus === "RISKY") &&
        isKnownEmailVerificationProvider(persistedVerificationProvider);
    const verificationAttemptedAt = hasReusableAttempt ? new Date() : null;

    let updated: { count: number };
    try {
        updated = await prisma.lead.updateMany({
            where: { id: leadId, emailStatus: expectedCurrentStatus },
            data: {
                email: normalizedEmail,
                emailStatus: EMAIL_STATUS.FOUND,
                emailSource: source,
                emailVerified: hasTrustedProof,
                emailValidationStatus: persistedValidationStatus,
                emailVerifiedAddress: hasTrustedProof ? normalizedEmail : null,
                emailVerifiedAt: hasTrustedProof ? parsedVerifiedAt : null,
                emailVerificationProvider: persistedVerificationProvider,
                emailVerificationAttemptedAddress: hasReusableAttempt ? normalizedEmail : null,
                emailVerificationAttemptedAt: verificationAttemptedAt,
                emailCatchAll: catchAll,
                lastEnrichedAt: new Date(),
            },
        });
    } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
            logger.warn(
                { leadId, campaignId, source },
                "[email-enrichment] saveFoundEmail: email already held by another lead in campaign — marking NOT_FOUND",
            );
            await markEmailNotFound(leadId, expectedCurrentStatus);
            return;
        }
        throw err;
    }

    if (updated.count === 0) {
        logger.warn(
            { leadId, expectedCurrentStatus },
            "[email-enrichment] saveFoundEmail: lead no longer in expected status — skipping write (race condition guard)",
        );
        return;
    }

    emitCampaignEvent({
        campaignId,
        type: "progress",
        jobName: "emailEnrichment",
        label: "Email Enrichment",
        detail: hasTrustedProof
            ? "Mailbox verified by provider"
            : catchAll
                ? "Domain identified as catch-all by provider"
                : "Email address discovered; mailbox not verified",
    });

    const unknownSendable =
        !hasTrustedProof &&
        !catchAll &&
        isUnknownSendAllowed({
            email: normalizedEmail,
            emailValidationStatus: persistedValidationStatus,
            emailVerificationProvider: persistedVerificationProvider,
        });

    if (
        await shouldTriggerGenerateForSavedEmail({
            campaignId,
            hasTrustedProof,
            catchAll,
            unknownSendable,
        })
    ) {
        await maybeScheduleGenerate(campaignId);
    }
}

async function markEmailNotFound(
    leadId: string,
    expectedCurrentStatus: EmailStatus,
    validationStatus: EmailVerificationStatus = "UNKNOWN",
): Promise<void> {
    const updated = await prisma.lead.updateMany({
        where: { id: leadId, emailStatus: expectedCurrentStatus },
        data: {
            emailStatus: EMAIL_STATUS.NOT_FOUND,
            emailVerified: false,
            emailValidationStatus: validationStatus,
            emailVerifiedAddress: null,
            emailVerifiedAt: null,
            emailVerificationProvider: null,
            emailVerificationAttemptedAddress: null,
            emailVerificationAttemptedAt: null,
            emailCatchAll: false,
            lastEnrichedAt: new Date(),
        },
    });

    if (updated.count === 0) {
        logger.warn(
            { leadId, expectedCurrentStatus },
            "[email-enrichment] markEmailNotFound: lead status changed concurrently — skipping write",
        );
    }
}

async function scheduleVerificationRetry(leadId: string, retryCount: number): Promise<void> {
    const delay = Math.min(
        VERIFICATION_RETRY_BASE_DELAY_MS * 2 ** (retryCount - 1),
        VERIFICATION_RETRY_MAX_DELAY_MS,
    );

    await emailEnrichmentQueue.add(
        "verify-retry",
        { type: "single", leadId },
        {
            jobId: `verify-retry-${leadId}-attempt-${retryCount}`,
            delay,
            attempts: 1,
        },
    );

    logger.info({ leadId, retryCount, delayMs: delay }, "[email-enrichment] Scheduled Zerobounce verification retry");
}

async function markPendingVerification(params: {
    leadId: string;
    email: string;
    source: EmailSource;
    campaignId: string;
    reason: string;
    expectedCurrentStatus?: EmailStatus;
}): Promise<void> {
    const {
        leadId,
        email,
        source,
        campaignId,
        reason,
        expectedCurrentStatus = EMAIL_STATUS.PENDING,
    } = params;

    const current = await prisma.lead.findUnique({ where: { id: leadId }, select: { enrichmentData: true } });
    const existing = readEnrichmentData(current?.enrichmentData);
    const retryState = nextRetryState(existing, reason);

    let updated: { count: number };
    try {
        updated = await prisma.lead.updateMany({
            where: { id: leadId, emailStatus: expectedCurrentStatus },
            data: {
                email,
                emailStatus: EMAIL_STATUS.PENDING_VERIFICATION,
                emailSource: source,
                emailVerified: false,
                emailValidationStatus: "UNKNOWN",
                emailVerifiedAddress: null,
                emailVerifiedAt: null,
                emailVerificationProvider: null,
                emailCatchAll: false,
                lastEnrichedAt: new Date(),
                enrichmentData: { ...existing, emailVerification: retryState } as Prisma.InputJsonValue,
            },
        });
    } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
            logger.warn(
                { leadId, campaignId, source },
                "[email-enrichment] markPendingVerification: email already held by another lead in campaign — marking NOT_FOUND",
            );
            await markEmailNotFound(leadId, expectedCurrentStatus);
            return;
        }
        throw err;
    }

    if (updated.count === 0) {
        logger.warn({ leadId }, "[email-enrichment] markPendingVerification: lead no longer in expected status — skipping write");
        return;
    }

    if (retryState.exhausted) {
        logger.error(
            { leadId, email, campaignId, retryCount: retryState.retryCount },
            "[email-enrichment] Zerobounce verification retries exhausted — left in PENDING_VERIFICATION for manual review",
        );
        return;
    }

    logger.warn(
        { leadId, email, reason, campaignId },
        "[email-enrichment] Zerobounce unavailable — candidate email saved as PENDING_VERIFICATION, retry scheduled",
    );
    await scheduleVerificationRetry(leadId, retryState.retryCount);
}

async function hasValidMxRecord(email: string): Promise<"VALID" | "INVALID" | "TRANSIENT_ERROR"> {
    const domain = email.split("@")[1];
    if (!domain) return "INVALID";
    try {
        const records = await dns.promises.resolveMx(domain);
        return records && records.length > 0 ? "VALID" : "INVALID";
    } catch (err: unknown) {
        const errorCode = err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
            ? (err as { code: string }).code
            : undefined;
        if (errorCode === "ENOTFOUND" || errorCode === "ENODATA") {
            return "INVALID";
        }
        return "TRANSIENT_ERROR";
    }
}

export function shouldAttemptPaidVerification(params: {
    qualificationScore?: number | null;
    recommendedAction?: string | null;
    qualificationThreshold?: number | null;
    requireVerifiedEmail?: boolean;
    minScore?: number;
    minHighPriorityScore?: number;
}): boolean {
    const action = params.recommendedAction ?? "";
    if (action === "DISQUALIFY") {
        return false;
    }

    const score = normalizeQualificationScoreTo100(params.qualificationScore);
    if (score === null) {
        // When an email campaign requires verified email and a lead was manually
        // imported without a numeric score yet, allow mailbox verification so
        // legitimate un-scored leads are not stranded on MX-only.
        return Boolean(params.requireVerifiedEmail);
    }

    if (params.requireVerifiedEmail) {
        const campaignThreshold100 = normalizeQualificationThresholdTo100(
            params.qualificationThreshold,
            50,
        );
        return score >= campaignThreshold100;
    }

    const minScore100 =
        params.minScore !== undefined
            ? normalizeQualificationThresholdTo100(
                  params.minScore,
                  PAID_VERIFICATION_MIN_SCORE,
              )
            : PAID_VERIFICATION_MIN_SCORE;
    const minActionScore100 =
        params.minHighPriorityScore !== undefined
            ? normalizeQualificationThresholdTo100(
                  params.minHighPriorityScore,
                  PAID_VERIFICATION_MIN_ACTION_SCORE,
              )
            : PAID_VERIFICATION_MIN_ACTION_SCORE;

    if (score >= minScore100) return true;
    if (action === "HIGH_PRIORITY" && score >= minActionScore100) return true;
    return false;
}

async function resolveAndSaveEmail(params: {
    leadId: string;
    email: string;
    source: EmailSource;
    campaignId: string;
    expectedCurrentStatus?: EmailStatus;
    qualificationScore?: number | null;
    recommendedAction?: string | null;
    qualificationThreshold?: number | null;
    requireVerifiedEmail?: boolean;
    budgetTracker?: CampaignBudgetTracker;
}): Promise<{ verified: boolean; catchAll: boolean }> {
    const {
        leadId,
        email,
        source,
        campaignId,
        expectedCurrentStatus = EMAIL_STATUS.PENDING,
        requireVerifiedEmail = true,
    } = params;

    const mailboxCheckWanted = requireVerifiedEmail && hasMailboxVerifier();
    const mailboxCheckAllowed =
        mailboxCheckWanted &&
        shouldAttemptPaidVerification({
            qualificationScore: params.qualificationScore,
            recommendedAction: params.recommendedAction,
            qualificationThreshold: params.qualificationThreshold,
            requireVerifiedEmail,
        });

    // Mailbox verification runs the self-hosted SMTP probe with Mails.so fallback.
    if (mailboxCheckAllowed) {
        const outcome = await verifyEmailWithMailboxProvider(email, { leadId, campaignId });

        if (outcome.kind === "verified") {
            await saveFoundEmail({
                leadId,
                email,
                source,
                verified: outcome.verified,
                catchAll: outcome.catchAll,
                campaignId,
                verificationProvider: outcome.provider,
                verificationAddress: outcome.verified ? email : undefined,
                verificationAt: outcome.verified ? new Date() : undefined,
                validationStatus: outcome.verified ? "VALID" : outcome.catchAll ? "CATCH_ALL" : undefined,
                expectedCurrentStatus,
            });
            return { verified: outcome.verified, catchAll: outcome.catchAll };
        }

        if (outcome.kind === "unverified") {
            await saveFoundEmail({
                leadId,
                email,
                source,
                verified: false,
                catchAll: false,
                campaignId,
                verificationProvider: outcome.provider,
                validationStatus: outcome.status,
                expectedCurrentStatus,
            });
            return { verified: false, catchAll: false };
        }

        if (outcome.kind === "blocked") {
            await markEmailNotFound(leadId, expectedCurrentStatus, "INVALID");
            return { verified: false, catchAll: false };
        }

        if (outcome.kind === "transient_failure") {
            await markPendingVerification({
                leadId,
                email,
                source,
                campaignId,
                reason: outcome.reason,
                expectedCurrentStatus,
            });
            return { verified: false, catchAll: false };
        }
    }

    // Domain MX lookup can reject non-receiving domains (`INVALID`), but a
    // valid MX record NEVER establishes that an individual mailbox exists or
    // that the domain is non-catch-all. Save strictly with `verified: false`
    // and `validationStatus: "UNKNOWN"`.
    const mxStatus = await hasValidMxRecord(email);
    if (mxStatus === "INVALID") {
        await markEmailNotFound(leadId, expectedCurrentStatus, "INVALID");
        return { verified: false, catchAll: false };
    }
    if (mxStatus === "TRANSIENT_ERROR" && (!mailboxCheckWanted || mailboxCheckAllowed)) {
        await markPendingVerification({
            leadId,
            email,
            source,
            campaignId,
            reason: "transient_dns_failure",
            expectedCurrentStatus,
        });
        return { verified: false, catchAll: false };
    }
    await saveFoundEmail({
        leadId,
        email,
        source,
        verified: false,
        catchAll: false,
        validationStatus: "UNKNOWN",
        campaignId,
        expectedCurrentStatus,
    });
    return { verified: false, catchAll: false };
}

export async function retryEmailVerification(leadId: string): Promise<void> {
    try {
        await retryEmailVerificationInner(leadId);
    } catch (err) {
        await prisma.lead
            .updateMany({
                where: { id: leadId, emailStatus: EMAIL_STATUS.PENDING },
                data: { emailStatus: EMAIL_STATUS.PENDING_VERIFICATION },
            })
            .catch((resetErr) =>
                logger.warn({ resetErr, leadId }, "[email-enrichment] retryEmailVerification: failed to restore PENDING_VERIFICATION after error"),
            );
        throw err;
    }
}

async function retryEmailVerificationInner(leadId: string): Promise<void> {
    const lead = await prisma.lead.findUnique({
        where: { id: leadId },
        select: {
            email: true,
            emailStatus: true,
            emailSource: true,
            campaignId: true,
            enrichmentData: true,
            emailVerificationAttemptedAddress: true,
            emailVerificationAttemptedAt: true,
            emailVerificationProvider: true,
            emailValidationStatus: true,
        },
    });

    if (!lead) {
        logger.warn({ leadId }, "[email-enrichment] retryEmailVerification: lead not found — skipping");
        return;
    }

    if (lead.emailStatus !== EMAIL_STATUS.PENDING_VERIFICATION || !lead.email) {
        logger.info(
            { leadId, emailStatus: lead.emailStatus },
            "[email-enrichment] retryEmailVerification: no longer PENDING_VERIFICATION — skipping (resolved elsewhere or duplicate retry job)",
        );
        return;
    }

    if (
        hasRecentEmailVerificationAttempt({
            email: lead.email,
            emailVerificationAttemptedAddress: lead.emailVerificationAttemptedAddress,
            emailVerificationAttemptedAt: lead.emailVerificationAttemptedAt,
            emailVerificationProvider: lead.emailVerificationProvider,
            emailValidationStatus: lead.emailValidationStatus,
        })
    ) {
        const reused = await prisma.lead.updateMany({
            where: {
                id: leadId,
                email: lead.email,
                emailStatus: EMAIL_STATUS.PENDING_VERIFICATION,
            },
            data: {
                emailStatus: EMAIL_STATUS.FOUND,
                emailVerified: false,
                emailValidationStatus: lead.emailValidationStatus,
                emailVerifiedAddress: null,
                emailVerifiedAt: null,
                emailVerificationProvider: lead.emailVerificationProvider,
                emailCatchAll: false,
            },
        });

        if (reused.count === 1) {
            logger.info(
                { leadId, validationStatus: lead.emailValidationStatus },
                "[email-enrichment] Reused recent address-bound verification attempt; provider chain skipped",
            );

            // saveFoundEmail would have scheduled generation here; keep that behaviour.
            if (
                await shouldTriggerGenerateForSavedEmail({
                    campaignId: lead.campaignId,
                    hasTrustedProof: false,
                    catchAll: false,
                    unknownSendable: isUnknownSendAllowed({
                        email: lead.email,
                        emailValidationStatus: lead.emailValidationStatus,
                        emailVerificationProvider: lead.emailVerificationProvider,
                    }),
                })
            ) {
                await maybeScheduleGenerate(lead.campaignId);
            }
        }

        return;
    }

    const claimed = await prisma.lead.updateMany({
        where: {
            id: leadId,
            emailStatus: EMAIL_STATUS.PENDING_VERIFICATION,
        },
        data: { emailStatus: EMAIL_STATUS.PENDING },
    });

    if (claimed.count === 0) {
        logger.info({ leadId }, "[email-enrichment] retryEmailVerification: lost verification claim race — skipping");
        return;
    }

    const outcome = await verifyEmailWithMailboxProvider(lead.email, {
        leadId,
        campaignId: lead.campaignId,
    });

    switch (outcome.kind) {
        case "blocked":
            await markEmailNotFound(leadId, EMAIL_STATUS.PENDING, "INVALID");
            logger.info({ leadId }, "[email-enrichment] retryEmailVerification: blocked on retry — marked NOT_FOUND");
            return;

        case "transient_failure": {
            const existing = readEnrichmentData(lead.enrichmentData);
            const retryState = nextRetryState(existing, outcome.reason);

            await prisma.lead.updateMany({
                where: { id: leadId, emailStatus: EMAIL_STATUS.PENDING },
                data: {
                    emailStatus: EMAIL_STATUS.PENDING_VERIFICATION,
                    lastEnrichedAt: new Date(),
                    enrichmentData: { ...existing, emailVerification: retryState } as Prisma.InputJsonValue,
                },
            });

            if (retryState.exhausted) {
                logger.error(
                    { leadId, retryCount: retryState.retryCount },
                    "[email-enrichment] retryEmailVerification: retries exhausted — left in PENDING_VERIFICATION for manual review",
                );
                return;
            }

            await scheduleVerificationRetry(leadId, retryState.retryCount);
            return;
        }

        case "not_configured": {
            const mxStatus = await hasValidMxRecord(lead.email);
            if (mxStatus === "INVALID") {
                await markEmailNotFound(leadId, EMAIL_STATUS.PENDING, "INVALID");
                return;
            }
            if (mxStatus === "TRANSIENT_ERROR") {
                await markPendingVerification({
                    leadId,
                    email: lead.email,
                    source: (lead.emailSource as EmailSource) ?? EMAIL_SOURCE.APOLLO_SEARCH,
                    campaignId: lead.campaignId,
                    reason: "transient_dns_failure",
                    expectedCurrentStatus: EMAIL_STATUS.PENDING,
                });
                return;
            }
            await saveFoundEmail({
                leadId,
                email: lead.email,
                source: (lead.emailSource as EmailSource) ?? EMAIL_SOURCE.APOLLO_SEARCH,
                verified: false,
                catchAll: false,
                validationStatus: "UNKNOWN",
                campaignId: lead.campaignId,
                expectedCurrentStatus: EMAIL_STATUS.PENDING,
            });
            logger.info({ leadId }, "[email-enrichment] retryEmailVerification: mailbox verifier not configured — saved unverified (UNKNOWN)");
            return;
        }

        case "unverified":
            await saveFoundEmail({
                leadId,
                email: lead.email,
                source: (lead.emailSource as EmailSource) ?? EMAIL_SOURCE.APOLLO_SEARCH,
                verified: false,
                catchAll: false,
                campaignId: lead.campaignId,
                verificationProvider: outcome.provider,
                validationStatus: outcome.status,
                expectedCurrentStatus: EMAIL_STATUS.PENDING,
            });
            logger.info(
                { leadId, validationStatus: outcome.status },
                "[email-enrichment] retryEmailVerification: provider did not confirm a valid mailbox",
            );
            return;

        case "verified":
            await saveFoundEmail({
                leadId,
                email: lead.email,
                source: (lead.emailSource as EmailSource) ?? EMAIL_SOURCE.APOLLO_SEARCH,
                verified: outcome.verified,
                catchAll: outcome.catchAll,
                campaignId: lead.campaignId,
                verificationProvider: outcome.provider,
                verificationAddress: outcome.verified ? lead.email : undefined,
                verificationAt: outcome.verified ? new Date() : undefined,
                validationStatus: outcome.verified ? "VALID" : outcome.catchAll ? "CATCH_ALL" : undefined,
                expectedCurrentStatus: EMAIL_STATUS.PENDING,
            });
            logger.info({ leadId }, "[email-enrichment] retryEmailVerification: verification succeeded on retry — promoted to FOUND");
            await maybeScheduleGenerate(lead.campaignId);
            return;
    }
}

// ─── Shared Email Resolution Core ───────────────────────────────────────────
// Both single-lead and batch paths delegate here.  Strategy differences
// (DB vs map-based suppression, per-lead vs pre-fetched Apollo, etc.)
// are injected via EmailResolutionContext.

export interface EmailResolutionContext {
    lead: {
        id: string;
        email: string | null;
        emailSource?: string | null;
        firstName: string | null;
        lastName: string | null;
        companyName?: string | null;
        website: string | null;
        domain?: string | null;
        linkedinUrl: string | null;
        enrichmentData: unknown;
        externalId: string | null;
        source?: string | null;
        companyId: string | null;
        campaignId: string;
        qualificationScore: number | null;
        recommendedAction: string | null;
    };
    userId: string;
    /** Campaign qualification threshold (0–1) used to gate paid mailbox verification. */
    qualificationThreshold?: number | null;
    /** True when campaign requires verified email (default true for email campaigns). */
    requireVerifiedEmail?: boolean;
    /** Check whether an email is blocked (suppression / already in campaign). */
    checkSuppression: (email: string) => Promise<{ blocked: boolean; reason: string }>;
    /** Pre-resolved Apollo reveal email (if already fetched). */
    apolloRevealEmail?: string | null;
    /** Whether to call Apollo Reveal per-lead when lead has a valid Apollo ID. */
    shouldCallApolloReveal?: boolean;
    /** Callback when an email is found — batch path uses this for in-flight dedup. */
    onEmailFound?: (email: string) => void;
    /** Whether campaign budget for paid providers is exhausted. */
    budgetExhausted?: boolean;
    /** In-flight budget tracker to prevent concurrent batch overshoots. */
    budgetTracker?: CampaignBudgetTracker;
}

export async function resolveEmailForOneLead(ctx: EmailResolutionContext): Promise<void> {
    const {
        lead,
        userId,
        checkSuppression,
        onEmailFound,
        budgetTracker,
        qualificationThreshold,
        requireVerifiedEmail = true,
    } = ctx;
    const isBudgetExhausted = () =>
        budgetTracker ? budgetTracker.isExhausted() : Boolean(ctx.budgetExhausted);

    let leadDomain = extractDomain(lead.enrichmentData, lead.website, lead.domain);

    // ── Step 1 (Tier 0, $0): Existing email on lead (verify & promote to FOUND) ──
    if (lead.email) {
        const normalised = lead.email.toLowerCase();
        const { blocked } = await checkSuppression(normalised);

        if (!blocked) {
            onEmailFound?.(normalised);
            const resolvedSource =
                (lead.emailSource as EmailSource | null | undefined) ??
                (lead.source === "pdl" ? EMAIL_SOURCE.PDL_SEARCH : EMAIL_SOURCE.APOLLO_SEARCH);
            const ver = await resolveAndSaveEmail({
                leadId: lead.id,
                email: normalised,
                source: resolvedSource,
                campaignId: lead.campaignId,
                qualificationScore: lead.qualificationScore,
                recommendedAction: lead.recommendedAction,
                qualificationThreshold,
                requireVerifiedEmail,
                budgetTracker,
            });
            await cacheResolvedEmail({
                userId,
                companyId: lead.companyId,
                firstName: lead.firstName,
                lastName: lead.lastName,
                domain: leadDomain,
                email: normalised,
                resolution: {
                    email: normalised,
                    source: resolvedSource,
                    verified: ver.verified,
                    catchAll: ver.catchAll,
                },
            });
            return;
        }
    }

    // ── Step 2 (Tier 0/1): Resolve missing website/domain via cached SERP ──
    if (!leadDomain && !lead.website && lead.companyName) {
        const discoveredWebsite = await discoverWebsiteViaSerp(lead.companyName);
        if (discoveredWebsite) {
            lead.website = discoveredWebsite;
            leadDomain = extractDomain(lead.enrichmentData, discoveredWebsite);
            lead.domain = leadDomain;
            await prisma.lead.update({
                where: { id: lead.id },
                data: {
                    website: discoveredWebsite,
                    ...(leadDomain ? { domain: leadDomain } : {}),
                },
            }).catch(() => null);
        }
    }

    // ── Step 3 (Tier 0, $0): Tenant sibling-domain pattern ──
    if (leadDomain && lead.firstName && lead.lastName) {
        const siblingEmail = await inferSiblingDomainEmail({
            userId,
            companyId: lead.companyId,
            domain: leadDomain,
            firstName: lead.firstName,
            lastName: lead.lastName,
            currentLeadId: lead.id,
        });

        if (siblingEmail) {
            const normalised = siblingEmail.toLowerCase();
            const { blocked } = await checkSuppression(normalised);
            if (!blocked) {
                onEmailFound?.(normalised);
                logger.info({ leadId: lead.id, domain: leadDomain }, "[email-enrichment] Email inferred from tenant sibling pattern");
                const ver = await resolveAndSaveEmail({
                    leadId: lead.id,
                    email: normalised,
                    source: EMAIL_SOURCE.SIBLING_PATTERN,
                    campaignId: lead.campaignId,
                    qualificationScore: lead.qualificationScore,
                    recommendedAction: lead.recommendedAction,
                    qualificationThreshold,
                    requireVerifiedEmail,
                    budgetTracker,
                });
                await cacheResolvedEmail({
                    userId,
                    companyId: lead.companyId,
                    firstName: lead.firstName,
                    lastName: lead.lastName,
                    domain: leadDomain,
                    email: normalised,
                    resolution: {
                        email: normalised,
                        source: EMAIL_SOURCE.SIBLING_PATTERN,
                        verified: ver.verified,
                        catchAll: ver.catchAll,
                    },
                });
                return;
            }
        }
    }

    // ── Step 4 (Tier 0, $0): Free Website Email Crawler ──
    if (lead.website && lead.firstName && lead.lastName) {
        const discovery = await discoverDomainEmails(lead.website);
        const match = matchLeadToDiscovery(discovery, lead.firstName, lead.lastName);

        if (match) {
            const normalised = match.email.toLowerCase();
            const { blocked } = await checkSuppression(normalised);
            if (!blocked) {
                onEmailFound?.(normalised);
                const source = match.kind === "direct" ? EMAIL_SOURCE.WEBSITE_DIRECT : EMAIL_SOURCE.WEBSITE_PATTERN;
                logger.info({ leadId: lead.id, kind: match.kind }, "[email-enrichment] Email resolved from company website");
                const ver = await resolveAndSaveEmail({
                    leadId: lead.id,
                    email: normalised,
                    source,
                    campaignId: lead.campaignId,
                    qualificationScore: lead.qualificationScore,
                    recommendedAction: lead.recommendedAction,
                    qualificationThreshold,
                    requireVerifiedEmail,
                    budgetTracker,
                });
                await cacheResolvedEmail({
                    userId,
                    companyId: lead.companyId,
                    firstName: lead.firstName,
                    lastName: lead.lastName,
                    domain: leadDomain,
                    email: normalised,
                    resolution: {
                        email: normalised,
                        source,
                        verified: ver.verified,
                        catchAll: ver.catchAll,
                    },
                });
                return;
            }
        }
    }

    // ── Step 5 (Tier 0/Sub): LinkedIn hydration (ensure we have names before SERP/paid lookups) ──
    await hydrateLeadFromLinkedIn(lead);
    const domain = extractDomain(lead.enrichmentData, lead.website, leadDomain);

    // ── Step 6 (Tier 1, ~$0.001): Public SERP explicit email evidence ──
    if (domain && (lead.firstName || lead.companyName)) {
        const serpEmail = await searchSerpEmail(
            domain,
            lead.firstName ?? "",
            lead.lastName ?? "",
            lead.companyName ?? "",
        ).catch(() => null);

        if (serpEmail) {
            const normalised = serpEmail.toLowerCase();
            const { blocked } = await checkSuppression(normalised);
            if (!blocked) {
                onEmailFound?.(normalised);
                logger.info({ leadId: lead.id, domain }, "[email-enrichment] Email resolved from public SERP evidence");
                const ver = await resolveAndSaveEmail({
                    leadId: lead.id,
                    email: normalised,
                    source: EMAIL_SOURCE.SERP_SEARCH,
                    campaignId: lead.campaignId,
                    qualificationScore: lead.qualificationScore,
                    recommendedAction: lead.recommendedAction,
                    qualificationThreshold,
                    requireVerifiedEmail,
                    budgetTracker,
                });
                await cacheResolvedEmail({
                    userId,
                    companyId: lead.companyId,
                    firstName: lead.firstName,
                    lastName: lead.lastName,
                    domain,
                    email: normalised,
                    resolution: {
                        email: normalised,
                        source: EMAIL_SOURCE.SERP_SEARCH,
                        verified: ver.verified,
                        catchAll: ver.catchAll,
                    },
                });
                return;
            }
        }
    }

    // ── Step 7 (Tier 2, 3¢): Hunter Email Finder ──
    if (domain && (lead.firstName || lead.lastName) && !isBudgetExhausted()) {
        const hunterReservation = budgetTracker ? budgetTracker.tryReserve("HUNTER") : null;
        const canRunHunter = hunterReservation ? hunterReservation.allowed : true;

        if (canRunHunter) {
            const hunterResult = await findEmailViaHunter({
                domain,
                firstName: lead.firstName ?? "",
                lastName: lead.lastName ?? "",
            });

            if (hunterResult) {
                if (hunterReservation) {
                    await hunterReservation.commit({ leadId: lead.id, operation: "email_reveal" });
                } else {
                    recordEnrichmentCost({
                        leadId: lead.id,
                        campaignId: lead.campaignId,
                        provider: "HUNTER",
                        operation: "email_reveal",
                    }).catch(() => null);
                }

                const normalised = hunterResult.email.toLowerCase();
                const { blocked } = await checkSuppression(normalised);

                if (!blocked) {
                    onEmailFound?.(normalised);
                    let verified = hunterResult.verificationStatus === "VALID";
                    let catchAll = hunterResult.verificationStatus === "CATCH_ALL";
                    if (hunterResult.verificationStatus === "VALID") {
                        await saveFoundEmail({
                            leadId: lead.id,
                            email: normalised,
                            source: EMAIL_SOURCE.HUNTER,
                            verified: true,
                            catchAll: false,
                            campaignId: lead.campaignId,
                            verificationProvider: "HUNTER",
                            verificationAddress: normalised,
                            verificationAt: new Date(),
                            validationStatus: "VALID",
                        });
                    } else if (hunterResult.verificationStatus === "CATCH_ALL") {
                        await saveFoundEmail({
                            leadId: lead.id,
                            email: normalised,
                            source: EMAIL_SOURCE.HUNTER,
                            verified: false,
                            catchAll: true,
                            campaignId: lead.campaignId,
                            verificationProvider: "HUNTER",
                            validationStatus: "CATCH_ALL",
                        });
                    } else {
                        const ver = await resolveAndSaveEmail({
                            leadId: lead.id,
                            email: normalised,
                            source: EMAIL_SOURCE.HUNTER,
                            campaignId: lead.campaignId,
                            qualificationScore: lead.qualificationScore,
                            recommendedAction: lead.recommendedAction,
                            qualificationThreshold,
                            requireVerifiedEmail,
                            budgetTracker,
                        });
                        verified = ver.verified;
                        catchAll = ver.catchAll;
                    }
                    await cacheResolvedEmail({
                        userId,
                        companyId: lead.companyId,
                        firstName: lead.firstName,
                        lastName: lead.lastName,
                        domain,
                        email: normalised,
                        resolution: {
                            email: normalised,
                            source: EMAIL_SOURCE.HUNTER,
                            verified,
                            catchAll,
                        },
                    });
                    return;
                }
            } else {
                hunterReservation?.release();
            }
        }
    }

    // ── Step 8 (Tier 3a, 5¢): Apollo Reveal — strictly guarded to genuine Apollo person IDs ──
    let revealedEmail: string | undefined;
    const apolloPersonId = extractApolloPersonId(lead);

    if (ctx.apolloRevealEmail) {
        revealedEmail = ctx.apolloRevealEmail;
    } else if (ctx.shouldCallApolloReveal !== false && apolloPersonId && !isBudgetExhausted()) {
        const apolloReservation = budgetTracker ? budgetTracker.tryReserve("APOLLO_REVEAL") : null;
        const canRunApollo = apolloReservation ? apolloReservation.allowed : true;

        if (canRunApollo) {
            const revealMap = await revealEmailsViaApollo([apolloPersonId]);
            revealedEmail = revealMap.get(apolloPersonId);
            if (revealedEmail) {
                if (apolloReservation) {
                    await apolloReservation.commit({ leadId: lead.id, operation: "email_reveal" });
                } else {
                    recordEnrichmentCost({
                        leadId: lead.id,
                        campaignId: lead.campaignId,
                        provider: "APOLLO_REVEAL",
                        operation: "email_reveal",
                    }).catch(() => null);
                }
            } else {
                apolloReservation?.release();
            }
        }
    }

    if (revealedEmail) {
        const normalised = revealedEmail.toLowerCase();
        const { blocked } = await checkSuppression(normalised);

        if (!blocked) {
            onEmailFound?.(normalised);
            const ver = await resolveAndSaveEmail({
                leadId: lead.id,
                email: normalised,
                source: EMAIL_SOURCE.APOLLO_REVEAL,
                campaignId: lead.campaignId,
                qualificationScore: lead.qualificationScore,
                recommendedAction: lead.recommendedAction,
                qualificationThreshold,
                requireVerifiedEmail,
                budgetTracker,
            });
            await cacheResolvedEmail({
                userId,
                companyId: lead.companyId,
                firstName: lead.firstName,
                lastName: lead.lastName,
                domain,
                email: normalised,
                resolution: {
                    email: normalised,
                    source: EMAIL_SOURCE.APOLLO_REVEAL,
                    verified: ver.verified,
                    catchAll: ver.catchAll,
                },
            });
            return;
        }
    }

    if (!domain && !lead.linkedinUrl) {
        logger.warn({ leadId: lead.id }, "[email-enrichment] No domain or LinkedIn URL resolvable — marking NOT_FOUND");
        await markEmailNotFound(lead.id, EMAIL_STATUS.PENDING);
        return;
    }

    // ── Step 9 (Tier 3b, 3–10¢): Person waterfall fallback ──
    const excludeProviders: string[] = ["pattern_fallback", "crunchbase", "proxycurl", "hunter"];
    if (isBudgetExhausted()) {
        excludeProviders.push("apollo", "pdl", "harvestapi");
    } else if (budgetTracker) {
        if (!budgetTracker.canAfford("PDL")) excludeProviders.push("pdl");
        if (!budgetTracker.canAfford("APOLLO")) excludeProviders.push("apollo");
        if (!budgetTracker.canAfford("HARVESTAPI")) excludeProviders.push("harvestapi");
    }

    const waterfallResult = await enrichPersonWaterfall(
        {
            email: lead.email ?? undefined,
            linkedinUrl: lead.linkedinUrl ?? undefined,
            firstName: lead.firstName ?? undefined,
            lastName: lead.lastName ?? undefined,
            domain: domain ?? undefined,
        },
        {
            excludeProviders,
            onProviderSuccess: (providerName) => {
                const reservation = budgetTracker
                    ? budgetTracker.tryReserve(providerName.toUpperCase())
                    : null;
                if (reservation?.allowed) {
                    reservation.commit({ leadId: lead.id, operation: "person_enrichment" }).catch(() => null);
                } else if (!budgetTracker) {
                    recordEnrichmentCost({
                        leadId: lead.id,
                        campaignId: lead.campaignId,
                        provider: providerName.toUpperCase(),
                        operation: "person_enrichment",
                    }).catch(() => null);
                }
            },
        },
    );

    const waterfallEmailSource = waterfallResult?.providerMap?.email?.source;
    if (
        waterfallResult?.email &&
        waterfallEmailSource !== "pattern_fallback" &&
        waterfallEmailSource !== "pattern"
    ) {
        const normalised = waterfallResult.email.toLowerCase();
        const { blocked } = await checkSuppression(normalised);

        if (!blocked) {
            onEmailFound?.(normalised);
            const ver = await resolveAndSaveEmail({
                leadId: lead.id,
                email: normalised,
                source: EMAIL_SOURCE.WATERFALL,
                campaignId: lead.campaignId,
                qualificationScore: lead.qualificationScore,
                recommendedAction: lead.recommendedAction,
                qualificationThreshold,
                requireVerifiedEmail,
                budgetTracker,
            });
            await cacheResolvedEmail({
                userId,
                companyId: lead.companyId,
                firstName: lead.firstName,
                lastName: lead.lastName,
                domain,
                email: normalised,
                resolution: {
                    email: normalised,
                    source: EMAIL_SOURCE.WATERFALL,
                    verified: ver.verified,
                    catchAll: ver.catchAll,
                },
            });
            return;
        }
    }

    // ── Step 10: Exhausted ──
    await markEmailNotFound(lead.id, EMAIL_STATUS.PENDING);
    logger.info({ leadId: lead.id }, "[email-enrichment] Enrichment exhausted — marked NOT_FOUND");
}

export async function runEmailEnrichmentAgent(leadId: string): Promise<void> {
    try {
        await runEmailEnrichmentAgentInner(leadId);
    } catch (err) {
        await prisma.lead
            .updateMany({
                where: { id: leadId, emailStatus: EMAIL_STATUS.PENDING },
                data: { emailStatus: EMAIL_STATUS.NOT_ATTEMPTED },
            })
            .catch((resetErr) =>
                logger.warn({ resetErr, leadId }, "[email-enrichment] Single: failed to release PENDING lead after error"),
            );
        throw err;
    }
}

async function runEmailEnrichmentAgentInner(leadId: string): Promise<void> {
    assertEnv();

    const lead = await prisma.lead.findUnique({
        where: { id: leadId },
        select: {
            id: true,
            campaignId: true,
            email: true,
            emailSource: true,
            emailStatus: true,
            firstName: true,
            lastName: true,
            companyName: true,
            website: true,
            domain: true,
            linkedinUrl: true,
            enrichmentData: true,
            externalId: true,
            source: true,
            companyId: true,
            recommendedAction: true,
            qualificationScore: true,
            emailVerified: true,
            emailValidationStatus: true,
            emailVerificationProvider: true,
            campaign: {
                select: {
                    createdById: true,
                    qualificationThreshold: true,
                    linkedInAccountId: true,
                },
            },
        },
    });

    if (!lead) {
        logger.warn({ leadId }, "[email-enrichment] Lead not found — skipping");
        return;
    }

    if (lead.recommendedAction === "DISQUALIFY") {
        logger.info({ leadId }, "[email-enrichment] Lead is DISQUALIFY — skipping enrichment");
        return;
    }

    const userId = lead.campaign.createdById;
    const hasVerifierKey = hasMailboxVerifier();
    const isUnverifiedFound =
        lead.emailStatus === EMAIL_STATUS.FOUND &&
        !lead.emailVerified &&
        lead.emailValidationStatus === "UNKNOWN" &&
        !lead.emailVerificationProvider;

    if (
        (lead.emailStatus === EMAIL_STATUS.FOUND && !(isUnverifiedFound && hasVerifierKey)) ||
        lead.emailStatus === EMAIL_STATUS.NOT_FOUND
    ) {
        logger.info({ leadId, emailStatus: lead.emailStatus }, "[email-enrichment] Already resolved — skipping");
        return;
    }

    const shouldProcess = await prisma.$transaction(async (tx) => {
        try {
            const locked = await acquireLeadLock(tx, leadId);
            const lockedUnverifiedFound =
                locked.emailStatus === EMAIL_STATUS.FOUND &&
                isUnverifiedFound &&
                hasVerifierKey;
            if (
                locked.emailStatus !== EMAIL_STATUS.NOT_ATTEMPTED &&
                locked.emailStatus !== EMAIL_STATUS.PENDING &&
                locked.emailStatus !== EMAIL_STATUS.NOT_FOUND &&
                !lockedUnverifiedFound
            ) {
                return false;
            }
            await tx.lead.update({
                where: { id: leadId },
                data: { emailStatus: EMAIL_STATUS.PENDING },
            });
            return true;
        } catch {
            return false;
        }
    });

    if (!shouldProcess) {
        logger.info({ leadId }, "[email-enrichment] Lost claim race — another worker is handling this lead");
        return;
    }

    lead.emailStatus = EMAIL_STATUS.PENDING;

    logger.info({ leadId }, "[email-enrichment] Starting email enrichment");

    const leadDomain = extractDomain(lead.enrichmentData, lead.website);
    if (leadDomain) {
        const domainSuppressed = await prisma.suppression.findFirst({
            where: { userId, domain: leadDomain },
            select: { id: true },
        });
        if (domainSuppressed) {
            logger.info({ leadId, leadDomain }, "[email-enrichment] Lead domain is suppressed — skipping enrichment");
            await prisma.lead.update({
                where: { id: leadId },
                data: { emailStatus: EMAIL_STATUS.NOT_FOUND, lastEnrichedAt: new Date() },
            });
            return;
        }
    }

    if (!lead.website && lead.companyName) {
        const discovered = await discoverWebsiteViaSerp(lead.companyName);
        if (discovered) {
            lead.website = discovered;
            await prisma.lead.update({
                where: { id: leadId },
                data: { website: discovered },
            }).catch(() => null);
            logger.info({ leadId, discovered }, "[email-enrichment] Website discovered via SERP");
        }
    }

    if (lead.website && lead.companyId) {
        await enqueueCompanyScrape({ leadId, companyId: lead.companyId, website: lead.website });
    }

    const cachedResult = await crossCampaignEmailCache({
        companyId: lead.companyId,
        firstName: lead.firstName,
        lastName: lead.lastName,
        campaignId: lead.campaignId,
        currentLeadId: leadId,
        userId,
    });

    if (cachedResult) {
        logger.info({ leadId }, "[email-enrichment] Email resolved from cross-campaign cache");
        await saveFoundEmail({
            leadId,
            email: cachedResult.email,
            source: EMAIL_SOURCE.CAMPAIGN_CACHE,
            verified: cachedResult.verified,
            catchAll: cachedResult.catchAll,
            campaignId: lead.campaignId,
            verificationProvider: cachedResult.verificationProvider as EmailVerificationProvider | undefined,
            verificationAddress: cachedResult.verificationAddress,
            verificationAt: cachedResult.verificationAt,
            validationStatus: cachedResult.validationStatus,
        });
        await cacheResolvedEmail({
            userId,
            companyId: lead.companyId,
            firstName: lead.firstName,
            lastName: lead.lastName,
            domain: leadDomain,
            email: cachedResult.email,
            resolution: {
                email: cachedResult.email,
                source: EMAIL_SOURCE.CAMPAIGN_CACHE,
                verified: cachedResult.verified,
                catchAll: cachedResult.catchAll,
                verificationAddress: cachedResult.verificationAddress,
                verificationAt: cachedResult.verificationAt,
                verificationProvider: cachedResult.verificationProvider,
                validationStatus: cachedResult.validationStatus,
            },
        });
        return;
    }

    const cachedResolution = await maybeResolveFromEnrichmentCache({
        userId,
        companyId: lead.companyId,
        firstName: lead.firstName,
        lastName: lead.lastName,
        domain: leadDomain,
        email: lead.email,
    });

    if (cachedResolution) {
        logger.info({ leadId, email: cachedResolution.email }, "[email-enrichment] Resolved from cache");
        await saveFoundEmail({
            leadId,
            email: cachedResolution.email,
            source: cachedResolution.source as EmailSource,
            verified: cachedResolution.verified,
            catchAll: cachedResolution.catchAll,
            campaignId: lead.campaignId,
            verificationProvider: cachedResolution.verificationProvider as EmailVerificationProvider | undefined,
            verificationAddress: cachedResolution.verificationAddress,
            verificationAt: cachedResolution.verificationAt,
            validationStatus: cachedResolution.validationStatus as EmailVerificationStatus | undefined,
        });
        return;
    }

    // ── Delegate to shared email resolution core ──
    const budgetTracker = await CampaignBudgetTracker.forCampaign(lead.campaignId);

    await resolveEmailForOneLead({
        lead,
        userId,
        qualificationThreshold: lead.campaign.qualificationThreshold,
        requireVerifiedEmail: !lead.campaign.linkedInAccountId,
        checkSuppression: (email) => isEmailBlockedForCampaign(email, lead.campaignId, userId, lead.id),
        shouldCallApolloReveal: true,
        budgetExhausted: budgetTracker.isExhausted(),
        budgetTracker,
    });
}

export async function runBatchEmailEnrichmentAgent(leadIds: string[]): Promise<void> {
    try {
        await runBatchEmailEnrichmentAgentInner(leadIds);
    } catch (err) {
        await prisma.lead
            .updateMany({
                where: { id: { in: leadIds }, emailStatus: EMAIL_STATUS.PENDING },
                data: { emailStatus: EMAIL_STATUS.NOT_ATTEMPTED },
            })
            .catch((resetErr) =>
                logger.warn({ resetErr, leadIds }, "[email-enrichment] Batch: failed to release PENDING leads after error"),
            );
        throw err;
    }
}

async function runBatchEmailEnrichmentAgentInner(leadIds: string[]): Promise<void> {
    assertEnv();

    const hasVerifierKey = hasMailboxVerifier();

    const leads = await prisma.lead.findMany({
        where: {
            id: { in: leadIds },
            recommendedAction: { not: "DISQUALIFY" },
            OR: [
                { emailStatus: EMAIL_STATUS.NOT_ATTEMPTED },
                ...(hasVerifierKey
                    ? [
                          {
                              emailStatus: EMAIL_STATUS.FOUND,
                              emailVerified: false,
                              emailValidationStatus: "UNKNOWN" as const,
                              emailVerificationProvider: null,
                          },
                      ]
                    : []),
            ],
        },
        select: {
            id: true,
            campaignId: true,
            email: true,
            emailSource: true,
            emailStatus: true,
            firstName: true,
            lastName: true,
            companyName: true,
            website: true,
            domain: true,
            linkedinUrl: true,
            enrichmentData: true,
            externalId: true,
            source: true,
            companyId: true,
            recommendedAction: true,
            qualificationScore: true,
            campaign: {
                select: {
                    createdById: true,
                    qualificationThreshold: true,
                    linkedInAccountId: true,
                },
            },
        },
    });

    if (leads.length === 0) return;

    const campaignId = leads[0]?.campaignId;
    if (campaignId) {
        emitCampaignEvent({
            campaignId,
            type: "active",
            jobName: "emailEnrichment",
            label: "Email Enrichment",
            detail: `Enriching ${leads.length} leads`,
        });
    }

    const candidateIds = leads.map(l => l.id);

    const claimedRows = hasVerifierKey
        ? await prisma.$queryRaw<{ id: string }[]>`
            UPDATE "Lead"
            SET    "emailStatus" = 'PENDING'::"EmailStatus"
            WHERE  id = ANY(${candidateIds}::text[])
              AND  (
                     "emailStatus" = 'NOT_ATTEMPTED'::"EmailStatus"
                     OR (
                       "emailStatus" = 'FOUND'::"EmailStatus"
                       AND "emailVerified" = false
                       AND "emailValidationStatus" = 'UNKNOWN'::"EmailValidationStatus"
                       AND "emailVerificationProvider" IS NULL
                     )
                   )
              AND  "recommendedAction" != 'DISQUALIFY'
            RETURNING id
          `
        : await prisma.$queryRaw<{ id: string }[]>`
            UPDATE "Lead"
            SET    "emailStatus" = 'PENDING'::"EmailStatus"
            WHERE  id = ANY(${candidateIds}::text[])
              AND  "emailStatus" = 'NOT_ATTEMPTED'::"EmailStatus"
              AND  "recommendedAction" != 'DISQUALIFY'
            RETURNING id
          `;

    const claimedIds = new Set(claimedRows.map(r => r.id));
    const claimedLeads = leads.filter(l => claimedIds.has(l.id));

    if (claimedLeads.length === 0) return;

    for (const lead of claimedLeads) {
        lead.emailStatus = EMAIL_STATUS.PENDING;
    }

    // Resolve missing websites/domains via cached SERP lookup (deduplicated per company name)
    const websiteLookupByCompany = new Map<string, Promise<string | null>>();
    const websiteResolveLimit = pLimit(4);

    await Promise.all(
        claimedLeads.map(lead =>
            websiteResolveLimit(async () => {
                const existingDomain = extractDomain(lead.enrichmentData, lead.website, lead.domain);
                if (existingDomain || lead.website || !lead.companyName?.trim()) return;

                const companyKey = lead.companyName.trim().toLowerCase();
                let lookupPromise = websiteLookupByCompany.get(companyKey);
                if (!lookupPromise) {
                    lookupPromise = discoverWebsiteViaSerp(lead.companyName.trim());
                    websiteLookupByCompany.set(companyKey, lookupPromise);
                }

                const discoveredWebsite = await lookupPromise;
                if (discoveredWebsite) {
                    lead.website = discoveredWebsite;
                    const resolvedDomain = extractDomain(lead.enrichmentData, discoveredWebsite);
                    lead.domain = resolvedDomain;
                    await prisma.lead.update({
                        where: { id: lead.id },
                        data: {
                            website: discoveredWebsite,
                            ...(resolvedDomain ? { domain: resolvedDomain } : {}),
                        },
                    }).catch(() => null);
                }
            }),
        ),
    );

    const userIds = [...new Set(claimedLeads.map(l => l.campaign.createdById))];
    const suppressions = await prisma.suppression.findMany({
        where: { userId: { in: userIds } },
        select: { userId: true, email: true, domain: true },
    });

    const suppressionMap = new Map<string, { emails: Set<string>; domains: Set<string> }>();
    for (const sup of suppressions) {
        if (!sup.userId) continue;
        if (!suppressionMap.has(sup.userId)) {
            suppressionMap.set(sup.userId, { emails: new Set(), domains: new Set() });
        }
        const sets = suppressionMap.get(sup.userId)!;
        if (sup.email) sets.emails.add(sup.email.toLowerCase());
        if (sup.domain) sets.domains.add(sup.domain.toLowerCase());
    }

    const activeLeads: typeof claimedLeads = [];
    const suppressedLeadIds: string[] = [];

    for (const lead of claimedLeads) {
        const leadDomain = extractDomain(lead.enrichmentData, lead.website, lead.domain);
        const userId = lead.campaign.createdById;
        const sets = suppressionMap.get(userId);

        if (leadDomain && sets && sets.domains.has(leadDomain.toLowerCase())) {
            suppressedLeadIds.push(lead.id);
        } else {
            activeLeads.push(lead);
        }
    }

    if (suppressedLeadIds.length > 0) {
        await prisma.lead.updateMany({
            where: { id: { in: suppressedLeadIds } },
            data: { emailStatus: EMAIL_STATUS.NOT_FOUND, lastEnrichedAt: new Date() },
        });
        logger.info({ count: suppressedLeadIds.length }, "[email-enrichment] Batch: marked suppressed domains as NOT_FOUND");
    }

    if (activeLeads.length === 0) return;

    await enqueueCompanyScrapes(
        activeLeads
            .filter(lead => lead.website && lead.companyId)
            .map(lead => ({ leadId: lead.id, companyId: lead.companyId!, website: lead.website! })),
    );

    const cacheLimit = pLimit(5);
    const cacheResolved = new Set<string>();

    await Promise.all(
        activeLeads.map(lead =>
            cacheLimit(async () => {
                // If lead already has an unverified discovery email, let resolveEmailForOneLead Step 1 verify it
                if (lead.email) return;

                const userId = lead.campaign.createdById;
                const cachedResult = await crossCampaignEmailCache({
                    companyId: lead.companyId,
                    firstName: lead.firstName,
                    lastName: lead.lastName,
                    campaignId: lead.campaignId,
                    currentLeadId: lead.id,
                    userId,
                });
                if (cachedResult) {
                    logger.info({ leadId: lead.id }, "[email-enrichment] Batch: email resolved from cross-campaign cache");
                    await saveFoundEmail({
                        leadId: lead.id,
                        email: cachedResult.email,
                        source: EMAIL_SOURCE.CAMPAIGN_CACHE,
                        verified: cachedResult.verified,
                        catchAll: cachedResult.catchAll,
                        campaignId: lead.campaignId,
                        verificationProvider: cachedResult.verificationProvider as EmailVerificationProvider | undefined,
                        verificationAddress: cachedResult.verificationAddress,
                        verificationAt: cachedResult.verificationAt,
                        validationStatus: cachedResult.validationStatus,
                    });
                    cacheResolved.add(lead.id);
                    return;
                }

                const leadDomain = extractDomain(lead.enrichmentData, lead.website, lead.domain);
                const cachedResolution = await maybeResolveFromEnrichmentCache({
                    userId,
                    companyId: lead.companyId,
                    firstName: lead.firstName,
                    lastName: lead.lastName,
                    domain: leadDomain,
                    email: lead.email,
                });

                if (cachedResolution) {
                    logger.info({ leadId: lead.id, email: cachedResolution.email }, "[email-enrichment] Batch: email resolved from generic cache");
                    await saveFoundEmail({
                        leadId: lead.id,
                        email: cachedResolution.email,
                        source: cachedResolution.source as EmailSource,
                        verified: cachedResolution.verified,
                        catchAll: cachedResolution.catchAll,
                        campaignId: lead.campaignId,
                        verificationProvider: cachedResolution.verificationProvider as EmailVerificationProvider | undefined,
                        verificationAddress: cachedResolution.verificationAddress,
                        verificationAt: cachedResolution.verificationAt,
                        validationStatus: cachedResolution.validationStatus as EmailVerificationStatus | undefined,
                    });
                    cacheResolved.add(lead.id);
                    return;
                }
            }),
        ),
    );

    const remainingLeads = activeLeads.filter(l => !cacheResolved.has(l.id));

    if (remainingLeads.length === 0) return;

    const campaignIds = [...new Set(remainingLeads.map(l => l.campaignId))];
    const existingEmailRows = await prisma.lead.findMany({
        where: {
            campaignId: { in: campaignIds },
            email: { not: null },
            deletedAt: null,
        },
        select: { campaignId: true, email: true },
    });
    const existingEmailByCampaign = new Map<string, Set<string>>();
    const emailHolderCounts = new Map<string, Map<string, number>>();
    for (const row of existingEmailRows) {
        if (!row.email) continue;
        const key = row.email.toLowerCase();
        if (!existingEmailByCampaign.has(row.campaignId)) {
            existingEmailByCampaign.set(row.campaignId, new Set());
        }
        existingEmailByCampaign.get(row.campaignId)!.add(key);
        const counts = emailHolderCounts.get(row.campaignId) ?? new Map<string, number>();
        counts.set(key, (counts.get(key) ?? 0) + 1);
        emailHolderCounts.set(row.campaignId, counts);
    }

    // Build one synchronous in-flight budget tracker per campaign in the batch
    const budgetTrackers = new Map<string, CampaignBudgetTracker>();
    await Promise.all(
        campaignIds.map(async (cId) => {
            const tracker = await CampaignBudgetTracker.forCampaign(cId);
            budgetTrackers.set(cId, tracker);
        }),
    );

    async function processOneLead(lead: (typeof remainingLeads)[0]): Promise<void> {
        const leadUserId = lead.campaign.createdById;
        const budgetTracker = budgetTrackers.get(lead.campaignId);
        try {
            await resolveEmailForOneLead({
                lead,
                userId: leadUserId,
                qualificationThreshold: lead.campaign.qualificationThreshold,
                requireVerifiedEmail: !lead.campaign.linkedInAccountId,
                checkSuppression: (email) =>
                    Promise.resolve(isBlockedByMap(email, leadUserId, suppressionMap, existingEmailByCampaign, lead.campaignId, lead.email, emailHolderCounts)),
                shouldCallApolloReveal: true,
                onEmailFound: (email) => registerFoundEmail(email, lead.campaignId, existingEmailByCampaign),
                budgetExhausted: budgetTracker ? budgetTracker.isExhausted() : false,
                budgetTracker,
            });
        } catch (err) {
            logger.warn({ err, leadId: lead.id }, "[email-enrichment] Batch: lead failed — resetting to NOT_ATTEMPTED");
            await prisma.lead.updateMany({
                where: { id: lead.id, emailStatus: EMAIL_STATUS.PENDING },
                data: { emailStatus: EMAIL_STATUS.NOT_ATTEMPTED },
            }).catch((resetErr) =>
                logger.warn({ resetErr, leadId: lead.id }, "[email-enrichment] Batch: failed to reset lead status after error"),
            );
        }
    }

    const emailLimit = pLimit(5);
    await Promise.all(remainingLeads.map(lead => emailLimit(() => processOneLead(lead))));

    if (campaignId) {
        emitCampaignEvent({
            campaignId,
            type: "completed",
            jobName: "emailEnrichment",
            label: "Email Enrichment",
            detail: `Completed email enrichment pass`,
        });
    }
}

export async function requeueStaleVerifications(): Promise<number> {
    const staleCutoff = new Date(Date.now() - 60 * 60 * 1000);

    const candidates = await prisma.lead.findMany({
        where: {
            deletedAt: null,
            emailStatus: EMAIL_STATUS.PENDING_VERIFICATION,
            email: { not: null },
            updatedAt: { lt: staleCutoff },
        },
        select: { id: true, enrichmentData: true },
        take: 500,
    });

    const bucket = Math.floor(Date.now() / (60 * 60 * 1000));
    let queued = 0;

    for (const lead of candidates) {
        const state = readEnrichmentData(lead.enrichmentData).emailVerification as
            | Partial<VerificationRetryState>
            | undefined;
        if (state?.exhausted) continue;

        await emailEnrichmentQueue.add(
            "verify-retry",
            { type: "single", leadId: lead.id },
            { jobId: `verify-reap-${lead.id}-${bucket}`, attempts: 1 },
        );
        queued += 1;
    }

    return queued;
}