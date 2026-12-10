import pLimit from "p-limit";
import { z } from "zod";
import { logger } from "../../../lib/logger";
import { callGateway } from "../../../lib/llm-gateway/llm-gateway";
import { MODELS } from "../gemini.client";
import { serperSearch } from "../../../lib/serper";
import type { SerperResult } from "../../../lib/serper";
import { circuitBreakerAllow } from "./circuit.breaker";
import { retryWithBackoff } from "./retry";
import { cacheGet, cacheSet } from "./cache";
import { redisKeys } from "./redis.keys";
import {
    FALLBACK_CONCURRENCY,
    GEMINI_FALLBACK_COMPANY_COUNT,
    MIN_DISCOVERY_CONFIDENCE,
    CACHE_TTL_TITLE_INFERENCE_S,
    CACHE_TTL_ATS_INGREDIENTS_S,
    ATS_SITE_CLAUSE,
    ATS_QUERIES_PER_RUN,
    ATS_NON_CONFIRMED_CONFIDENCE_CAP,
} from "./discovery.constants";
import {
    buildTitleInferencePrompt,
    buildAtsIngredientsPrompt,
    buildGeminiFallbackPrompt,
    buildLeadExtractorPrompt,
} from "./prompt";
import { isAtsUrl, computeWeightedScore, sourceWeight, icpHash } from "./discovery";
import type { DiscoveredLead, AtsQueryIngredients, DiscoverySignalType } from "./discovery.types";

const CB = "gemini";
const geminiLimit = pLimit(Number(process.env.GEMINI_CONCURRENCY ?? 2));

const StringArraySchema = z.array(z.string());

const AtsIngredientsSchema = z.object({
    roleTitles: z.array(z.string()),
    techTerms: z.array(z.string()).optional().default([]),
    departmentTerms: z.array(z.string()).optional().default([]),
});

const RawLeadItemSchema = z.object({
    sourceIndex: z.number().optional().default(0),
    companyName: z.string(),
    website: z.string().nullable().optional(),
    linkedinUrl: z.string().nullable().optional(),
    firstName: z.string().nullable().optional(),
    lastName: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
    email: z.string().nullable().optional(),
    signalValue: z.string().default(""),
    confidence: z.number().default(0),
    explanation: z.string().default(""),
});

const RawLeadArraySchema = z.array(RawLeadItemSchema);

const RawCompanyArraySchema = z.array(
    z.object({
        companyName: z.string(),
        website: z.string().nullable().optional().default(null),
        decisionMakerTitle: z.string().default(""),
    }),
);

function callGatewayGated<T>(options: Parameters<typeof callGateway<T>>[0]) {
    return geminiLimit(() => retryWithBackoff(() => callGateway<T>(options), CB));
}

export async function inferDecisionMakerTitles(icpDescription: string): Promise<string[]> {
    const cacheKey = redisKeys.titleInference(icpHash(icpDescription));
    const cached = await cacheGet<string[]>(cacheKey);
    if (cached) {
        logger.debug({ cacheKey }, "[discovery/gemini] Title inference cache hit");
        return cached;
    }

    const proposal = await callGatewayGated({
        agentName: "multi-source-discovery.title-inference",
        model: MODELS.RESEARCH,
        ...buildTitleInferencePrompt(icpDescription),
        responseMode: "text",
        outputSchema: StringArraySchema,
        temperature: 0.1,
    });

    const result = proposal.payload.filter((t) => typeof t === "string" && t.trim().length > 0);
    if (result.length > 0) await cacheSet(cacheKey, result, CACHE_TTL_TITLE_INFERENCE_S);
    return result;
}

export async function expandAtsQueryIngredients(params: {
    icpDescription: string;
    targetIndustry: string;
}): Promise<AtsQueryIngredients> {
    const { icpDescription, targetIndustry } = params;
    const cacheKey = redisKeys.atsIngredients(icpHash(icpDescription + targetIndustry));

    const cached = await cacheGet<AtsQueryIngredients>(cacheKey);
    if (cached) {
        logger.debug({ cacheKey }, "[discovery/gemini] ATS ingredients cache hit");
        return cached;
    }

    try {
        const proposal = await callGatewayGated({
            agentName: "multi-source-discovery.ats-query-expansion",
            model: MODELS.RESEARCH,
            ...buildAtsIngredientsPrompt(icpDescription, targetIndustry),
            responseMode: "text",
            outputSchema: AtsIngredientsSchema,
            temperature: 0.15,
        });

        if (proposal.payload.roleTitles.length > 0) {
            const result: AtsQueryIngredients = {
                roleTitles: proposal.payload.roleTitles,
                techTerms: proposal.payload.techTerms,
                departmentTerms: proposal.payload.departmentTerms,
            };
            await cacheSet(cacheKey, result, CACHE_TTL_ATS_INGREDIENTS_S);
            return result;
        }
    } catch (err) {
        logger.warn({ err }, "[discovery/gemini] ATS query expansion failed — falling back to empty ingredients");
    }

    return { roleTitles: [], techTerms: [], departmentTerms: [] };
}

export function buildAtsSerperQueries(params: {
    ingredients: AtsQueryIngredients;
    region: string;
}): string[] {
    const { ingredients, region } = params;
    if (ingredients.roleTitles.length === 0) return [];

    const regionClause = region ? `"${region}"` : "";

    return ingredients.roleTitles
        .slice(0, ATS_QUERIES_PER_RUN)
        .map((role, i) => {
            const techClause = ingredients.techTerms[i] ? `"${ingredients.techTerms[i]}"` : "";
            return [ATS_SITE_CLAUSE, `"${role}"`, techClause, regionClause].filter(Boolean).join(" ");
        });
}

export function buildGenericHiringQuery(params: {
    icpDescription: string;
    region: string;
    currentYear: number;
}): string {
    const { icpDescription, region, currentYear } = params;
    const phrase = icpDescription.split(/\s+/).slice(0, 6).join(" ");
    const regionClause = region ? `"${region}"` : "";
    return [`"${phrase}"`, `("we're hiring" OR "now hiring" OR "join our team")`, regionClause, String(currentYear)]
        .filter(Boolean)
        .join(" ");
}

export async function extractLeadsFromSerperResults(params: {
    results: SerperResult[];
    icpDescription: string;
    signalType: Exclude<DiscoverySignalType, "TECH_SIGNAL">;
    source: string;
    enforceAtsSignal: boolean;
}): Promise<DiscoveredLead[]> {
    const { results, icpDescription, signalType, source, enforceAtsSignal } = params;

    if (results.length === 0) return [];

    if (!(await circuitBreakerAllow(CB))) {
        logger.warn({ source }, "[discovery/gemini] Circuit breaker open — skipping Serper extraction");
        return [];
    }

    const proposal = await callGatewayGated({
        agentName: "multi-source-discovery.extractor",
        model: MODELS.RESEARCH,
        ...buildLeadExtractorPrompt(icpDescription, signalType, results),
        responseMode: "text",
        outputSchema: RawLeadArraySchema,
        temperature: 0.2,
    });

    const sw = sourceWeight(source);

    return proposal.payload
        .filter((e) => e.confidence >= MIN_DISCOVERY_CONFIDENCE && e.companyName?.trim())
        .map((e) => {
            const sourceIdx = typeof e.sourceIndex === "number" ? e.sourceIndex - 1 : -1;
            const sourceUrl = sourceIdx >= 0 && sourceIdx < results.length
                ? (results[sourceIdx]?.link ?? "")
                : "";
            const resolvedSignalType: Exclude<DiscoverySignalType, "TECH_SIGNAL"> =
                enforceAtsSignal && isAtsUrl(sourceUrl) ? "HIRING_SIGNAL" : signalType;
            const rawConfidence = enforceAtsSignal && !isAtsUrl(sourceUrl)
                ? Math.min(e.confidence, ATS_NON_CONFIRMED_CONFIDENCE_CAP)
                : e.confidence;

            return {
                companyName: e.companyName,
                website: e.website ?? undefined,
                linkedinUrl: e.linkedinUrl ?? undefined,
                firstName: e.firstName ?? undefined,
                lastName: e.lastName ?? undefined,
                title: e.title ?? undefined,
                email: e.email ?? undefined,
                signalType: resolvedSignalType,
                signalValue: e.signalValue,
                rawConfidence,
                sourceWeight: sw,
                weightedScore: computeWeightedScore(rawConfidence, source),
                explanation: e.explanation,
                source,
                sourceUrl: sourceUrl || undefined,
                evidenceSnippet:
                    sourceIdx >= 0 && sourceIdx < results.length
                        ? (results[sourceIdx]?.snippet ?? "").slice(0, 300) || undefined
                        : undefined,
            };
        });
}

export async function runGeminiCompanyFallback(params: {
    icpDescription: string;
    industry: string;
    region: string;
}): Promise<DiscoveredLead[]> {
    const { icpDescription, industry, region } = params;

    if (!(await circuitBreakerAllow(CB))) {
        logger.warn({ industry, region }, "[discovery/gemini] Circuit breaker open — skipping fallback");
        return [];
    }

    logger.info({ industry, region }, "[discovery/gemini] Apollo returned 0 results — running Gemini company fallback");

    let companies: z.infer<typeof RawCompanyArraySchema> = [];
    try {
        const proposal = await callGatewayGated({
            agentName: "multi-source-discovery.gemini-fallback",
            model: MODELS.RESEARCH,
            ...buildGeminiFallbackPrompt(icpDescription, industry, region),
            responseMode: "text",
            outputSchema: RawCompanyArraySchema,
            temperature: 0.3,
        });
        companies = proposal.payload.filter((c) => c.companyName?.trim());
    } catch (err) {
        logger.warn({ err }, "[discovery/gemini] Fallback JSON parse failed");
        return [];
    }

    const leads: DiscoveredLead[] = [];
    const fallbackLimit = pLimit(FALLBACK_CONCURRENCY);

    const results = await Promise.allSettled(
        companies.slice(0, GEMINI_FALLBACK_COMPANY_COUNT).map((company) =>
            fallbackLimit(async () => {
                if (!(await circuitBreakerAllow("serper"))) return;

                const serperResults = await retryWithBackoff(() => serperSearch(
                    `"${company.companyName}" ${company.decisionMakerTitle} site:linkedin.com OR "${company.companyName}" contact email`,
                    "search",
                ), "serper");

                const extracted = await extractLeadsFromSerperResults({
                    results: serperResults,
                    icpDescription,
                    signalType: "INTENT_SIGNAL",
                    source: "gemini_fallback",
                    enforceAtsSignal: false,
                });

                if (extracted.length > 0) {
                    leads.push(...extracted);
                } else {
                    logger.info(
                        { companyName: company.companyName },
                        "[discovery/gemini] No contact data found for fallback company — discarding phantom lead",
                    );
                }
            }),
        ),
    );

    const rejected = results.filter((r) => r.status === "rejected").length;
    if (rejected > 0) {
        logger.warn({ rejected, total: companies.length }, "[discovery/gemini] Some fallback Serper searches threw");
    }

    logger.info({ leadsExtracted: leads.length, failedSearches: rejected }, "[discovery/gemini] Fallback complete");
    return leads;
}
