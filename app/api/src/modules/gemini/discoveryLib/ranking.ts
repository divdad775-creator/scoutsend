import { prisma } from "../../../lib/prisma";
import { logger } from "../../../lib/logger";
import {
    runBatchLeadScoringAgentWithDiagnostics,
    type BatchScoringDiagnostics,
    type BatchScoringOutcome,
} from "../lead-scoring.agent";
import { enqueueEnrichmentBatches } from "../email-enrichment.queue";
import { ingestSignalBatch } from "../signal-ingestion.agent";
import { extractDomain } from "../../../lib/company/company.upsert";
import {
    SCORE_BATCH_SIZE,
    QUALIFICATION_WEIGHT,
    DISCOVERY_CONFIDENCE_WEIGHT,
    SOURCE_WEIGHT_CONTRIBUTION,
    DISCOVERY_GATE_FLOOR,
} from "./discovery.constants";
import type { DiscoveryRunState } from "./discovery.types";

export interface AggregateBatchDiagnostics {
    batchCount: number;
    failedBatchCount: number;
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

export interface PersistedRankedLeadRow {
    id: string;
    qualificationScore: number | null;
    recommendedAction: string | null;
    companyId: string | null;
    website: string | null;
    enrichmentData: unknown;
}

export interface VerifiedPersistedLeadRow extends PersistedRankedLeadRow {
    qualificationScore: number;
    recommendedAction: string;
}

export interface ScoreLeadsResult {
    scoredLeads: VerifiedPersistedLeadRow[];
    aggregateDiagnostics: AggregateBatchDiagnostics;
}

export interface RankingDeps {
    scoreBatch?: (
        leadIds: string[],
        icpDescription: string,
        force?: boolean,
        qualificationThreshold?: number,
    ) => Promise<BatchScoringOutcome>;
    prismaClient?: {
        lead: {
            findMany: (args: {
                where: { id: { in: string[] }; deletedAt: null };
                select: {
                    id: true;
                    qualificationScore: true;
                    recommendedAction: true;
                    companyId: true;
                    website: true;
                    enrichmentData: true;
                };
            }) => Promise<PersistedRankedLeadRow[]>;
        };
    };
    enqueueEnrichment?: typeof enqueueEnrichmentBatches;
    ingestSignals?: typeof ingestSignalBatch;
}

export class DiscoveryScoringError extends Error {
    readonly campaignId?: string;
    readonly unscoredLeadIds: string[];
    readonly missingLeadIds: string[];
    readonly incompleteLeadIds: string[];
    readonly aggregateDiagnostics: AggregateBatchDiagnostics;

    constructor(
        message: string,
        details: {
            campaignId?: string;
            unscoredLeadIds?: string[];
            missingLeadIds?: string[];
            incompleteLeadIds?: string[];
            aggregateDiagnostics: AggregateBatchDiagnostics;
        },
    ) {
        super(message);
        this.name = "DiscoveryScoringError";
        this.campaignId = details.campaignId;
        this.unscoredLeadIds = details.unscoredLeadIds ?? [];
        this.missingLeadIds = details.missingLeadIds ?? [];
        this.incompleteLeadIds = details.incompleteLeadIds ?? [];
        this.aggregateDiagnostics = details.aggregateDiagnostics;
    }
}

function createEmptyAggregateDiagnostics(): AggregateBatchDiagnostics {
    return {
        batchCount: 0,
        failedBatchCount: 0,
        requestedCount: 0,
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
}

function mergeBatchDiagnostics(
    target: AggregateBatchDiagnostics,
    batch: BatchScoringDiagnostics | undefined,
    fallbackRequestedCount: number,
    effectiveUnscoredCount: number,
): void {
    target.batchCount++;
    if (!batch) {
        target.requestedCount += fallbackRequestedCount;
        target.unscoredCount += effectiveUnscoredCount;
        return;
    }

    target.requestedCount += batch.requestedCount;
    target.alreadyScoredCount += batch.alreadyScoredCount;
    target.evaluatedCount += batch.evaluatedCount;
    target.thinLeadCount += batch.thinLeadCount;
    target.thinDisqualifiedCount += batch.thinDisqualifiedCount;
    target.aiScoredInitialCount += batch.aiScoredInitialCount;
    target.aiScoredRetryCount += batch.aiScoredRetryCount;
    target.aiScoredMicroBatchCount += batch.aiScoredMicroBatchCount;
    target.heuristicFallbackCount += batch.heuristicFallbackCount;
    target.persistedCount += batch.persistedCount;
    target.staleRecoveredCount += batch.staleRecoveredCount;
    target.concurrentlyScoredCount += batch.concurrentlyScoredCount;
    target.staleSkippedCount += batch.staleSkippedCount;
    target.dbErrorCount += batch.dbErrorCount;
    target.journeyEventFailureCount += batch.journeyEventFailureCount;
    target.unscoredCount += Math.max(batch.unscoredCount, effectiveUnscoredCount);
}

export function resolveQualificationThreshold(raw: number | null | undefined): number {
    if (typeof raw === "number" && raw >= 0 && raw <= 1) return raw;
    return DISCOVERY_GATE_FLOOR;
}

export async function scoreLeads(
    leadIds: string[],
    icpDescription: string,
    options?: {
        campaignId?: string;
        qualificationThreshold?: number;
    },
    deps: RankingDeps = {},
): Promise<ScoreLeadsResult> {
    const uniqueLeadIds = [
        ...new Set(
            leadIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0),
        ),
    ];
    const aggregateDiagnostics = createEmptyAggregateDiagnostics();

    if (uniqueLeadIds.length === 0) {
        return { scoredLeads: [], aggregateDiagnostics };
    }

    const scoreBatchFn = deps.scoreBatch ?? runBatchLeadScoringAgentWithDiagnostics;
    const db = deps.prismaClient ?? prisma;
    const campaignId = options?.campaignId;
    const verifiedLeads: VerifiedPersistedLeadRow[] = [];

    for (let i = 0; i < uniqueLeadIds.length; i += SCORE_BATCH_SIZE) {
        const chunk = uniqueLeadIds.slice(i, i + SCORE_BATCH_SIZE);
        const batchIndex = Math.floor(i / SCORE_BATCH_SIZE);

        let outcome: BatchScoringOutcome;
        try {
            outcome = await scoreBatchFn(
                chunk,
                icpDescription,
                false,
                options?.qualificationThreshold,
            );
        } catch (err) {
            aggregateDiagnostics.failedBatchCount++;
            logger.error(
                {
                    campaignId,
                    batchIndex,
                    batchSize: chunk.length,
                    totalLeadCount: uniqueLeadIds.length,
                    errorName: err instanceof Error ? err.name : "UnknownError",
                    diagnostics: aggregateDiagnostics,
                },
                "[discovery/ranking] Batch lead scoring threw — aborting discovery qualification",
            );
            throw err;
        }

        const batchUnscoredIds = Array.isArray(outcome.unscoredLeadIds)
            ? outcome.unscoredLeadIds
            : [];
        const batchUnscoredCount = Math.max(
            typeof outcome.unscoredCount === "number" ? outcome.unscoredCount : 0,
            batchUnscoredIds.length,
            typeof outcome.diagnostics?.unscoredCount === "number"
                ? outcome.diagnostics.unscoredCount
                : 0,
        );

        mergeBatchDiagnostics(
            aggregateDiagnostics,
            outcome.diagnostics,
            chunk.length,
            batchUnscoredCount,
        );

        if (batchUnscoredCount > 0) {
            aggregateDiagnostics.failedBatchCount++;
            const knownUnscoredLeadIds = [...new Set(batchUnscoredIds)];

            logger.error(
                {
                    campaignId,
                    batchIndex,
                    batchSize: chunk.length,
                    totalLeadCount: uniqueLeadIds.length,
                    unscoredCount: batchUnscoredCount,
                    dbErrorCount: outcome.diagnostics?.dbErrorCount ?? 0,
                    staleSkippedCount: outcome.diagnostics?.staleSkippedCount ?? 0,
                    heuristicFallbackCount: outcome.diagnostics?.heuristicFallbackCount ?? 0,
                    diagnostics: aggregateDiagnostics,
                },
                "[discovery/ranking] Scoring batch reported unscored leads — aborting immediately",
            );

            throw new DiscoveryScoringError(
                `[discovery/ranking] Aborted discovery lead scoring on batch ${batchIndex}: ${batchUnscoredCount} of ${chunk.length} lead(s) remained unscored (${uniqueLeadIds.length} total requested).`,
                {
                    campaignId,
                    unscoredLeadIds: knownUnscoredLeadIds,
                    aggregateDiagnostics,
                },
            );
        }

        // Immediately verify PostgreSQL persistence for this batch before invoking the next batch.
        const persistedBatchRows = await db.lead.findMany({
            where: { id: { in: chunk }, deletedAt: null },
            select: {
                id: true,
                qualificationScore: true,
                recommendedAction: true,
                companyId: true,
                website: true,
                enrichmentData: true,
            },
        });

        const persistedById = new Map(persistedBatchRows.map(row => [row.id, row]));
        const batchMissingLeadIds: string[] = [];
        const batchIncompleteLeadIds: string[] = [];
        const batchVerifiedLeads: VerifiedPersistedLeadRow[] = [];

        for (const id of chunk) {
            const row = persistedById.get(id);
            if (!row) {
                batchMissingLeadIds.push(id);
                continue;
            }

            const hasValidScore =
                typeof row.qualificationScore === "number" &&
                Number.isFinite(row.qualificationScore);
            const hasValidAction =
                typeof row.recommendedAction === "string" &&
                row.recommendedAction.trim().length > 0;

            if (!hasValidScore || !hasValidAction) {
                batchIncompleteLeadIds.push(id);
                continue;
            }

            batchVerifiedLeads.push({
                ...row,
                qualificationScore: row.qualificationScore as number,
                recommendedAction: row.recommendedAction as string,
            });
        }

        if (batchMissingLeadIds.length > 0 || batchIncompleteLeadIds.length > 0) {
            aggregateDiagnostics.failedBatchCount++;
            logger.error(
                {
                    campaignId,
                    batchIndex,
                    batchSize: chunk.length,
                    requestedLeadCount: uniqueLeadIds.length,
                    verifiedLeadCount: verifiedLeads.length + batchVerifiedLeads.length,
                    missingLeadCount: batchMissingLeadIds.length,
                    incompleteLeadCount: batchIncompleteLeadIds.length,
                    diagnostics: aggregateDiagnostics,
                },
                "[discovery/ranking] Discovery batch PostgreSQL verification failed — aborting immediately",
            );

            const parts: string[] = [];
            if (batchMissingLeadIds.length > 0) {
                parts.push(`${batchMissingLeadIds.length} missing from PostgreSQL`);
            }
            if (batchIncompleteLeadIds.length > 0) {
                parts.push(
                    `${batchIncompleteLeadIds.length} missing persisted qualificationScore or recommendedAction`,
                );
            }

            throw new DiscoveryScoringError(
                `[discovery/ranking] Discovery lead scoring verification failed on batch ${batchIndex} (${uniqueLeadIds.length} requested): ${parts.join("; ")}.`,
                {
                    campaignId,
                    missingLeadIds: batchMissingLeadIds,
                    incompleteLeadIds: batchIncompleteLeadIds,
                    aggregateDiagnostics,
                },
            );
        }

        verifiedLeads.push(...batchVerifiedLeads);
    }

    logger.info(
        {
            campaignId,
            requestedLeadCount: uniqueLeadIds.length,
            verifiedLeadCount: verifiedLeads.length,
            diagnostics: aggregateDiagnostics,
        },
        "[discovery/ranking] All discovery leads scored and verified in PostgreSQL",
    );

    return {
        scoredLeads: verifiedLeads,
        aggregateDiagnostics,
    };
}

export async function qualifyAndEnqueue(
    params: {
        createdLeadIds: string[];
        icpDescription: string;
        qualificationThreshold: number;
        state: DiscoveryRunState;
        campaignId: string;
    },
    deps: RankingDeps = {},
): Promise<Array<{ companyId: string; domain: string }>> {
    const { createdLeadIds, icpDescription, qualificationThreshold, state, campaignId } = params;

    if (createdLeadIds.length === 0) {
        return [];
    }

    const enqueueEnrichment = deps.enqueueEnrichment ?? enqueueEnrichmentBatches;
    const ingestSignals = deps.ingestSignals ?? ingestSignalBatch;

    const { scoredLeads, aggregateDiagnostics } = await scoreLeads(
        createdLeadIds,
        icpDescription,
        { campaignId, qualificationThreshold },
        deps,
    );

    const qualifiedLeads = scoredLeads
        .map(lead => {
            const qualScore = lead.qualificationScore;
            const ed = (lead.enrichmentData ?? {}) as Record<string, unknown>;
            const rawConfidence = typeof ed.rawConfidence === "number" ? ed.rawConfidence : 0;
            const sw = typeof ed.sourceWeight === "number" ? ed.sourceWeight : 0.65;

            const finalRankScore =
                QUALIFICATION_WEIGHT * qualScore +
                DISCOVERY_CONFIDENCE_WEIGHT * rawConfidence +
                SOURCE_WEIGHT_CONTRIBUTION * sw;

            return { ...lead, finalRankScore };
        })
        .filter(
            lead =>
                lead.recommendedAction !== "DISQUALIFY" &&
                lead.qualificationScore >= qualificationThreshold,
        )
        .sort((a, b) => b.finalRankScore - a.finalRankScore);

    const qualifiedLeadIds = qualifiedLeads.map(l => l.id);

    logger.info(
        {
            campaignId,
            total: createdLeadIds.length,
            qualified: qualifiedLeadIds.length,
            threshold: qualificationThreshold,
            diagnostics: aggregateDiagnostics,
        },
        "[discovery/ranking] Qualification gate complete",
    );

    if (qualifiedLeadIds.length > 0) {
        await enqueueEnrichment(qualifiedLeadIds, campaignId);

        const signalPayloads = qualifiedLeadIds
            .filter(id => state.discoveredSignalsByLeadId.has(id))
            .map(id => {
                const sig = state.discoveredSignalsByLeadId.get(id)!;
                return {
                    leadId: id,
                    signalType: sig.signalType,
                    value: `Discovered via ${sig.source}`,
                    confidence: sig.rawConfidence,
                    source: sig.source,
                };
            });

        if (signalPayloads.length > 0) {
            ingestSignals(signalPayloads).catch(err =>
                logger.warn(
                    {
                        campaignId,
                        signalCount: signalPayloads.length,
                        errorName: err instanceof Error ? err.name : "UnknownError",
                    },
                    "[discovery/ranking] Signal acceleration batch failed (non-fatal)",
                ),
            );
        }
    }

    const qualifiedCompanyDomains: Array<{ companyId: string; domain: string }> = [];
    for (const lead of qualifiedLeads) {
        if (!lead.companyId) continue;
        const domain =
            extractDomain(lead.website ?? undefined) ??
            state.companyDomainMap.get(lead.companyId);
        if (domain) qualifiedCompanyDomains.push({ companyId: lead.companyId, domain });
    }

    return qualifiedCompanyDomains;
}
