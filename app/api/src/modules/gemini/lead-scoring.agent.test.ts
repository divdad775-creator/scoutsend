import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import {
    runBatchLeadScoringAgent,
    scoreLeadsBatch,
    SCORING_COMPLETION_TOOL_NAME,
    LEAD_SCORING_SYSTEM_PROMPT,
    type LeadScoringDeps,
} from "./lead-scoring.agent";
import { shutdownAll } from "./worker-runtime";
import { redis } from "../../lib/ioredis";

interface FakeLeadRow {
    id: string;
    campaignId: string;
    firstName: string | null;
    lastName: string | null;
    email: string | null;
    title: string | null;
    seniority?: string | null;
    companyName: string;
    website: string | null;
    linkedinUrl: string | null;
    qualificationScore: number | null;
    qualificationReason: string | null;
    recommendedAction: string | null;
    breakdownScores?: unknown;
    evidenceTriggers?: unknown;
    enrichmentData?: Record<string, unknown> | null;
    updatedAt: Date;
    deletedAt: Date | null;
    signals: Array<{
        signalType: string;
        value: string;
        confidence: number;
        explanation: string | null;
    }>;
    company: {
        domain?: string | null;
        enrichmentData?: Record<string, unknown> | null;
        signals: Array<{
            signalType: string;
            value: string;
            confidence: number;
            explanation: string | null;
        }>;
    } | null;
}

function makeRichLead(overrides: Partial<FakeLeadRow> & { id: string }): FakeLeadRow {
    return {
        campaignId: "camp-score-test",
        firstName: "Alice",
        lastName: "Nguyen",
        email: "alice@example.com",
        title: "VP of Sales",
        companyName: "Acme SaaS",
        website: "https://acme.example.com",
        linkedinUrl: "https://linkedin.com/in/alicenguyen",
        qualificationScore: null,
        qualificationReason: null,
        recommendedAction: null,
        updatedAt: new Date("2026-11-18T10:00:00.000Z"),
        deletedAt: null,
        signals: [
            {
                signalType: "HIRING_SIGNAL",
                value: "Hiring 5 Enterprise AEs",
                confidence: 0.9,
                explanation: "Expanding sales team",
            },
        ],
        company: {
            domain: "acme.example.com",
            signals: [],
        },
        ...overrides,
    };
}

function makeThinLead(overrides: Partial<FakeLeadRow> & { id: string }): FakeLeadRow {
    return {
        campaignId: "camp-score-test",
        firstName: null,
        lastName: null,
        email: null,
        title: null,
        companyName: "Unknown",
        website: null,
        linkedinUrl: null,
        qualificationScore: null,
        qualificationReason: null,
        recommendedAction: null,
        updatedAt: new Date("2026-11-18T10:00:00.000Z"),
        deletedAt: null,
        signals: [],
        company: null,
        ...overrides,
    };
}

describe("Production lead-scoring.agent — reliability & recovery guarantees", () => {
    it("1. HEURISTIC RECOVERY ON NON-THROWING UNUSABLE MICRO-BATCH: applies heuristic fallback when initial, retry, and micro-batch return unrecognized or invalid entries without throwing", async () => {
        const lead1 = makeRichLead({ id: "lead-1", title: "CEO" });
        const lead2 = makeRichLead({ id: "lead-2", title: "VP Engineering" });
        const store = new Map<string, FakeLeadRow>([
            [lead1.id, { ...lead1 }],
            [lead2.id, { ...lead2 }],
        ]);

        let fetchCallCount = 0;
        const deps: LeadScoringDeps = {
            // Simulates Gemini returning non-empty but unusable entries (wrong leadId / malformed breakdownScores)
            // without throwing an exception on initial, retry, and micro-batch calls.
            fetchScores: async () => {
                fetchCallCount++;
                return [
                    {
                        leadId: "unrecognized-hallucinated-id",
                        qualificationReason: "Wrong ID",
                        breakdownScores: { icpMatch: 80 },
                    },
                ];
            },
            logJourneyEvent: async () => {},
            prismaClient: {
                lead: {
                    findMany: (async () => [...store.values()]) as any,
                    findUnique: (async ({ where }: any) => store.get(where.id) ?? null) as any,
                    updateMany: (async ({ where, data }: any) => {
                        const row = store.get(where.id);
                        if (!row || row.deletedAt !== null) return { count: 0 };
                        if (where.updatedAt && row.updatedAt.getTime() !== where.updatedAt.getTime()) {
                            return { count: 0 };
                        }
                        Object.assign(row, data);
                        return { count: 1 };
                    }) as any,
                },
                $transaction: (async (ops: Promise<any>[]) => Promise.all(ops)) as any,
            },
        };

        const outcome = await scoreLeadsBatch(
            ["lead-1", "lead-2"],
            "B2B SaaS sales and engineering leaders",
            false,
            0.5,
            undefined,
            undefined,
            undefined,
            deps,
        );

        assert.ok(fetchCallCount >= 3, "Should have attempted initial, retry, and micro-batch calls");
        assert.equal(outcome.unscoredCount, 0, "No leads may remain unscored after micro-batch recovery");
        assert.deepEqual(outcome.unscoredLeadIds, []);
        assert.equal(outcome.diagnostics.heuristicFallbackCount, 2);
        assert.equal(outcome.diagnostics.persistedCount, 2);
        assert.ok(
            store.get("lead-1")?.qualificationReason?.startsWith("[HEURISTIC]"),
            "lead-1 must have persisted a [HEURISTIC] qualificationReason",
        );
        assert.ok(
            store.get("lead-2")?.qualificationReason?.startsWith("[HEURISTIC]"),
            "lead-2 must have persisted a [HEURISTIC] qualificationReason",
        );
    });

    it("2. ZERO-ROW OPTIMISTIC LOCK RECOVERY: recovers when updatedAt changed concurrently while lead is still unscored, and distinguishes concurrently-scored vs deleted vs DB error", async () => {
        const readTime = new Date("2026-11-18T10:00:00.000Z");
        const bumpedTime = new Date("2026-11-18T10:00:05.000Z");

        // Lead A: updatedAt was bumped by a non-scoring background write, still unscored -> should recover!
        const leadA = makeRichLead({ id: "lead-bumped", updatedAt: readTime });
        // Lead B: updatedAt was bumped because another scorer already scored it -> should adopt existing score!
        const leadB = makeRichLead({ id: "lead-concurrent", updatedAt: readTime });
        // Lead C: soft-deleted after initial read -> should be recorded as staleSkipped
        const leadC = makeRichLead({ id: "lead-deleted", updatedAt: readTime });

        const initialSnapshot = [
            { ...leadA },
            { ...leadB },
            { ...leadC },
        ];

        // Live DB state has bumped timestamps / concurrent changes
        const liveDb = new Map<string, FakeLeadRow>([
            ["lead-bumped", { ...leadA, updatedAt: bumpedTime }],
            [
                "lead-concurrent",
                {
                    ...leadB,
                    updatedAt: bumpedTime,
                    qualificationScore: 0.82,
                    recommendedAction: "HIGH_PRIORITY",
                },
            ],
            [
                "lead-deleted",
                {
                    ...leadC,
                    updatedAt: bumpedTime,
                    deletedAt: bumpedTime,
                },
            ],
        ]);

        const deps: LeadScoringDeps = {
            fetchScores: async (subset) =>
                subset.map((l) => ({
                    leadId: l.id,
                    qualificationReason: "Strong ICP fit",
                    breakdownScores: {
                        icpMatch: 85,
                        intentStrength: 80,
                        fundingSignals: 70,
                        hiringVelocity: 75,
                        techFit: 80,
                        recency: 80,
                    },
                    evidenceTriggers: ["Hiring AEs"],
                })),
            logJourneyEvent: async () => {},
            prismaClient: {
                lead: {
                    findMany: (async () => initialSnapshot) as any,
                    findUnique: (async ({ where }: any) => liveDb.get(where.id) ?? null) as any,
                    updateMany: (async ({ where, data }: any) => {
                        const row = liveDb.get(where.id);
                        if (!row || row.deletedAt !== null) return { count: 0 };
                        // Optimistic lock check fails when updatedAt was bumped
                        if (where.updatedAt && row.updatedAt.getTime() !== where.updatedAt.getTime()) {
                            return { count: 0 };
                        }
                        // Conditional unscored recovery check
                        if (Array.isArray(where.OR)) {
                            const isUnscored =
                                row.qualificationScore === null || row.recommendedAction === null;
                            if (!isUnscored) return { count: 0 };
                        }
                        Object.assign(row, data);
                        return { count: 1 };
                    }) as any,
                },
                $transaction: (async (ops: Promise<any>[]) => Promise.all(ops)) as any,
            },
        };

        const outcome = await scoreLeadsBatch(
            ["lead-bumped", "lead-concurrent", "lead-deleted"],
            "B2B SaaS sales leaders",
            false,
            0.5,
            undefined,
            undefined,
            undefined,
            deps,
        );

        // lead-bumped recovered and persisted its new score
        assert.equal(outcome.results["lead-bumped"], true);
        assert.ok((liveDb.get("lead-bumped")?.qualificationScore ?? 0) >= 0.5);
        assert.equal(outcome.diagnostics.staleRecoveredCount, 1);

        // lead-concurrent adopted the already-persisted score without being marked unscored
        assert.equal(outcome.results["lead-concurrent"], true);
        assert.equal(outcome.diagnostics.concurrentlyScoredCount, 1);

        // lead-deleted could not be updated because it was soft-deleted -> marked stale
        assert.deepEqual(outcome.staleLeadIds, ["lead-deleted"]);
        assert.deepEqual(outcome.unscoredLeadIds, ["lead-deleted"]);
        assert.equal(outcome.diagnostics.staleSkippedCount, 1);
    });

    it("3. THIN-LEAD PRE-FLIGHT VERIFICATION: recovers zero-row thin-lead updates and surfaces thin-lead DB write errors in unscoredLeadIds", async () => {
        const readTime = new Date("2026-11-18T10:00:00.000Z");
        const bumpedTime = new Date("2026-11-18T10:00:05.000Z");

        const thinRecoverable = makeThinLead({ id: "thin-recover", updatedAt: readTime });
        const thinDbError = makeThinLead({ id: "thin-db-err", updatedAt: readTime });

        const initialSnapshot = [{ ...thinRecoverable }, { ...thinDbError }];
        const liveDb = new Map<string, FakeLeadRow>([
            ["thin-recover", { ...thinRecoverable, updatedAt: bumpedTime }],
            ["thin-db-err", { ...thinDbError }],
        ]);

        const deps: LeadScoringDeps = {
            fetchScores: async () => [],
            logJourneyEvent: async () => {},
            prismaClient: {
                lead: {
                    findMany: (async () => initialSnapshot) as any,
                    findUnique: (async ({ where }: any) => liveDb.get(where.id) ?? null) as any,
                    updateMany: (async ({ where, data }: any) => {
                        if (where.id === "thin-db-err") {
                            throw new Error("Connection terminated unexpectedly");
                        }
                        const row = liveDb.get(where.id);
                        if (!row || row.deletedAt !== null) return { count: 0 };
                        if (where.updatedAt && row.updatedAt.getTime() !== where.updatedAt.getTime()) {
                            return { count: 0 };
                        }
                        Object.assign(row, data);
                        return { count: 1 };
                    }) as any,
                },
                $transaction: (async (ops: Promise<any>[]) => Promise.all(ops)) as any,
            },
        };

        const scoringMap = await runBatchLeadScoringAgent(
            ["thin-recover", "thin-db-err"],
            "B2B SaaS leaders",
            false,
            0.5,
            deps,
        );

        // thin-recover was recovered and marked false (DISQUALIFY)
        assert.equal(scoringMap["thin-recover"], false);
        assert.equal(liveDb.get("thin-recover")?.recommendedAction, "DISQUALIFY");

        // thin-db-err threw a DB error: must NOT be silently marked false in scoringMap,
        // and must be surfaced in unscoredLeadIds & dbErrorLeadIds!
        assert.equal(scoringMap["thin-db-err"], undefined);
        assert.deepEqual(scoringMap.dbErrorLeadIds, ["thin-db-err"]);
        assert.deepEqual(scoringMap.unscoredLeadIds, ["thin-db-err"]);
        assert.equal(scoringMap.unscoredCount, 1);
        assert.equal(scoringMap.diagnostics.thinDisqualifiedCount, 1);
        assert.equal(scoringMap.diagnostics.dbErrorCount, 1);

        // Non-enumerable metadata check: Object.entries only includes scored lead boolean entries
        assert.deepEqual(Object.entries(scoringMap), [["thin-recover", false]]);
    });
    it("4. COMPLETION TOOL NAME: scoring prompt and tool use the gemini.client `returnResult` sentinel", () => {
        assert.equal(SCORING_COMPLETION_TOOL_NAME, "returnResult");
        assert.ok(LEAD_SCORING_SYSTEM_PROMPT.includes("returnResult"));
        assert.ok(!LEAD_SCORING_SYSTEM_PROMPT.includes("returnBatchResult"));
    });

    it("5. JOURNEY EVENT DECOUPLING: journey-event failures never mark a persisted lead as unscored (transaction + per-lead fallback paths)", async () => {
        for (const forcePerLeadFallback of [false, true]) {
            const lead = makeRichLead({ id: `lead-journey-${forcePerLeadFallback}` });
            const store = new Map<string, FakeLeadRow>([[lead.id, { ...lead }]]);

            const deps: LeadScoringDeps = {
                fetchScores: async (subset) =>
                    subset.map((l) => ({
                        leadId: l.id,
                        qualificationReason: "Strong fit",
                        breakdownScores: {
                            icpMatch: 90,
                            intentStrength: 85,
                            fundingSignals: 70,
                            hiringVelocity: 80,
                            techFit: 80,
                            recency: 80,
                        },
                        evidenceTriggers: ["Hiring"],
                    })),
                logJourneyEvent: async () => {
                    throw new Error("journey table unavailable");
                },
                prismaClient: {
                    lead: {
                        findMany: (async () => [...store.values()]) as any,
                        findUnique: (async ({ where }: any) => store.get(where.id) ?? null) as any,
                        updateMany: (async ({ where, data }: any) => {
                            const row = store.get(where.id);
                            if (!row) return { count: 0 };
                            Object.assign(row, data);
                            return { count: 1 };
                        }) as any,
                    },
                    $transaction: (async (ops: Promise<any>[]) => {
                        if (forcePerLeadFallback) {
                            await Promise.allSettled(ops);
                            throw new Error("transaction aborted");
                        }
                        return Promise.all(ops);
                    }) as any,
                },
            };

            const outcome = await scoreLeadsBatch(
                [lead.id],
                "B2B SaaS leaders",
                false,
                0.5,
                undefined,
                undefined,
                undefined,
                deps,
            );

            assert.equal(outcome.results[lead.id], true, `path forceFallback=${forcePerLeadFallback}`);
            assert.deepEqual(outcome.unscoredLeadIds, []);
            assert.deepEqual(outcome.dbErrorLeadIds, []);
            assert.equal(outcome.diagnostics.dbErrorCount, 0);
            assert.equal(outcome.diagnostics.journeyEventFailureCount, 1);
            assert.ok(typeof store.get(lead.id)?.qualificationScore === "number");
        }
    });

    it("6. PRISMA LEAD SCHEMA CONTRACT: none of the three Lead update paths (AI score, heuristic fallback, thin-lead disqualification) send nonexistent column evidenceTriggers", async () => {
        const aiLead = makeRichLead({ id: "lead-schema-ai", title: "VP of Sales" });
        const heuristicLead = makeRichLead({ id: "lead-schema-heuristic", title: "CEO" });
        const thinLead = makeThinLead({ id: "lead-schema-thin" });

        const store = new Map<string, FakeLeadRow>([
            [aiLead.id, { ...aiLead }],
            [heuristicLead.id, { ...heuristicLead }],
            [thinLead.id, { ...thinLead }],
        ]);

        const ALLOWED_LEAD_SCORE_COLUMNS = new Set([
            "qualificationScore",
            "qualificationReason",
            "breakdownScores",
            "recommendedAction",
        ]);
        const capturedUpdates = new Map<string, Record<string, unknown>>();

        const deps: LeadScoringDeps = {
            // Return valid AI score ONLY for aiLead; omit heuristicLead across all attempts
            // so all three paths (thin-lead, AI score, heuristic fallback) execute in one run.
            fetchScores: async (subset) =>
                subset
                    .filter((l) => l.id === aiLead.id)
                    .map((l) => ({
                        leadId: l.id,
                        qualificationReason: "Strong Series B sales leadership fit",
                        breakdownScores: {
                            icpMatch: 90,
                            intentStrength: 85,
                            fundingSignals: 80,
                            hiringVelocity: 90,
                            techFit: 75,
                            recency: 85,
                        },
                        evidenceTriggers: ["Hiring 5 Enterprise AEs", "VP of Sales persona"],
                    })),
            logJourneyEvent: async () => {},
            prismaClient: {
                lead: {
                    findMany: (async () => [...store.values()]) as any,
                    findUnique: (async ({ where }: any) => store.get(where.id) ?? null) as any,
                    updateMany: (async ({ where, data }: any) => {
                        // Mirror real Prisma runtime validation: reject unknown Lead fields
                        for (const key of Object.keys(data)) {
                            if (!ALLOWED_LEAD_SCORE_COLUMNS.has(key)) {
                                throw new Error(`Unknown argument \`${key}\` on Lead.updateMany`);
                            }
                        }
                        assert.equal(
                            "evidenceTriggers" in data,
                            false,
                            `Lead.updateMany for ${where.id} must never include evidenceTriggers`,
                        );
                        capturedUpdates.set(where.id, { ...data });
                        const row = store.get(where.id);
                        if (!row || row.deletedAt !== null) return { count: 0 };
                        Object.assign(row, data);
                        return { count: 1 };
                    }) as any,
                },
                $transaction: (async (ops: Promise<any>[]) => Promise.all(ops)) as any,
            },
        };

        const outcome = await scoreLeadsBatch(
            [aiLead.id, heuristicLead.id, thinLead.id],
            "US B2B SaaS sales leaders",
            false,
            0.5,
            undefined,
            undefined,
            undefined,
            deps,
        );

        assert.equal(outcome.unscoredCount, 0);
        assert.equal(outcome.diagnostics.dbErrorCount, 0);
        assert.equal(outcome.diagnostics.aiScoredInitialCount, 1);
        assert.equal(outcome.diagnostics.heuristicFallbackCount, 1);
        assert.equal(outcome.diagnostics.thinDisqualifiedCount, 1);
        assert.equal(outcome.diagnostics.persistedCount, 3);

        // 1. AI path: evidence triggers preserved inside qualificationReason via buildReasonWithTriggers
        const aiPayload = capturedUpdates.get(aiLead.id)!;
        assert.ok(aiPayload, "AI lead must have been updated");
        assert.equal("evidenceTriggers" in aiPayload, false);
        assert.ok(
            String(aiPayload.qualificationReason).includes("Evidence: Hiring 5 Enterprise AEs"),
            "buildReasonWithTriggers output must be preserved in qualificationReason",
        );

        // 2. Heuristic path: [HEURISTIC] reason and breakdownScores persisted without top-level evidenceTriggers
        const heuristicPayload = capturedUpdates.get(heuristicLead.id)!;
        assert.ok(heuristicPayload, "Heuristic lead must have been updated");
        assert.equal("evidenceTriggers" in heuristicPayload, false);
        assert.ok(String(heuristicPayload.qualificationReason).startsWith("[HEURISTIC]"));

        // 3. Thin-lead path: DISQUALIFY persisted without top-level evidenceTriggers
        const thinPayload = capturedUpdates.get(thinLead.id)!;
        assert.ok(thinPayload, "Thin lead must have been updated");
        assert.equal("evidenceTriggers" in thinPayload, false);
        assert.equal(thinPayload.qualificationScore, 0);
        assert.equal(thinPayload.recommendedAction, "DISQUALIFY");
    });
});

after(async () => {
    await shutdownAll().catch(() => {});
    redis.disconnect();
});

