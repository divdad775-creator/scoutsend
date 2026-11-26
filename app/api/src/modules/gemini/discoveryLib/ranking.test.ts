import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import {
    DiscoveryScoringError,
    qualifyAndEnqueue,
    resolveQualificationThreshold,
    scoreLeads,
    type PersistedRankedLeadRow,
    type RankingDeps,
} from "./ranking";
import { SCORE_BATCH_SIZE } from "./discovery.constants";
import type { BatchScoringDiagnostics, BatchScoringOutcome } from "../lead-scoring.agent";
import type { DiscoveryRunState } from "./discovery.types";
import { shutdownAll } from "../worker-runtime";
import { redis } from "../../../lib/ioredis";

function makeDiagnostics(overrides: Partial<BatchScoringDiagnostics> = {}): BatchScoringDiagnostics {
    return {
        campaignId: "camp-ranking-test",
        requestedCount: 2,
        alreadyScoredCount: 0,
        evaluatedCount: 2,
        thinLeadCount: 0,
        thinDisqualifiedCount: 0,
        aiScoredInitialCount: 2,
        aiScoredRetryCount: 0,
        aiScoredMicroBatchCount: 0,
        heuristicFallbackCount: 0,
        persistedCount: 2,
        staleRecoveredCount: 0,
        concurrentlyScoredCount: 0,
        staleSkippedCount: 0,
        dbErrorCount: 0,
        journeyEventFailureCount: 0,
        unscoredCount: 0,
        ...overrides,
    };
}

function makeOutcome(
    results: Record<string, boolean>,
    overrides: Partial<BatchScoringOutcome> = {},
): BatchScoringOutcome {
    const requested = Object.keys(results).length + (overrides.unscoredLeadIds?.length ?? 0);
    const unscoredCount = overrides.unscoredCount ?? overrides.unscoredLeadIds?.length ?? 0;
    return {
        results,
        unscoredLeadIds: overrides.unscoredLeadIds ?? [],
        unscoredCount,
        staleLeadIds: overrides.staleLeadIds ?? [],
        dbErrorLeadIds: overrides.dbErrorLeadIds ?? [],
        diagnostics:
            overrides.diagnostics ??
            makeDiagnostics({
                requestedCount: requested,
                evaluatedCount: requested,
                aiScoredInitialCount: Object.keys(results).length,
                persistedCount: Object.keys(results).length,
                unscoredCount,
            }),
    };
}

function makeState(): DiscoveryRunState {
    return {
        discoveredSignalsByLeadId: new Map(),
        companyDomainMap: new Map(),
    } as unknown as DiscoveryRunState;
}

describe("Production discoveryLib/ranking — strict scoring & qualification gate", () => {
    it("1. FAILED BATCH: throws DiscoveryScoringError when any batch reports unscoredLeadIds / unscoredCount > 0 and does not enqueue enrichment", async () => {
        let enqueued = false;
        let signalsIngested = false;

        const rows: PersistedRankedLeadRow[] = [
            {
                id: "lead-1",
                qualificationScore: 0.85,
                recommendedAction: "HIGH_PRIORITY",
                companyId: "comp-1",
                website: "https://alpha.example.com",
                enrichmentData: { rawConfidence: 0.9, sourceWeight: 0.8 },
            },
            {
                id: "lead-2",
                qualificationScore: null,
                recommendedAction: null,
                companyId: "comp-2",
                website: "https://beta.example.com",
                enrichmentData: { rawConfidence: 0.8, sourceWeight: 0.7 },
            },
        ];

        const deps: RankingDeps = {
            scoreBatch: async () =>
                makeOutcome(
                    { "lead-1": true },
                    {
                        unscoredLeadIds: ["lead-2"],
                        unscoredCount: 1,
                        dbErrorLeadIds: ["lead-2"],
                        diagnostics: makeDiagnostics({
                            requestedCount: 2,
                            evaluatedCount: 2,
                            aiScoredInitialCount: 1,
                            persistedCount: 1,
                            dbErrorCount: 1,
                            unscoredCount: 1,
                        }),
                    },
                ),
            prismaClient: {
                lead: {
                    findMany: async () => rows,
                },
            },
            enqueueEnrichment: async () => {
                enqueued = true;
                return 0;
            },
            ingestSignals: async () => {
                signalsIngested = true;
                return { ingested: 0, skipped: 0 } as any;
            },
        };

        await assert.rejects(
            () =>
                qualifyAndEnqueue(
                    {
                        createdLeadIds: ["lead-1", "lead-2"],
                        icpDescription: "B2B SaaS leaders",
                        qualificationThreshold: 0.5,
                        state: makeState(),
                        campaignId: "camp-ranking-test",
                    },
                    deps,
                ),
            (err: unknown) => {
                assert.ok(err instanceof DiscoveryScoringError);
                assert.equal(err.campaignId, "camp-ranking-test");
                assert.deepEqual(err.unscoredLeadIds, ["lead-2"]);
                assert.equal(err.aggregateDiagnostics.failedBatchCount, 1);
                assert.equal(err.aggregateDiagnostics.dbErrorCount, 1);
                assert.equal(err.aggregateDiagnostics.unscoredCount, 1);
                return true;
            },
        );

        assert.equal(enqueued, false, "Enrichment must NOT be enqueued when scoring is incomplete");
        assert.equal(signalsIngested, false, "Signal ingestion must NOT run when scoring is incomplete");
    });

    it("2. SCORING EXCEPTION: rethrows scoring exceptions instead of swallowing them", async () => {
        let dbQueried = false;
        const boom = new Error("Scoring database unreachable");

        const deps: RankingDeps = {
            scoreBatch: async () => {
                throw boom;
            },
            prismaClient: {
                lead: {
                    findMany: async () => {
                        dbQueried = true;
                        return [];
                    },
                },
            },
            enqueueEnrichment: async () => {
                throw new Error("enqueueEnrichment should never be called");
            },
        };

        await assert.rejects(
            () =>
                scoreLeads(
                    ["lead-1", "lead-2"],
                    "B2B SaaS leaders",
                    { campaignId: "camp-ranking-test" },
                    deps,
                ),
            (err: unknown) => err === boom,
        );

        assert.equal(dbQueried, false, "Must abort before qualification DB read when scoring throws");
    });

    it("3. INCOMPLETE PERSISTED RECORDS: throws DiscoveryScoringError if PostgreSQL row is missing or lacks qualificationScore/recommendedAction even when batch returned unscoredCount=0", async () => {
        const deps: RankingDeps = {
            scoreBatch: async () =>
                makeOutcome({
                    "lead-ok": true,
                    "lead-null-score": true,
                    "lead-null-action": true,
                    "lead-missing": true,
                }),
            prismaClient: {
                lead: {
                    findMany: async () => [
                        {
                            id: "lead-ok",
                            qualificationScore: 0.8,
                            recommendedAction: "STANDARD",
                            companyId: "comp-1",
                            website: "https://ok.example.com",
                            enrichmentData: {},
                        },
                        {
                            id: "lead-null-score",
                            qualificationScore: null,
                            recommendedAction: "STANDARD",
                            companyId: "comp-2",
                            website: "https://nullscore.example.com",
                            enrichmentData: {},
                        },
                        {
                            id: "lead-null-action",
                            qualificationScore: 0.75,
                            recommendedAction: null,
                            companyId: "comp-3",
                            website: "https://nullaction.example.com",
                            enrichmentData: {},
                        },
                        // "lead-missing" absent from DB response
                    ],
                },
            },
        };

        await assert.rejects(
            () =>
                scoreLeads(
                    ["lead-ok", "lead-null-score", "lead-null-action", "lead-missing"],
                    "B2B SaaS leaders",
                    { campaignId: "camp-ranking-test" },
                    deps,
                ),
            (err: unknown) => {
                assert.ok(err instanceof DiscoveryScoringError);
                assert.deepEqual(err.missingLeadIds, ["lead-missing"]);
                assert.deepEqual(err.incompleteLeadIds, ["lead-null-score", "lead-null-action"]);
                assert.match(err.message, /1 missing from PostgreSQL/);
                assert.match(err.message, /2 missing persisted qualificationScore or recommendedAction/);
                return true;
            },
        );
    });

    it("4. SUCCESSFUL QUALIFICATION: preserves ranking weights, threshold filtering, sorting, enrichment queue, signal ingestion, and company domain output", async () => {
        const enqueuedBatches: Array<{ ids: string[]; campaignId: string }> = [];
        const ingestedPayloads: Array<any[]> = [];
        const scoredBatches: string[][] = [];

        const state = makeState();
        state.discoveredSignalsByLeadId.set("lead-top", {
            signalType: "FUNDING_SIGNAL",
            source: "crunchbase",
            rawConfidence: 0.95,
        } as any);
        state.discoveredSignalsByLeadId.set("lead-second", {
            signalType: "HIRING_SIGNAL",
            source: "ats",
            rawConfidence: 0.7,
        } as any);
        state.discoveredSignalsByLeadId.set("lead-disq", {
            signalType: "HIRING_SIGNAL",
            source: "ats",
            rawConfidence: 0.9,
        } as any);
        state.companyDomainMap.set("comp-second", "fallback-second.io");

        const persistedRows: PersistedRankedLeadRow[] = [
            // Score: 0.70*0.60 + 0.20*0.70 + 0.10*0.65 = 0.42 + 0.14 + 0.065 = 0.625
            {
                id: "lead-second",
                qualificationScore: 0.6,
                recommendedAction: "STANDARD",
                companyId: "comp-second",
                website: null,
                enrichmentData: { rawConfidence: 0.7 },
            },
            // Score: 0.70*0.85 + 0.20*0.95 + 0.10*0.90 = 0.595 + 0.19 + 0.09 = 0.875 (must sort first)
            {
                id: "lead-top",
                qualificationScore: 0.85,
                recommendedAction: "HIGH_PRIORITY",
                companyId: "comp-top",
                website: "https://www.topco.io/about",
                enrichmentData: { rawConfidence: 0.95, sourceWeight: 0.9 },
            },
            // Above threshold but explicitly DISQUALIFY -> must be excluded
            {
                id: "lead-disq",
                qualificationScore: 0.9,
                recommendedAction: "DISQUALIFY",
                companyId: "comp-disq",
                website: "https://disq.io",
                enrichmentData: { rawConfidence: 0.9, sourceWeight: 0.9 },
            },
            // Below threshold -> must be excluded
            {
                id: "lead-low",
                qualificationScore: 0.35,
                recommendedAction: "NURTURE",
                companyId: "comp-low",
                website: "https://low.io",
                enrichmentData: { rawConfidence: 0.5, sourceWeight: 0.5 },
            },
        ];

        const deps: RankingDeps = {
            scoreBatch: async (ids) => {
                scoredBatches.push(ids);
                return makeOutcome({
                    "lead-second": true,
                    "lead-top": true,
                    "lead-disq": false,
                    "lead-low": false,
                });
            },
            prismaClient: {
                lead: {
                    findMany: async () => persistedRows,
                },
            },
            enqueueEnrichment: async (ids, campaignId) => {
                enqueuedBatches.push({ ids, campaignId });
                return ids.length;
            },
            ingestSignals: async (payloads) => {
                ingestedPayloads.push(payloads);
                return { ingested: payloads.length, skipped: 0 } as any;
            },
        };

        const domains = await qualifyAndEnqueue(
            {
                createdLeadIds: ["lead-second", "lead-top", "lead-disq", "lead-low"],
                icpDescription: "B2B SaaS leaders",
                qualificationThreshold: resolveQualificationThreshold(0.5),
                state,
                campaignId: "camp-ranking-test",
            },
            deps,
        );

        assert.equal(scoredBatches.length, 1);
        assert.deepEqual(enqueuedBatches, [
            { ids: ["lead-top", "lead-second"], campaignId: "camp-ranking-test" },
        ]);
        assert.equal(ingestedPayloads.length, 1);
        assert.deepEqual(
            ingestedPayloads[0].map((p) => p.leadId),
            ["lead-top", "lead-second"],
        );
        assert.deepEqual(domains, [
            { companyId: "comp-top", domain: "topco.io" },
            { companyId: "comp-second", domain: "fallback-second.io" },
        ]);
    });

    it("5. ABORT ON FIRST INCOMPLETE BATCH: stops immediately after batch 1 when more than SCORE_BATCH_SIZE leads are supplied and never invokes subsequent batches, enrichment, or signal ingestion", async () => {
        const totalLeads = SCORE_BATCH_SIZE + 5;
        const leadIds = Array.from({ length: totalLeads }, (_, i) => `lead-multi-${i + 1}`);
        const unscoredId = leadIds[2];

        let scoreBatchCalls = 0;
        let dbQueried = false;
        let enqueued = false;
        let signalsIngested = false;

        const state = makeState();
        state.discoveredSignalsByLeadId.set(leadIds[0], {
            signalType: "HIRING_SIGNAL",
            source: "ats",
            rawConfidence: 0.9,
        } as any);

        const deps: RankingDeps = {
            scoreBatch: async (chunk) => {
                scoreBatchCalls++;
                const results: Record<string, boolean> = {};
                for (const id of chunk) {
                    if (id !== unscoredId) results[id] = true;
                }
                return makeOutcome(results, {
                    unscoredLeadIds: [unscoredId],
                    unscoredCount: 1,
                    dbErrorLeadIds: [unscoredId],
                    diagnostics: makeDiagnostics({
                        requestedCount: chunk.length,
                        evaluatedCount: chunk.length,
                        aiScoredInitialCount: chunk.length - 1,
                        persistedCount: chunk.length - 1,
                        dbErrorCount: 1,
                        unscoredCount: 1,
                    }),
                });
            },
            prismaClient: {
                lead: {
                    findMany: async () => {
                        dbQueried = true;
                        return [];
                    },
                },
            },
            enqueueEnrichment: async () => {
                enqueued = true;
                return 0;
            },
            ingestSignals: async () => {
                signalsIngested = true;
                return { ingested: 0, skipped: 0 } as any;
            },
        };

        await assert.rejects(
            () =>
                qualifyAndEnqueue(
                    {
                        createdLeadIds: leadIds,
                        icpDescription: "B2B SaaS leaders",
                        qualificationThreshold: 0.5,
                        state,
                        campaignId: "camp-multi-abort",
                    },
                    deps,
                ),
            (err: unknown) => {
                assert.ok(err instanceof DiscoveryScoringError);
                assert.equal(err.campaignId, "camp-multi-abort");
                assert.deepEqual(err.unscoredLeadIds, [unscoredId]);
                assert.equal(err.aggregateDiagnostics.batchCount, 1);
                assert.equal(err.aggregateDiagnostics.failedBatchCount, 1);
                assert.equal(err.aggregateDiagnostics.unscoredCount, 1);
                assert.equal(err.aggregateDiagnostics.requestedCount, SCORE_BATCH_SIZE);
                return true;
            },
        );

        assert.equal(scoreBatchCalls, 1, "Scorer must be called exactly once and abort before batch 2");
        assert.equal(dbQueried, false, "Final PostgreSQL verification must not run after aborting batch 1");
        assert.equal(enqueued, false, "Enrichment must never be enqueued");
        assert.equal(signalsIngested, false, "Signal ingestion must never be called");
    });

    it("6. PER-BATCH POSTGRESQL VERIFICATION: aborts immediately after batch 1 reports zero unscored leads when PostgreSQL shows an incomplete record, never invoking batch 2, enrichment, or signal ingestion", async () => {
        const totalLeads = SCORE_BATCH_SIZE + 5;
        const leadIds = Array.from({ length: totalLeads }, (_, i) => `lead-pg-${i + 1}`);
        const incompleteId = leadIds[4];

        let scoreBatchCalls = 0;
        const dbQueriedBatches: string[][] = [];
        let enqueued = false;
        let signalsIngested = false;

        const state = makeState();
        state.discoveredSignalsByLeadId.set(leadIds[0], {
            signalType: "FUNDING_SIGNAL",
            source: "crunchbase",
            rawConfidence: 0.95,
        } as any);

        const deps: RankingDeps = {
            scoreBatch: async (chunk) => {
                scoreBatchCalls++;
                const results: Record<string, boolean> = {};
                for (const id of chunk) results[id] = true;
                return makeOutcome(results); // Reports 0 unscored leads!
            },
            prismaClient: {
                lead: {
                    findMany: async ({ where }) => {
                        const queriedIds = where.id.in;
                        dbQueriedBatches.push(queriedIds);
                        return queriedIds.map((id) => ({
                            id,
                            qualificationScore: id === incompleteId ? null : 0.85,
                            recommendedAction: id === incompleteId ? "STANDARD" : "HIGH_PRIORITY",
                            companyId: `comp-${id}`,
                            website: `https://${id}.example.com`,
                            enrichmentData: { rawConfidence: 0.9, sourceWeight: 0.8 },
                        }));
                    },
                },
            },
            enqueueEnrichment: async () => {
                enqueued = true;
                return 0;
            },
            ingestSignals: async () => {
                signalsIngested = true;
                return { ingested: 0, skipped: 0 } as any;
            },
        };

        await assert.rejects(
            () =>
                qualifyAndEnqueue(
                    {
                        createdLeadIds: leadIds,
                        icpDescription: "B2B SaaS leaders",
                        qualificationThreshold: 0.5,
                        state,
                        campaignId: "camp-pg-abort",
                    },
                    deps,
                ),
            (err: unknown) => {
                assert.ok(err instanceof DiscoveryScoringError);
                assert.equal(err.campaignId, "camp-pg-abort");
                assert.deepEqual(err.incompleteLeadIds, [incompleteId]);
                assert.deepEqual(err.missingLeadIds, []);
                assert.equal(err.aggregateDiagnostics.batchCount, 1);
                assert.equal(err.aggregateDiagnostics.failedBatchCount, 1);
                return true;
            },
        );

        assert.equal(scoreBatchCalls, 1, "scoreBatch must be called exactly once (batch 2 never scored)");
        assert.equal(dbQueriedBatches.length, 1, "PostgreSQL verification must query only batch 1");
        assert.deepEqual(dbQueriedBatches[0], leadIds.slice(0, SCORE_BATCH_SIZE));
        assert.equal(enqueued, false, "Enrichment must never be enqueued");
        assert.equal(signalsIngested, false, "Signal ingestion must never be called");
    });
});

after(async () => {
    await shutdownAll().catch(() => {});
    redis.disconnect();
});

