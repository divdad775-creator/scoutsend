import { Prisma } from "@prisma/client";
import pLimit from "p-limit";
import { prisma } from "../../lib/prisma";
import { z } from "zod";
import { callGateway } from "../../lib/llm-gateway";
import {
    callGeminiWithTools,
    MODELS,
    SchemaType,
    ToolDefinition,
} from "./gemini.client";
import { logger } from "../../lib/logger";
import { enqueueEmailRevealForQualifiedLeads } from "./email-enrichment.queue";
import { logLeadJourneyEvent } from "../../lib/leads/lead-journey.service";

export interface BreakdownScores {
    icpMatch: number;
    intentStrength: number;
    fundingSignals: number;
    hiringVelocity: number;
    techFit: number;
    recency: number;
    personEnrichmentHit?: boolean;
    confidenceScore?: number;
}

export interface ScoringResult {
    qualificationScore: number;
    qualificationReason: string;
    breakdownScores: BreakdownScores;
    evidenceTriggers: string[];
    recommendedAction:
    | "HIGH_PRIORITY"
    | "STANDARD"
    | "NURTURE"
    | "DISQUALIFY";
}

export interface ScoringWeights {
    icpMatch: number;
    intentStrength: number;
    fundingSignals: number;
    hiringVelocity: number;
    techFit: number;
    recency: number;
}

/**
 * Must equal the completion sentinel in gemini.client.ts (`returnResult`) so the
 * tool-calling loop invokes our handler, captures its output and terminates.
 */
export const SCORING_COMPLETION_TOOL_NAME = "returnResult";

function buildScoringSystemPrompt(
    weights: ScoringWeights,
    options: { requireToolCall?: boolean } = {},
): string {
    const pct = (v: number) => `${Math.round(v * 100)}%`;
    const responseInstruction = options.requireToolCall === false
        ? "Return ONLY one valid JSON object. Do not call tools, return markdown, or include conversational text."
        : `You must always call the ${SCORING_COMPLETION_TOOL_NAME} tool to return the result. Do not return plain conversational text or explain your thought process in conversational text.`;

    return `You are an expert B2B lead scoring engine. Score a lead across six dimensions by returning breakdownScores (0–100 each), evidenceTriggers, and qualificationReason.
${responseInstruction}

These weights determine how your breakdownScores combine into the lead's overall weighted score. The application computes that weighted score — and the resulting recommended action — from your breakdownScores:
  icpMatch        → ${pct(weights.icpMatch)}
  intentStrength  → ${pct(weights.intentStrength)}
  fundingSignals  → ${pct(weights.fundingSignals)}
  hiringVelocity  → ${pct(weights.hiringVelocity)}
  techFit         → ${pct(weights.techFit)}
  recency         → ${pct(weights.recency)}

Score each dimension independently and honestly on its own 0–100 scale; don't shade individual dimensions to try to steer the overall outcome.`;
}

const DEFAULT_SCORING_WEIGHTS: ScoringWeights = {
    icpMatch: 0.25,
    intentStrength: 0.3,
    fundingSignals: 0.15,
    hiringVelocity: 0.15,
    techFit: 0.1,
    recency: 0.05,
};

export const LEAD_SCORING_SYSTEM_PROMPT = buildScoringSystemPrompt(
    DEFAULT_SCORING_WEIGHTS,
);

export const LEAD_SCORING_JSON_SYSTEM_PROMPT = buildScoringSystemPrompt(
    DEFAULT_SCORING_WEIGHTS,
    { requireToolCall: false },
);

export const QUALIFICATION_THRESHOLD = 0.4;

const WEIGHT_SUM_TOLERANCE = 0.001;

const BREAKDOWN_SCORE_KEYS: (keyof BreakdownScores)[] = [
    "icpMatch",
    "intentStrength",
    "fundingSignals",
    "hiringVelocity",
    "techFit",
    "recency",
];

const MAX_LEAD_SIGNALS = 15;
const MAX_COMPANY_SIGNALS = 10;
const MAX_SIGNAL_VALUE_CHARS = 500;
const MAX_SIGNAL_EXPLANATION_CHARS = 1000;
const MAX_ENRICHMENT_JSON_CHARS = 3000;
const MAX_EVIDENCE_TRIGGERS = 5;
const MAX_REASON_CHARS = 2000;

const GEMINI_BATCH_SIZE = 10;
const BULK_BATCH_SIZE = 50;
const BULK_CONCURRENCY = 1;
const BULK_INTER_CHUNK_DELAY_MS = 1500;

const SCORE_RETRY_ATTEMPTS = 5;
const RETRY_BASE_DELAY_MS = 2000;
const MAX_RETRY_DELAY_MS = 120000;

const SCORE_TIMEOUT_MS = 60000;
const SCORE_TIMEOUT_PER_LEAD_MS = 8000;

const TRANSACTION_RETRY_ATTEMPTS = 3;
const TRANSACTION_RETRY_DELAY_MS = 300;
const UPDATE_FALLBACK_CONCURRENCY = 10;

const CAMPAIGN_THRESHOLD_CACHE_TTL_MS = 60000;
const CAMPAIGN_THRESHOLD_CACHE_MAX_SIZE = 500;

if (BULK_CONCURRENCY !== 1) {
    throw new Error(
        "BULK_CONCURRENCY must stay 1 unless the inter-chunk rate limiter is made concurrency-safe.",
    );
}

interface NormalisedSignal {
    type: string;
    value: string;
    confidence: number;
    explanation: string | null;
}

type LeadScoreMutationFields = Pick<
    Prisma.LeadUpdateManyMutationInput,
    "qualificationScore" | "qualificationReason" | "breakdownScores" | "recommendedAction"
>;

export type LeadScoreUpdateData = LeadScoreMutationFields & {
    qualificationScore: number;
    qualificationReason: string;
    breakdownScores: Prisma.InputJsonValue;
    recommendedAction: ScoringResult["recommendedAction"];
};

export interface PendingLeadUpdate {
    leadId: string;
    qualifies: boolean;
    expectedUpdatedAt: Date;
    data: LeadScoreUpdateData;
}

export interface BatchScoringDiagnostics {
    campaignId?: string;
    requestedCount: number;
    alreadyScoredCount: number;
    evaluatedCount: number;
    thinLeadCount: number;
    thinDisqualifiedCount: number;
    aiScoredInitialCount: number;
    aiScoredRetryCount: number;
    aiScoredMicroBatchCount: number;
    heuristicFallbackCount: number;
    persistedCount: number;
    staleRecoveredCount: number;
    concurrentlyScoredCount: number;
    staleSkippedCount: number;
    dbErrorCount: number;
    journeyEventFailureCount: number;
    unscoredCount: number;
}

function journeyEventErrName(err: unknown): string {
    return err instanceof Error ? err.name : "UnknownError";
}

export interface BatchScoringOutcome {
    results: Record<string, boolean>;
    unscoredLeadIds: string[];
    unscoredCount: number;
    staleLeadIds: string[];
    dbErrorLeadIds: string[];
    diagnostics: BatchScoringDiagnostics;
}

export type BatchLeadScoringMap = Record<string, boolean> & {
    readonly unscoredLeadIds: string[];
    readonly unscoredCount: number;
    readonly staleLeadIds: string[];
    readonly dbErrorLeadIds: string[];
    readonly diagnostics: BatchScoringDiagnostics;
};

export interface LeadScoringDeps {
    fetchScores?: (
        leadsSubset: any[],
        icpDescription: string,
        systemPrompt: string,
        campaignId: string | undefined,
    ) => Promise<any[]>;
    prismaClient?: {
        lead: Pick<typeof prisma.lead, "findMany" | "findUnique" | "updateMany">;
        campaign?: Pick<typeof prisma.campaign, "findUnique">;
        campaignScoringWeights?: Pick<typeof prisma.campaignScoringWeights, "findUnique">;
        $transaction: typeof prisma.$transaction;
    };
    logJourneyEvent?: typeof logLeadJourneyEvent;
}

function attachScoringMetadata(outcome: BatchScoringOutcome): BatchLeadScoringMap {
    const map = { ...outcome.results } as BatchLeadScoringMap;
    Object.defineProperties(map, {
        unscoredLeadIds: { value: outcome.unscoredLeadIds, enumerable: false, writable: false },
        unscoredCount: { value: outcome.unscoredCount, enumerable: false, writable: false },
        staleLeadIds: { value: outcome.staleLeadIds, enumerable: false, writable: false },
        dbErrorLeadIds: { value: outcome.dbErrorLeadIds, enumerable: false, writable: false },
        diagnostics: { value: outcome.diagnostics, enumerable: false, writable: false },
    });
    return map;
}

function clampScore(value: unknown): number {
    const raw = typeof value === "number" ? value : NaN;

    if (Number.isNaN(raw)) {
        return 0;
    }

    return Math.min(100, Math.max(0, Math.round(raw)));
}

function resolveThreshold(raw: unknown): number {
    return typeof raw === "number" &&
        Number.isFinite(raw) &&
        raw >= 0 &&
        raw <= 1
        ? raw
        : QUALIFICATION_THRESHOLD;
}

function validateWeights(weights: ScoringWeights): ScoringWeights {
    const total =
        weights.icpMatch +
        weights.intentStrength +
        weights.fundingSignals +
        weights.hiringVelocity +
        weights.techFit +
        weights.recency;

    if (Math.abs(total - 1) > WEIGHT_SUM_TOLERANCE) {
        throw new Error(`Scoring weights must sum to 1. Got ${total}`);
    }

    return weights;
}

const campaignThresholdCache = new Map<
    string,
    { value: number; expiresAt: number }
>();

function pruneCampaignThresholdCache(now: number): void {
    if (campaignThresholdCache.size < CAMPAIGN_THRESHOLD_CACHE_MAX_SIZE) {
        return;
    }

    for (const [key, entry] of campaignThresholdCache) {
        if (entry.expiresAt <= now) {
            campaignThresholdCache.delete(key);
        }
    }

    while (campaignThresholdCache.size >= CAMPAIGN_THRESHOLD_CACHE_MAX_SIZE) {
        const oldestKey = campaignThresholdCache.keys().next().value;

        if (oldestKey === undefined) {
            break;
        }

        campaignThresholdCache.delete(oldestKey);
    }
}

async function getCampaignQualificationThreshold(
    campaignId: string,
): Promise<number> {
    const now = Date.now();
    const cached = campaignThresholdCache.get(campaignId);

    if (cached && cached.expiresAt > now) {
        return cached.value;
    }

    const campaign = await prisma.campaign.findUnique({
        where: {
            id: campaignId,
        },
        select: {
            qualificationThreshold: true,
        },
    });

    const value = resolveThreshold(campaign?.qualificationThreshold);

    pruneCampaignThresholdCache(now);

    campaignThresholdCache.set(campaignId, {
        value,
        expiresAt: now + CAMPAIGN_THRESHOLD_CACHE_TTL_MS,
    });

    return value;
}

function truncateText(text: string, maxChars: number): string {
    return text.length > maxChars
        ? `${text.slice(0, maxChars)}…`
        : text;
}

function truncateJsonForPrompt(
    value: Record<string, unknown>,
    maxChars: number,
): string {
    const json = JSON.stringify(value, null, 2);

    if (json.length <= maxChars) {
        return json;
    }

    return `${json.slice(0, maxChars)}\n... [truncated ${json.length - maxChars
        } more characters]`;
}

function validateBreakdownScores(raw: unknown): BreakdownScores {
    const fallback: BreakdownScores = {
        icpMatch: 0,
        intentStrength: 0,
        fundingSignals: 0,
        hiringVelocity: 0,
        techFit: 0,
        recency: 0,
    };

    if (!raw || typeof raw !== "object") {
        return fallback;
    }

    const record = raw as Record<string, unknown>;

    const overallScore =
        typeof record["qualificationScore"] === "number" &&
            Number.isFinite(record["qualificationScore"])
            ? Math.min(100, Math.max(0, Math.round(record["qualificationScore"] * 100)))
            : null;

    return BREAKDOWN_SCORE_KEYS.reduce((acc, key) => {
        const raw = record[key];
        const isValid = typeof raw === "number" && Number.isFinite(raw);
        (acc as any)[key] = isValid ? clampScore(raw) : (overallScore ?? 0);
        return acc;
    }, {} as BreakdownScores);
}

function computeQualificationScore(
    breakdownScores: BreakdownScores,
    weights: ScoringWeights,
): number {
    const weighted =
        breakdownScores.icpMatch * weights.icpMatch +
        breakdownScores.intentStrength * weights.intentStrength +
        breakdownScores.fundingSignals * weights.fundingSignals +
        breakdownScores.hiringVelocity * weights.hiringVelocity +
        breakdownScores.techFit * weights.techFit +
        breakdownScores.recency * weights.recency;

    return clampScore(weighted);
}

function computeRecommendedAction(
    score: number,
): ScoringResult["recommendedAction"] {
    if (score >= 70) {
        return "HIGH_PRIORITY";
    }

    if (score >= 45) {
        return "STANDARD";
    }

    if (score >= 25) {
        return "NURTURE";
    }

    return "DISQUALIFY";
}

export interface LeadQualificationDecision {
    qualificationScore: number;
    recommendedAction: ScoringResult["recommendedAction"];
    confidenceScore: number;
    personEnrichmentHit: boolean;
}

/**
 * One authoritative scoring calculation shared by both lead-scoring paths.
 * The score and action are derived from the six validated dimensions.
 */
export function calculateLeadQualification(
    breakdownScores: BreakdownScores,
    hasPersonEnrichment: boolean,
    weights: ScoringWeights = DEFAULT_SCORING_WEIGHTS,
): LeadQualificationDecision {
    const confidenceScore = hasPersonEnrichment ? 0.95 : 0.65;
    const weightedScore = computeQualificationScore(breakdownScores, weights);
    const qualificationScore = Math.round(weightedScore * confidenceScore);

    return {
        qualificationScore,
        recommendedAction: computeRecommendedAction(qualificationScore),
        confidenceScore,
        personEnrichmentHit: hasPersonEnrichment,
    };
}

function validateScoringResult(
    raw: unknown,
    weights: ScoringWeights,
    sourceLead?: any,
): ScoringResult {
    if (!raw || typeof raw !== "object") {
        throw new Error("Scoring result is not an object");
    }

    const record = raw as Record<string, unknown>;

    const breakdownScores = validateBreakdownScores(
        record.breakdownScores,
    );

    const hasPersonEnrichment = Boolean(
        sourceLead &&
        (
            (sourceLead.enrichmentData && (sourceLead.enrichmentData as any).person) ||
            sourceLead.title ||
            sourceLead.seniority ||
            sourceLead.linkedinUrl
        )
    );

    const decision = calculateLeadQualification(
        breakdownScores,
        hasPersonEnrichment,
        weights,
    );
    breakdownScores.personEnrichmentHit = decision.personEnrichmentHit;
    breakdownScores.confidenceScore = decision.confidenceScore;

    const qualificationScore = decision.qualificationScore;
    const recommendedAction = decision.recommendedAction;

    const qualificationReason =
        typeof record.qualificationReason === "string"
            ? record.qualificationReason
            : "No reason provided";

    const evidenceTriggers = Array.isArray(record.evidenceTriggers)
        ? record.evidenceTriggers.filter(
            (trigger): trigger is string =>
                typeof trigger === "string",
        )
        : [];

    return {
        qualificationScore,
        qualificationReason,
        breakdownScores,
        evidenceTriggers,
        recommendedAction,
    };
}

function buildReasonWithTriggers(
    score: number,
    reason: string,
    triggers: string[],
): string {
    const cappedTriggers = triggers
        .slice(0, MAX_EVIDENCE_TRIGGERS)
        .map((trigger) => truncateText(trigger, 500));

    const combined = [
        `Score: ${score}/100.`,
        truncateText(reason, MAX_REASON_CHARS),
        cappedTriggers.length
            ? `Evidence: ${cappedTriggers.join(" | ")}`
            : null,
    ]
        .filter(Boolean)
        .join(" — ");

    return truncateText(combined, MAX_REASON_CHARS);
}

function mergeSignals(
    leadSignals: NormalisedSignal[],
    companySignals: NormalisedSignal[],
): NormalisedSignal[] {
    const seen = new Set<string>();
    const merged: NormalisedSignal[] = [];

    for (const signal of [...leadSignals, ...companySignals]) {
        const key = `${signal.type}:${signal.value
            .toLowerCase()
            .trim()}`;

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        merged.push(signal);
    }

    return merged.sort(
        (a, b) => b.confidence - a.confidence,
    );
}

const RAW_SCRAPE_KEYS = new Set([
    "scrapedText",
    "description",
    "bodyText",
    "pageContent",
    "rawText",
    "homepageText",
    "websiteContent",
    "htmlContent",
]);

const MAX_SUMMARY_PROSE_CHARS = 300;

function condenseEnrichment(raw: Record<string, unknown>): Record<string, unknown> {
    const condensed: Record<string, unknown> = {};
    let proseParts: string[] = [];

    for (const [k, v] of Object.entries(raw)) {
        if (!RAW_SCRAPE_KEYS.has(k)) {
            condensed[k] = v;
            continue;
        }
        if (typeof v === "string" && v.trim().length > 0) {
            proseParts.push(v.trim());
        }
    }

    if (proseParts.length > 0) {
        const joined = proseParts.join(" ").replace(/\s+/g, " ");
        condensed["_pageSummary"] = truncateText(joined, MAX_SUMMARY_PROSE_CHARS);
    }

    return condensed;
}

function buildLeadPromptsText(leads: any[]): string {
    return leads
        .map((lead) => {
            const leadSignals: NormalisedSignal[] = (
                lead.signals ?? []
            ).map((signal: any) => ({
                type: String(signal.signalType ?? "unknown"),
                value: truncateText(
                    String(signal.value ?? ""),
                    MAX_SIGNAL_VALUE_CHARS,
                ),
                confidence:
                    typeof signal.confidence === "number"
                        ? signal.confidence
                        : 0,
                explanation: signal.explanation
                    ? truncateText(
                        String(signal.explanation),
                        MAX_SIGNAL_EXPLANATION_CHARS,
                    )
                    : null,
            }));

            const companySignals: NormalisedSignal[] = (
                lead.company?.signals ?? []
            ).map((signal: any) => ({
                type: String(signal.signalType ?? "unknown"),
                value: truncateText(
                    String(signal.value ?? ""),
                    MAX_SIGNAL_VALUE_CHARS,
                ),
                confidence:
                    typeof signal.confidence === "number"
                        ? signal.confidence
                        : 0,
                explanation: signal.explanation
                    ? truncateText(
                        String(signal.explanation),
                        MAX_SIGNAL_EXPLANATION_CHARS,
                    )
                    : null,
            }));

            const allSignals = mergeSignals(
                leadSignals,
                companySignals,
            );

            const companyEnrichment =
                lead.company?.enrichmentData &&
                    typeof lead.company.enrichmentData === "object"
                    ? (lead.company.enrichmentData as Record<
                        string,
                        unknown
                    >)
                    : {};

            const leadEnrichment =
                lead.enrichmentData &&
                    typeof lead.enrichmentData === "object"
                    ? (lead.enrichmentData as Record<
                        string,
                        unknown
                    >)
                    : {};

            const enrichmentData = condenseEnrichment({
                ...companyEnrichment,
                ...leadEnrichment,
            });

            const competitorTech = Array.isArray(
                lead.competitorTech,
            )
                ? lead.competitorTech
                    .filter(
                        (value: unknown): value is string =>
                            typeof value === "string",
                    )
                    .join(", ")
                : "";

            const competitorLine =
                lead.competitorSignal === true
                    ? `Competitor signal: YES — this prospect uses a competing product: ${competitorTech || "unknown"
                    }.\n`
                    : "";

            const signalSummary =
                allSignals.length > 0
                    ? allSignals
                        .map(
                            (signal) =>
                                `  • [${signal.type}] ${signal.value
                                } (conf: ${signal.confidence.toFixed(
                                    2,
                                )}) — ${signal.explanation ?? ""
                                }`,
                        )
                        .join("\n")
                    : "  None";

            return `---
Lead ID: ${lead.id}
Company: ${lead.companyName ?? "unknown"}
Website: ${lead.website ?? "unknown"}
Contact: ${[
                    lead.firstName,
                    lead.lastName,
                ]
                    .filter(Boolean)
                    .join(" ") || "unknown"} — ${lead.title ?? "unknown role"
                }
Source: ${lead.source ?? "unknown"}
${competitorLine}Signals:
${signalSummary}
Enrichment data:
${truncateJsonForPrompt(
                    enrichmentData,
                    MAX_ENRICHMENT_JSON_CHARS,
                )}`;
        })
        .join("\n\n");
}

function computeHeuristicScoreForLead(lead: any, _icpDescription: string): Record<string, unknown> {
    const title = (lead.title ?? "").toLowerCase();
    const isDecisionMaker = /ceo|founder|owner|president|vp|director|head|chief|partner|exec/i.test(title);
    const hasEmail = Boolean(lead.email && lead.email.includes("@"));
    const hasLinkedin = Boolean(lead.linkedinUrl);

    const icpMatch = isDecisionMaker ? 80 : 50;
    const intentStrength = (lead.signals?.length ?? 0) > 0 ? 70 : 40;
    const techFit = hasEmail ? 75 : 40;
    const hiringVelocity = hasLinkedin ? 70 : 50;
    const fundingSignals = 50;
    const recency = 60;

    const compositeScore = Math.round(
        icpMatch * 0.35 +
        intentStrength * 0.20 +
        techFit * 0.15 +
        hiringVelocity * 0.15 +
        fundingSignals * 0.10 +
        recency * 0.05
    );

    let recommendedAction = "NURTURE";
    if (compositeScore >= 70) recommendedAction = "HIGH_PRIORITY";
    else if (compositeScore >= 50) recommendedAction = "STANDARD";
    else if (!hasEmail && !hasLinkedin) recommendedAction = "DISQUALIFY";

    const evidenceTriggers = [
        isDecisionMaker ? "Decision maker title detected" : "Standard role",
        hasEmail ? "Verified email present" : "No email present",
        hasLinkedin ? "LinkedIn profile linked" : "No LinkedIn profile",
    ];

    return {
        leadId: lead.id,
        qualificationReason: `Local heuristic score: ${compositeScore}% — evaluated based on role (${lead.title ?? "unknown"}), contact availability, and signal density.`,
        breakdownScores: { icpMatch, intentStrength, fundingSignals, hiringVelocity, techFit, recency, evidenceTriggers },
        evidenceTriggers,
        recommendedAction,
    };
}

async function fetchScoresFromGemini(
    leadsSubset: any[],
    icpDescription: string,
    systemPrompt: string,
    campaignId: string | undefined,
): Promise<any[]> {
    const leadPromptsText =
        buildLeadPromptsText(leadsSubset);

    const scope: {
        rawResult: { scores: any[] } | null;
    } = {
        rawResult: null,
    };

    let toolCallCount = 0;

    const batchScoringTool: ToolDefinition = {
        declaration: {
            // Must match the completion sentinel in gemini.client.ts (`returnResult`) so the
            // tool-calling loop captures the handler output and terminates immediately.
            name: SCORING_COMPLETION_TOOL_NAME,
            description:
                "Return the batch of lead scoring results.",
            parameters: {
                type: SchemaType.OBJECT,
                properties: {
                    scores: {
                        type: SchemaType.ARRAY,
                        description:
                            "List of score results for each evaluated lead.",
                        items: {
                            type: SchemaType.OBJECT,
                            properties: {
                                leadId: {
                                    type: SchemaType.STRING,
                                    description:
                                        "The unique Lead ID from the input.",
                                },
                                qualificationReason: {
                                    type: SchemaType.STRING,
                                    description:
                                        "1–2 sentences summarising the most important reason for this score.",
                                },
                                breakdownScores: {
                                    type: SchemaType.OBJECT,
                                    description:
                                        "Per-dimension scores 0–100.",
                                    properties: {
                                        icpMatch: {
                                            type: SchemaType.NUMBER,
                                        },
                                        intentStrength: {
                                            type: SchemaType.NUMBER,
                                        },
                                        fundingSignals: {
                                            type: SchemaType.NUMBER,
                                        },
                                        hiringVelocity: {
                                            type: SchemaType.NUMBER,
                                        },
                                        techFit: {
                                            type: SchemaType.NUMBER,
                                        },
                                        recency: {
                                            type: SchemaType.NUMBER,
                                        },
                                    },
                                    required: [
                                        "icpMatch",
                                        "intentStrength",
                                        "fundingSignals",
                                        "hiringVelocity",
                                        "techFit",
                                        "recency",
                                    ],
                                },
                                evidenceTriggers: {
                                    type: SchemaType.ARRAY,
                                    description:
                                        "2–5 specific facts that drove the score.",
                                    items: {
                                        type: SchemaType.STRING,
                                    },
                                },
                            },
                            required: [
                                "leadId",
                                "qualificationReason",
                                "breakdownScores",
                                "evidenceTriggers",
                            ],
                        },
                    },
                },
                required: ["scores"],
            },
        },
        handler: async (args: any) => {
            toolCallCount++;

            const incomingScores = Array.isArray(args?.scores)
                ? args.scores
                : [];

            if (toolCallCount > 1) {
                logger.warn(
                    {
                        toolCallCount,
                        batchSize: leadsSubset.length,
                    },
                    "[lead-scoring] returnResult tool was called more than once; merging results by leadId",
                );
            }

            const merged = new Map<string, any>();

            for (const score of scope.rawResult?.scores ?? []) {
                if (score?.leadId) {
                    merged.set(score.leadId, score);
                }
            }

            for (const score of incomingScores) {
                if (!score?.leadId) {
                    logger.warn(
                        {
                            batchSize: leadsSubset.length,
                        },
                        "[lead-scoring] Gemini returned a score entry with no leadId, dropping",
                    );
                    continue;
                }

                merged.set(score.leadId, score);
            }

            scope.rawResult = {
                scores: [...merged.values()],
            };

            return args;
        },
    };

    let raw = scope.rawResult;

    try {
        await callGateway<{ scores: unknown[] }>({
            agentName: "lead-scoring.batch",
            model: MODELS.RESEARCH,
            systemPrompt,
            userPrompt: `ICP: ${icpDescription}\n\nLeads to evaluate:\n${leadPromptsText}`,
            responseMode: "tool",
            outputSchema: z.object({ scores: z.array(z.unknown()) }),
            tools: [batchScoringTool],
            temperature: 0.2,
        });
        raw = scope.rawResult;
    } catch (err) {
        logger.warn(
            { err: err instanceof Error ? err.message : String(err), count: leadsSubset.length },
            "[lead-scoring] Gemini API unavailable or throttled — engaging local heuristic scoring fallback"
        );
        raw = {
            scores: leadsSubset.map((lead) => computeHeuristicScoreForLead(lead, icpDescription))
        };
    }

    if (!raw || raw.scores.length === 0) {
        raw = {
            scores: leadsSubset.map((lead) => computeHeuristicScoreForLead(lead, icpDescription))
        };
    }

    if (raw.scores.length > leadsSubset.length) {
        logger.warn(
            {
                returnedCount: raw.scores.length,
                requestedCount: leadsSubset.length,
                campaignId,
            },
            "[lead-scoring] Gemini returned more distinct score entries than leads requested",
        );
    }

    return raw.scores;
}

function processScoreEntries(
    scores: any[],
    leadsToScoreById: Map<string, any>,
    resolvedWeights: ScoringWeights,
    resolvedThreshold: number,
    processedLeadIds: Set<string>,
    updates: PendingLeadUpdate[],
    failedLeadIds: Set<string>,
): void {
    for (const scoreRaw of scores) {
        const leadId = scoreRaw?.leadId as
            | string
            | undefined;

        const sourceLead = leadId
            ? leadsToScoreById.get(leadId)
            : undefined;

        if (!leadId || !sourceLead) {
            logger.warn(
                { leadId },
                "[lead-scoring] Gemini returned an unrecognised leadId, skipping",
            );
            continue;
        }

        if (processedLeadIds.has(leadId)) {
            logger.warn(
                { leadId },
                "[lead-scoring] Gemini returned a duplicate leadId in batch, ignoring extra entry",
            );
            continue;
        }

        try {
            const scoring = validateScoringResult(
                scoreRaw,
                resolvedWeights,
                sourceLead,
            );

            const normalisedScore =
                scoring.qualificationScore / 100;

            const reasonWithTriggers =
                buildReasonWithTriggers(
                    scoring.qualificationScore,
                    scoring.qualificationReason,
                    scoring.evidenceTriggers,
                );

            processedLeadIds.add(leadId);
            failedLeadIds.delete(leadId);

            const breakdownJson: Prisma.InputJsonObject = {
                icpMatch: scoring.breakdownScores.icpMatch,
                intentStrength: scoring.breakdownScores.intentStrength,
                fundingSignals: scoring.breakdownScores.fundingSignals,
                hiringVelocity: scoring.breakdownScores.hiringVelocity,
                techFit: scoring.breakdownScores.techFit,
                recency: scoring.breakdownScores.recency,
                ...(scoring.breakdownScores.personEnrichmentHit !== undefined
                    ? { personEnrichmentHit: scoring.breakdownScores.personEnrichmentHit }
                    : {}),
                ...(scoring.breakdownScores.confidenceScore !== undefined
                    ? { confidenceScore: scoring.breakdownScores.confidenceScore }
                    : {}),
            };

            const leadUpdateData = {
                qualificationScore: normalisedScore,
                qualificationReason: reasonWithTriggers,
                breakdownScores: breakdownJson,
                recommendedAction: scoring.recommendedAction,
            } satisfies LeadScoreUpdateData satisfies Prisma.LeadUpdateManyMutationInput;

            updates.push({
                leadId,
                qualifies:
                    normalisedScore >= resolvedThreshold &&
                    scoring.recommendedAction !==
                    "DISQUALIFY",
                expectedUpdatedAt: sourceLead.updatedAt,
                data: leadUpdateData,
            });
        } catch (err) {
            logger.warn(
                { err, leadId },
                "[lead-scoring] Validation failed for lead, skipping",
            );

            failedLeadIds.add(leadId);
        }
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) =>
        setTimeout(resolve, ms),
    );
}

async function withTimeout<T>(
    promise: Promise<T>,
    ms: number,
    label: string,
): Promise<T> {
    let timeout: ReturnType<typeof setTimeout> | undefined;

    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timeout = setTimeout(() => {
                    reject(
                        new Error(
                            `Timeout after ${ms}ms: ${label}`,
                        ),
                    );
                }, ms);
            }),
        ]);
    } finally {
        if (timeout) {
            clearTimeout(timeout);
        }
    }
}

function resolveBatchTimeoutMs(
    leadCount: number,
): number {
    return Math.max(
        SCORE_TIMEOUT_MS * 2,
        leadCount * SCORE_TIMEOUT_PER_LEAD_MS,
    );
}

async function runWithRetries<T>(
    fn: () => Promise<T>,
    attempts: number,
    delayMs: number,
): Promise<T> {
    let lastError: unknown;

    for (
        let attempt = 1;
        attempt <= attempts;
        attempt++
    ) {
        try {
            return await fn();
        } catch (err) {
            lastError = err;

            if (attempt < attempts) {
                await sleep(delayMs * attempt);
            }
        }
    }

    throw lastError;
}

function parseRetryDelayMs(
    err: unknown,
): number | null {
    if (!err || typeof err !== "object") {
        return null;
    }

    const error = err as Record<
        string,
        unknown
    >;

    if (error.status !== 429) {
        return null;
    }

    const details = error.errorDetails;

    if (!Array.isArray(details)) {
        return null;
    }

    for (const detail of details) {
        if (
            detail &&
            typeof detail === "object" &&
            (detail as Record<string, unknown>)[
            "@type"
            ] ===
            "type.googleapis.com/google.rpc.RetryInfo"
        ) {
            const raw = (
                detail as Record<string, unknown>
            ).retryDelay;

            if (typeof raw === "string") {
                const seconds = parseFloat(
                    raw.replace("s", ""),
                );

                if (
                    Number.isFinite(seconds) &&
                    seconds > 0
                ) {
                    return (
                        Math.ceil(seconds) * 1000 +
                        2000
                    );
                }
            }
        }
    }

    return null;
}

async function batchScoreWithRetry(
    leadIds: string[],
    icpDescription: string,
    force: boolean,
    qualificationThreshold?: number,
    prefetchedLeads?: any[],
    prefetchedWeights?: ScoringWeights,
    prefetchedSystemPrompt?: string,
): Promise<BatchScoringOutcome> {
    for (
        let attempt = 1;
        attempt <= SCORE_RETRY_ATTEMPTS;
        attempt++
    ) {
        try {
            return await withTimeout(
                scoreLeadsBatch(
                    leadIds,
                    icpDescription,
                    force,
                    qualificationThreshold,
                    prefetchedLeads,
                    prefetchedWeights,
                    prefetchedSystemPrompt,
                ),
                resolveBatchTimeoutMs(
                    leadIds.length,
                ),
                `batchSize=${leadIds.length}`,
            );
        } catch (err) {
            if (
                attempt ===
                SCORE_RETRY_ATTEMPTS
            ) {
                throw err;
            }

            const serverDelayMs =
                parseRetryDelayMs(err);

            const exponentialDelay = Math.min(
                RETRY_BASE_DELAY_MS *
                2 ** (attempt - 1),
                MAX_RETRY_DELAY_MS,
            );

            const delay =
                serverDelayMs ??
                exponentialDelay;

            logger.warn(
                {
                    err,
                    leadIdsCount:
                        leadIds.length,
                    attempt,
                    nextRetryMs: delay,
                    serverAdvised:
                        serverDelayMs !== null,
                },
                "[lead-scoring] Retrying failed batch score",
            );

            await sleep(delay);
        }
    }

    throw new Error(
        `batchScoreWithRetry exhausted for batch of ${leadIds.length}`,
    );
}

function chunkArray<T>(
    arr: T[],
    size: number,
): T[][] {
    const chunks: T[][] = [];

    for (
        let i = 0;
        i < arr.length;
        i += size
    ) {
        chunks.push(
            arr.slice(i, i + size),
        );
    }

    return chunks;
}

export function applyHeuristicFallbackForLead(params: {
    lead: any;
    icpDescription: string;
    resolvedThreshold: number;
    processedLeadIds: Set<string>;
    updates: PendingLeadUpdate[];
    failedLeadIds: Set<string>;
}): boolean {
    const {
        lead,
        icpDescription,
        resolvedThreshold,
        processedLeadIds,
        updates,
        failedLeadIds,
    } = params;

    if (!lead?.id || processedLeadIds.has(lead.id)) {
        return false;
    }

    const heuristicRaw = computeHeuristicScoreForLead(lead, icpDescription);
    const breakdown = (heuristicRaw.breakdownScores ?? {}) as Record<string, number>;
    const heuristicScore =
        Math.round(
            (breakdown.icpMatch ?? 50) * 0.35 +
                (breakdown.intentStrength ?? 40) * 0.2 +
                (breakdown.techFit ?? 40) * 0.15 +
                (breakdown.hiringVelocity ?? 50) * 0.15 +
                (breakdown.fundingSignals ?? 50) * 0.1 +
                (breakdown.recency ?? 60) * 0.05,
        ) / 100;

    const qualifies = heuristicScore >= resolvedThreshold;
    const rawAction = heuristicRaw.recommendedAction as
        | ScoringResult["recommendedAction"]
        | undefined;
    const recommendedAction: ScoringResult["recommendedAction"] = qualifies
        ? rawAction && rawAction !== "DISQUALIFY"
            ? rawAction
            : "STANDARD"
        : "DISQUALIFY";

    processedLeadIds.add(lead.id);
    failedLeadIds.delete(lead.id);

    const heuristicTriggers = Array.isArray(heuristicRaw.evidenceTriggers)
        ? heuristicRaw.evidenceTriggers.filter((t): t is string => typeof t === "string")
        : [];
    const heuristicBreakdownJson: Prisma.InputJsonObject = {
        icpMatch: breakdown.icpMatch ?? 50,
        intentStrength: breakdown.intentStrength ?? 40,
        fundingSignals: breakdown.fundingSignals ?? 50,
        hiringVelocity: breakdown.hiringVelocity ?? 50,
        techFit: breakdown.techFit ?? 40,
        recency: breakdown.recency ?? 60,
        evidenceTriggers: heuristicTriggers,
    };

    const heuristicUpdateData = {
        qualificationScore: heuristicScore,
        qualificationReason: `[HEURISTIC] ${String(
            heuristicRaw.qualificationReason ?? "Local heuristic fallback",
        )}`,
        breakdownScores: heuristicBreakdownJson,
        recommendedAction,
    } satisfies LeadScoreUpdateData satisfies Prisma.LeadUpdateManyMutationInput;

    updates.push({
        leadId: lead.id,
        qualifies,
        expectedUpdatedAt: lead.updatedAt,
        data: heuristicUpdateData,
    });

    return true;
}

export async function runLeadScoringAgent(
    leadId: string,
    icpDescription: string,
    force = false,
    qualificationThreshold?: number,
): Promise<boolean> {
    const result =
        await runBatchLeadScoringAgent(
            [leadId],
            icpDescription,
            force,
            qualificationThreshold,
        );

    return result[leadId] ?? false;
}

export async function runBatchLeadScoringAgentWithDiagnostics(
    leadIds: string[],
    icpDescription: string,
    force = false,
    qualificationThreshold?: number,
    deps?: LeadScoringDeps,
): Promise<BatchScoringOutcome> {
    return scoreLeadsBatch(
        leadIds,
        icpDescription,
        force,
        qualificationThreshold,
        undefined,
        undefined,
        undefined,
        deps,
    );
}

export async function runBatchLeadScoringAgent(
    leadIds: string[],
    icpDescription: string,
    force = false,
    qualificationThreshold?: number,
    deps?: LeadScoringDeps,
): Promise<BatchLeadScoringMap> {
    const outcome =
        await scoreLeadsBatch(
            leadIds,
            icpDescription,
            force,
            qualificationThreshold,
            undefined,
            undefined,
            undefined,
            deps,
        );

    return attachScoringMetadata(outcome);
}

export async function scoreLeadsBatch(
    leadIds: string[],
    icpDescription: string,
    force = false,
    qualificationThreshold?: number,
    prefetchedLeads?: any[],
    prefetchedWeights?: ScoringWeights,
    prefetchedSystemPrompt?: string,
    deps?: LeadScoringDeps,
): Promise<BatchScoringOutcome> {
    const db = deps?.prismaClient ?? prisma;
    const fetchScoresFn = deps?.fetchScores ?? fetchScoresFromGemini;
    const logJourneyFn = deps?.logJourneyEvent ?? logLeadJourneyEvent;

    const uniqueLeadIds = [
        ...new Set(
            leadIds.filter(
                (id): id is string =>
                    typeof id === "string" &&
                    id.trim().length > 0,
            ),
        ),
    ];

    const emptyDiagnostics: BatchScoringDiagnostics = {
        requestedCount: uniqueLeadIds.length,
        alreadyScoredCount: 0,
        evaluatedCount: 0,
        thinLeadCount: 0,
        thinDisqualifiedCount: 0,
        aiScoredInitialCount: 0,
        aiScoredRetryCount: 0,
        aiScoredMicroBatchCount: 0,
        heuristicFallbackCount: 0,
        persistedCount: 0,
        staleRecoveredCount: 0,
        concurrentlyScoredCount: 0,
        staleSkippedCount: 0,
        dbErrorCount: 0,
        journeyEventFailureCount: 0,
        unscoredCount: 0,
    };

    if (uniqueLeadIds.length === 0) {
        return {
            results: {},
            unscoredLeadIds: [],
            unscoredCount: 0,
            staleLeadIds: [],
            dbErrorLeadIds: [],
            diagnostics: emptyDiagnostics,
        };
    }

    const prefetchedById = prefetchedLeads
        ? new Map(prefetchedLeads.map((lead) => [lead.id, lead]))
        : null;

    const leads = prefetchedById
        ? uniqueLeadIds
            .map((id) => prefetchedById.get(id))
            .filter(
                (lead): lead is NonNullable<typeof lead> =>
                    lead !== undefined &&
                    lead.deletedAt === null,
            )
        : await db.lead.findMany({
            where: {
                id: {
                    in: uniqueLeadIds,
                },
                deletedAt: null,
            },
            include: {
                signals: {
                    orderBy: {
                        confidence: "desc",
                    },
                    take: MAX_LEAD_SIGNALS,
                },
                company: {
                    include: {
                        signals: {
                            orderBy: {
                                confidence: "desc",
                            },
                            take: MAX_COMPANY_SIGNALS,
                        },
                    },
                },
            },
        });

    const uniqueCampaignIds = new Set(
        leads.map((lead) => lead.campaignId),
    );

    if (uniqueCampaignIds.size > 1) {
        throw new Error(
            `runBatchLeadScoringAgent called with leads from ${uniqueCampaignIds.size} campaigns. All leads in a batch must belong to the same campaign.`,
        );
    }

    const campaignId = leads[0]?.campaignId;

    const leadsToScore = force
        ? leads
        : leads.filter(
            (lead) =>
                lead.qualificationScore === null ||
                lead.recommendedAction === null,
        );

    const resolvedThreshold =
        qualificationThreshold !== undefined
            ? resolveThreshold(qualificationThreshold)
            : campaignId
                ? await getCampaignQualificationThreshold(campaignId)
                : QUALIFICATION_THRESHOLD;

    const results: Record<string, boolean> = {};

    for (const lead of leads) {
        results[lead.id] =
            typeof lead.qualificationScore === "number" &&
            lead.qualificationScore >= resolvedThreshold &&
            lead.recommendedAction !== "DISQUALIFY";
    }

    const diagnostics: BatchScoringDiagnostics = {
        ...emptyDiagnostics,
        campaignId,
        alreadyScoredCount: leads.length - leadsToScore.length,
        evaluatedCount: leadsToScore.length,
    };

    if (leadsToScore.length === 0) {
        return {
            results,
            unscoredLeadIds: [],
            unscoredCount: 0,
            staleLeadIds: [],
            dbErrorLeadIds: [],
            diagnostics,
        };
    }

    const MIN_FIRMOGRAPHIC_DATA_POINTS = 2;

    const [leadsWithSignals, thinLeads] = leadsToScore.reduce<[any[], any[]]>(
        ([rich, thin], lead) => {
            const signalCount =
                (lead.signals?.length ?? 0) + (lead.company?.signals?.length ?? 0);
            const leadEnrichmentKeys =
                lead.enrichmentData && typeof lead.enrichmentData === "object"
                    ? Object.keys(lead.enrichmentData as Record<string, unknown>).length
                    : 0;
            const companyEnrichmentKeys =
                lead.company?.enrichmentData && typeof lead.company.enrichmentData === "object"
                    ? Object.keys(lead.company.enrichmentData as Record<string, unknown>).length
                    : 0;
            const hasValidCompany =
                typeof lead.companyName === "string" &&
                lead.companyName.trim().length > 0 &&
                lead.companyName.trim().toLowerCase() !== "unknown";
            const hasRole = Boolean(
                (typeof lead.title === "string" && lead.title.trim().length > 0) ||
                (typeof lead.seniority === "string" && lead.seniority.trim().length > 0),
            );
            const hasDomainOrWebsite = Boolean(
                (typeof lead.website === "string" && lead.website.trim().length > 0) ||
                (typeof lead.domain === "string" && lead.domain.trim().length > 0) ||
                (typeof lead.company?.domain === "string" && lead.company.domain.trim().length > 0),
            );
            const hasContactEndpoint = Boolean(
                (typeof lead.email === "string" && lead.email.includes("@")) ||
                (typeof lead.linkedinUrl === "string" && lead.linkedinUrl.trim().length > 0),
            );

            const firmographicPoints =
                signalCount +
                (leadEnrichmentKeys + companyEnrichmentKeys > 0 ? 1 : 0) +
                (hasValidCompany ? 1 : 0) +
                (hasRole ? 1 : 0) +
                (hasDomainOrWebsite ? 1 : 0) +
                (hasContactEndpoint ? 1 : 0);

            return signalCount > 0 || firmographicPoints >= MIN_FIRMOGRAPHIC_DATA_POINTS
                ? [[...rich, lead], thin]
                : [rich, [...thin, lead]];
        },
        [[], []],
    );

    const failedLeadIds = new Set<string>();
    const staleLeadIds: string[] = [];
    const dbErrorLeadIds: string[] = [];

    const emitScoreJourneyEvent = async (
        update: PendingLeadUpdate,
    ): Promise<void> => {
        try {
            await logJourneyFn({
                leadId: update.leadId,
                eventType: "SCORE_UPDATED",
                metadata: {
                    qualificationScore: update.data.qualificationScore,
                    qualifies: update.qualifies,
                },
            });
        } catch (journeyErr) {
            diagnostics.journeyEventFailureCount++;
            logger.warn(
                {
                    campaignId,
                    leadId: update.leadId,
                    errorName:
                        journeyEventErrName(journeyErr),
                },
                "[lead-scoring] Journey event logging failed after score was persisted (non-fatal)",
            );
        }
    };

    const recoverZeroRowScoreUpdate = async (
        leadId: string,
        qualifies: boolean,
        data: PendingLeadUpdate["data"],
    ): Promise<"recovered" | "concurrently_scored" | "stale" | "db_error"> => {
        try {
            const conditionalWhere: Prisma.LeadWhereInput = {
                id: leadId,
                deletedAt: null,
                ...(force
                    ? {}
                    : {
                          OR: [
                              { qualificationScore: null },
                              { recommendedAction: null },
                          ],
                      }),
            };

            const retryRes = await db.lead.updateMany({
                where: conditionalWhere,
                data,
            });

            if (retryRes.count > 0) {
                results[leadId] = qualifies;
                diagnostics.staleRecoveredCount++;
                diagnostics.persistedCount++;
                return "recovered";
            }

            const current = await db.lead.findUnique({
                where: { id: leadId },
                select: {
                    id: true,
                    deletedAt: true,
                    qualificationScore: true,
                    recommendedAction: true,
                },
            });

            if (
                current &&
                current.deletedAt === null &&
                typeof current.qualificationScore === "number" &&
                current.recommendedAction !== null
            ) {
                results[leadId] =
                    current.qualificationScore >= resolvedThreshold &&
                    current.recommendedAction !== "DISQUALIFY";
                diagnostics.concurrentlyScoredCount++;
                return "concurrently_scored";
            }

            staleLeadIds.push(leadId);
            diagnostics.staleSkippedCount++;
            logger.warn(
                {
                    campaignId,
                    leadId,
                    reason: !current
                        ? "not_found"
                        : current.deletedAt !== null
                          ? "soft_deleted"
                          : "unscored_after_recovery",
                },
                "[lead-scoring] Lead changed concurrently since it was read, skipping update",
            );
            return "stale";
        } catch (err) {
            dbErrorLeadIds.push(leadId);
            failedLeadIds.add(leadId);
            diagnostics.dbErrorCount++;
            logger.warn(
                {
                    campaignId,
                    leadId,
                    errorName: err instanceof Error ? err.name : "UnknownError",
                },
                "[lead-scoring] Zero-row recovery database query failed",
            );
            return "db_error";
        }
    };

    if (thinLeads.length > 0) {
        diagnostics.thinLeadCount = thinLeads.length;
        logger.info(
            { campaignId, thinLeadCount: thinLeads.length },
            "[lead-scoring] Pre-flight: leads below firmographic threshold auto-tagged DISQUALIFY",
        );

        const disqualifyData = {
            qualificationScore: 0,
            qualificationReason: "Insufficient firmographic data — auto-disqualified pre-scoring",
            breakdownScores: {
                icpMatch: 0,
                intentStrength: 0,
                fundingSignals: 0,
                hiringVelocity: 0,
                techFit: 0,
                recency: 0,
            } satisfies Prisma.InputJsonObject,
            recommendedAction: "DISQUALIFY" as const,
        } satisfies LeadScoreUpdateData satisfies Prisma.LeadUpdateManyMutationInput;

        const settledThin = await Promise.allSettled(
            thinLeads.map((lead) =>
                db.lead.updateMany({
                    where: { id: lead.id, updatedAt: lead.updatedAt, deletedAt: null },
                    data: disqualifyData,
                }),
            ),
        );

        for (let idx = 0; idx < thinLeads.length; idx++) {
            const lead = thinLeads[idx];
            const settled = settledThin[idx];

            if (settled.status === "rejected") {
                delete results[lead.id];
                dbErrorLeadIds.push(lead.id);
                failedLeadIds.add(lead.id);
                diagnostics.dbErrorCount++;
                logger.warn(
                    {
                        campaignId,
                        leadId: lead.id,
                        errorName:
                            settled.reason instanceof Error
                                ? settled.reason.name
                                : "UnknownError",
                    },
                    "[lead-scoring] Pre-flight thin-lead DISQUALIFY write failed",
                );
                continue;
            }

            if (settled.value.count > 0) {
                results[lead.id] = false;
                diagnostics.thinDisqualifiedCount++;
                diagnostics.persistedCount++;
            } else {
                delete results[lead.id];
                const outcome = await recoverZeroRowScoreUpdate(
                    lead.id,
                    false,
                    disqualifyData,
                );
                if (outcome === "recovered") {
                    diagnostics.thinDisqualifiedCount++;
                }
            }
        }
    }

    const leadsToScoreById = new Map(
        leadsWithSignals.map((lead) => [lead.id, lead]),
    );

    const allLeadIds = leadsWithSignals.map((lead) => lead.id);

    let resolvedWeights =
        prefetchedWeights ?? DEFAULT_SCORING_WEIGHTS;
    let systemPrompt =
        prefetchedSystemPrompt ??
        LEAD_SCORING_SYSTEM_PROMPT;

    if (!prefetchedWeights && campaignId && db.campaignScoringWeights) {
        const weights =
            await db.campaignScoringWeights.findUnique({
                where: {
                    campaignId,
                },
                select: {
                    icpMatch: true,
                    intentStrength: true,
                    fundingSignals: true,
                    hiringVelocity: true,
                    techFit: true,
                    recency: true,
                },
            });

        resolvedWeights = weights ?? DEFAULT_SCORING_WEIGHTS;

        if (weights) {
            try {
                validateWeights(weights);
            } catch (err) {
                logger.error(
                    {
                        err,
                        campaignId,
                        weights,
                    },
                    "[lead-scoring] Invalid campaign scoring weights, falling back to defaults",
                );
                resolvedWeights = DEFAULT_SCORING_WEIGHTS;
            }
        }

        systemPrompt = buildScoringSystemPrompt(resolvedWeights);
    }

    if (allLeadIds.length === 0) {
        const unscoredLeadIds = [
            ...new Set([...failedLeadIds, ...staleLeadIds, ...dbErrorLeadIds]),
        ];
        diagnostics.unscoredCount = unscoredLeadIds.length;
        return {
            results,
            unscoredLeadIds,
            unscoredCount: unscoredLeadIds.length,
            staleLeadIds,
            dbErrorLeadIds,
            diagnostics,
        };
    }

    const initialScores = await fetchScoresFn(
        leadsWithSignals,
        icpDescription,
        systemPrompt,
        campaignId,
    );

    const processedLeadIds = new Set<string>();
    const updates: PendingLeadUpdate[] = [];

    processScoreEntries(
        initialScores,
        leadsToScoreById,
        resolvedWeights,
        resolvedThreshold,
        processedLeadIds,
        updates,
        failedLeadIds,
    );
    diagnostics.aiScoredInitialCount = processedLeadIds.size;

    let missingLeadIds = allLeadIds.filter(
        (id) => !processedLeadIds.has(id),
    );

    if (missingLeadIds.length > 0) {
        logger.warn(
            {
                campaignId,
                missingLeadIds,
                missingCount: missingLeadIds.length,
                totalCount: leadsToScore.length,
            },
            "[lead-scoring] Some leads weren't successfully scored in the initial response, retrying just those",
        );

        try {
            const missingLeads = missingLeadIds
                .map((id) => leadsToScoreById.get(id))
                .filter(
                    (lead): lead is NonNullable<typeof lead> =>
                        lead !== undefined,
                );

            const beforeRetryCount = processedLeadIds.size;
            const retryScores = await fetchScoresFn(
                missingLeads,
                icpDescription,
                systemPrompt,
                campaignId,
            );

            processScoreEntries(
                retryScores,
                leadsToScoreById,
                resolvedWeights,
                resolvedThreshold,
                processedLeadIds,
                updates,
                failedLeadIds,
            );
            diagnostics.aiScoredRetryCount += processedLeadIds.size - beforeRetryCount;

            missingLeadIds = allLeadIds.filter(
                (id) => !processedLeadIds.has(id),
            );
        } catch (err) {
            logger.warn(
                {
                    err,
                    missingLeadIds,
                },
                "[lead-scoring] Retry for unscored leads also failed",
            );
        }

        if (missingLeadIds.length > 0) {
            logger.warn(
                {
                    campaignId,
                    missingLeadIds,
                    missingCount: missingLeadIds.length,
                },
                "[lead-scoring] Initiating micro-batch sub-batch recovery (batch size 2)",
            );

            for (let i = 0; i < missingLeadIds.length; i += 2) {
                const microBatchIds = missingLeadIds.slice(i, i + 2);
                const microBatchLeads = microBatchIds
                    .map((id) => leadsToScoreById.get(id))
                    .filter((lead): lead is NonNullable<typeof lead> => lead !== undefined);

                if (microBatchLeads.length === 0) continue;

                const beforeMicroCount = processedLeadIds.size;
                try {
                    const microScores = await fetchScoresFn(
                        microBatchLeads,
                        icpDescription,
                        systemPrompt,
                        campaignId,
                    );

                    processScoreEntries(
                        microScores,
                        leadsToScoreById,
                        resolvedWeights,
                        resolvedThreshold,
                        processedLeadIds,
                        updates,
                        failedLeadIds,
                    );
                    diagnostics.aiScoredMicroBatchCount +=
                        processedLeadIds.size - beforeMicroCount;
                } catch (microErr) {
                    logger.warn(
                        {
                            campaignId,
                            microBatchIds,
                            errorName:
                                microErr instanceof Error
                                    ? microErr.name
                                    : "UnknownError",
                        },
                        "[lead-scoring] Micro-batch recovery threw — applying heuristic fallback",
                    );
                }

                // Defect 1 Fix: Apply heuristic fallback to EVERY lead in the micro-batch
                // that remains unscored, regardless of whether fetchScoresFn threw or returned
                // invalid/unrecognized score entries.
                for (const lead of microBatchLeads) {
                    if (
                        applyHeuristicFallbackForLead({
                            lead,
                            icpDescription,
                            resolvedThreshold,
                            processedLeadIds,
                            updates,
                            failedLeadIds,
                        })
                    ) {
                        diagnostics.heuristicFallbackCount++;
                    }
                }
            }

            // Safety sweep: ensure any lead in allLeadIds still missing after micro-batching
            // also receives heuristic fallback if present in leadsToScoreById.
            for (const id of allLeadIds) {
                if (processedLeadIds.has(id)) continue;
                const lead = leadsToScoreById.get(id);
                if (
                    lead &&
                    applyHeuristicFallbackForLead({
                        lead,
                        icpDescription,
                        resolvedThreshold,
                        processedLeadIds,
                        updates,
                        failedLeadIds,
                    })
                ) {
                    diagnostics.heuristicFallbackCount++;
                }
            }

            missingLeadIds = allLeadIds.filter((id) => !processedLeadIds.has(id));
            if (missingLeadIds.length > 0) {
                logger.warn(
                    { campaignId, finalMissing: missingLeadIds },
                    "[lead-scoring] Leads unscored after full recovery chain — recording as failed",
                );

                for (const id of missingLeadIds) {
                    failedLeadIds.add(id);
                }
            }
        }
    }

    if (updates.length > 0) {
        const applyUpdates = () =>
            db.$transaction(
                updates.map((update) =>
                    db.lead.updateMany({
                        where: {
                            id: update.leadId,
                            updatedAt: update.expectedUpdatedAt,
                            deletedAt: null,
                        },
                        data: update.data,
                    }),
                ),
            );

        try {
            const txResults = await runWithRetries(
                applyUpdates,
                TRANSACTION_RETRY_ATTEMPTS,
                TRANSACTION_RETRY_DELAY_MS,
            );

            const successfulUpdates: PendingLeadUpdate[] = [];
            const zeroRowUpdates: PendingLeadUpdate[] = [];

            txResults.forEach((result, index) => {
                const update = updates[index];

                if (result.count > 0) {
                    results[update.leadId] = update.qualifies;
                    successfulUpdates.push(update);
                    diagnostics.persistedCount++;
                } else {
                    delete results[update.leadId];
                    zeroRowUpdates.push(update);
                }
            });

            if (zeroRowUpdates.length > 0) {
                for (const update of zeroRowUpdates) {
                    const recoveryOutcome = await recoverZeroRowScoreUpdate(
                        update.leadId,
                        update.qualifies,
                        update.data,
                    );
                    if (recoveryOutcome === "recovered") {
                        successfulUpdates.push(update);
                    }
                }
            }

            // Journey events are best-effort telemetry; failures never affect score persistence.
            await Promise.all(
                successfulUpdates.map((update) => emitScoreJourneyEvent(update)),
            );
        } catch (err) {
            logger.warn(
                {
                    err,
                    leadIds: updates.map((update) => update.leadId),
                },
                "[lead-scoring] Transactional batch update failed after retries, falling back to per-lead updates",
            );

            const updateLimit = pLimit(
                UPDATE_FALLBACK_CONCURRENCY,
            );

            const settled = await Promise.allSettled(
                updates.map((update) =>
                    updateLimit(async () => {
                        const result =
                            await db.lead.updateMany({
                                where: {
                                    id: update.leadId,
                                    updatedAt:
                                        update.expectedUpdatedAt,
                                    deletedAt: null,
                                },
                                data: update.data,
                            });

                        if (result.count === 0) {
                            delete results[update.leadId];
                            const recoveryOutcome = await recoverZeroRowScoreUpdate(
                                update.leadId,
                                update.qualifies,
                                update.data,
                            );
                            if (recoveryOutcome !== "recovered") {
                                return;
                            }
                        } else {
                            results[update.leadId] =
                                update.qualifies;
                            diagnostics.persistedCount++;
                        }

                        // Score is persisted at this point. Journey-event failure is logged
                        // independently and must NOT be classified as a DB/score failure.
                        await emitScoreJourneyEvent(update);
                    }),
                ),
            );

            settled.forEach((result, index) => {
                if (result.status === "rejected") {
                    const failedId = updates[index].leadId;
                    delete results[failedId];
                    failedLeadIds.add(failedId);
                    dbErrorLeadIds.push(failedId);
                    diagnostics.dbErrorCount++;
                    logger.warn(
                        {
                            err: result.reason,
                            leadId: failedId,
                        },
                        "[lead-scoring] Per-lead fallback update failed",
                    );
                }
            });
        }
    }

    const unscoredLeadIds = [
        ...new Set([
            ...failedLeadIds,
            ...missingLeadIds,
            ...staleLeadIds,
            ...dbErrorLeadIds,
        ]),
    ];
    diagnostics.unscoredCount = unscoredLeadIds.length;

    logger.info(
        {
            ...diagnostics,
        },
        "[lead-scoring] Batch scoring diagnostics summary",
    );

    if (unscoredLeadIds.length > 0) {
        logger.warn(
            {
                campaignId,
                unscoredLeadIds,
                unscoredCount: unscoredLeadIds.length,
                staleCount: staleLeadIds.length,
                dbErrorCount: dbErrorLeadIds.length,
                totalCount: leadsToScore.length,
            },
            "[lead-scoring] Some leads in batch were not successfully scored this run",
        );
    }

    return {
        results,
        unscoredLeadIds,
        unscoredCount: unscoredLeadIds.length,
        staleLeadIds,
        dbErrorLeadIds,
        diagnostics,
    };
}

export async function runBulkLeadScoringAgent(
    campaignId: string,
    force = false,
): Promise<{
    scored: number;
    qualified: number;
    failed: number;
    revealQueued: number;
}> {
    const campaign = await prisma.campaign.findUnique({
        where: {
            id: campaignId,
        },
        select: {
            icpDescription: true,
            qualificationThreshold: true,
        },
    });

    if (!campaign) {
        throw new Error(`Campaign ${campaignId} not found`);
    }

    const icpDescription = campaign.icpDescription;

    if (!icpDescription?.trim()) {
        throw new Error(
            `Campaign ${campaignId} has no ICP description — cannot score leads`,
        );
    }

    const qualificationThreshold = resolveThreshold(
        campaign.qualificationThreshold,
    );

    let resolvedWeights: ScoringWeights =
        DEFAULT_SCORING_WEIGHTS;

    const configuredWeights =
        await prisma.campaignScoringWeights.findUnique({
            where: {
                campaignId,
            },
            select: {
                icpMatch: true,
                intentStrength: true,
                fundingSignals: true,
                hiringVelocity: true,
                techFit: true,
                recency: true,
            },
        });

    if (configuredWeights) {
        resolvedWeights = configuredWeights;

        try {
            validateWeights(configuredWeights);
        } catch (err) {
            logger.error(
                {
                    err,
                    campaignId,
                    weights: configuredWeights,
                },
                "[lead-scoring] Invalid campaign scoring weights, falling back to defaults",
            );
            resolvedWeights = DEFAULT_SCORING_WEIGHTS;
        }
    }

    const systemPrompt =
        buildScoringSystemPrompt(resolvedWeights);

    let scored = 0;
    let qualified = 0;
    let failed = 0;
    let revealQueued = 0;
    let lastCallAt = 0;

    const failedIds = new Set<string>();
    const processedIds = new Set<string>();
    const limit = pLimit(BULK_CONCURRENCY);

    while (true) {
        const excludeIds = force
            ? new Set([
                ...processedIds,
                ...failedIds,
            ])
            : failedIds;

        const leads = await prisma.lead.findMany({
            where: {
                campaignId,
                deletedAt: null,
                outreachMessages: {
                    none: {},
                },
                ...(excludeIds.size > 0
                    ? {
                        id: {
                            notIn: [
                                ...excludeIds,
                            ],
                        },
                    }
                    : {}),
                ...(force
                    ? {}
                    : {
                        AND: [
                            {
                                OR: [
                                    {
                                        qualificationScore:
                                            null,
                                    },
                                    {
                                        recommendedAction:
                                            null,
                                    },
                                ],
                            },
                            {
                                OR: [
                                    {
                                        recommendedAction:
                                            null,
                                    },
                                    {
                                        recommendedAction: {
                                            not: "DISQUALIFY",
                                        },
                                    },
                                ],
                            },
                        ],
                    }),
            },
            include: {
                signals: {
                    orderBy: {
                        confidence: "desc",
                    },
                    take: MAX_LEAD_SIGNALS,
                },
                company: {
                    include: {
                        signals: {
                            orderBy: {
                                confidence: "desc",
                            },
                            take: MAX_COMPANY_SIGNALS,
                        },
                    },
                },
            },
            orderBy: {
                createdAt: "asc",
            },
            take: BULK_BATCH_SIZE,
        });

        if (leads.length === 0) {
            break;
        }

        const batchIds = leads.map(
            (lead) => lead.id,
        );

        if (force) {
            for (const id of batchIds) {
                processedIds.add(id);
            }
        }

        logger.info(
            {
                campaignId,
                batch: leads.length,
                scored,
                failed,
            },
            "[lead-scoring] Bulk scoring batch",
        );

        const chunks = chunkArray(
            batchIds,
            GEMINI_BATCH_SIZE,
        );

        const results = await Promise.allSettled(
            chunks.map((chunk) =>
                limit(async () => {
                    const now = Date.now();
                    const elapsed =
                        now - lastCallAt;

                    if (
                        lastCallAt > 0 &&
                        elapsed <
                        BULK_INTER_CHUNK_DELAY_MS
                    ) {
                        await sleep(
                            BULK_INTER_CHUNK_DELAY_MS -
                            elapsed,
                        );
                    }

                    lastCallAt = Date.now();

                    const chunkIdSet =
                        new Set(chunk);

                    const chunkLeads =
                        leads.filter((lead) =>
                            chunkIdSet.has(
                                lead.id,
                            ),
                        );

                    return batchScoreWithRetry(
                        chunk,
                        icpDescription,
                        force,
                        qualificationThreshold,
                        chunkLeads,
                        resolvedWeights,
                        systemPrompt,
                    );
                }),
            ),
        );

        for (
            let i = 0;
            i < results.length;
            i++
        ) {
            const result = results[i];
            const chunk = chunks[i];

            if (
                result.status ===
                "fulfilled"
            ) {
                const {
                    results: batchResults,
                    unscoredLeadIds,
                } = result.value;

                const unscoredSet =
                    new Set(
                        unscoredLeadIds,
                    );

                for (const leadId of chunk) {
                    if (
                        unscoredSet.has(
                            leadId,
                        )
                    ) {
                        failed++;
                        failedIds.add(
                            leadId,
                        );
                    } else {
                        scored++;

                        if (
                            batchResults[
                            leadId
                            ]
                        ) {
                            qualified++;
                        }
                    }
                }
            } else {
                for (const leadId of chunk) {
                    failed++;
                    failedIds.add(
                        leadId,
                    );
                }

                logger.warn(
                    {
                        err: result.reason,
                        chunkLength:
                            chunk.length,
                    },
                    "[lead-scoring] Lead batch failed after retries",
                );
            }
        }

        if (
            leads.length <
            BULK_BATCH_SIZE
        ) {
            break;
        }
    }

    try {
        const readyForReveal =
            await prisma.lead.findMany({
                where: {
                    campaignId,
                    deletedAt: null,
                    recommendedAction: {
                        not: "DISQUALIFY",
                    },
                    qualificationScore: {
                        gte:
                            qualificationThreshold,
                    },
                    emailStatus:
                        "NOT_ATTEMPTED",
                },
                select: {
                    id: true,
                },
            });

        if (
            readyForReveal.length > 0
        ) {
            const revealResult =
                await enqueueEmailRevealForQualifiedLeads(
                    readyForReveal.map(
                        (lead) =>
                            lead.id,
                    ),
                    campaignId,
                    qualificationThreshold,
                );

            revealQueued =
                revealResult.qualifiedIds.length;

            logger.info(
                {
                    campaignId,
                    candidates:
                        readyForReveal.length,
                    revealQueued,
                    skipped:
                        revealResult.skipped,
                    qualificationThreshold,
                },
                "[lead-scoring] Qualified email reveal jobs queued",
            );
        }
    } catch (err) {
        logger.warn(
            {
                err,
                campaignId,
            },
            "[lead-scoring] Failed to enqueue email reveal for qualified leads",
        );
    }

    logger.info(
        {
            campaignId,
            scored,
            qualified,
            failed,
            revealQueued,
        },
        "[lead-scoring] Bulk scoring complete",
    );

    return {
        scored,
        qualified,
        failed,
        revealQueued,
    };
}