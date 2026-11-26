/**
 * End-to-end regression for the Nov-18 incident failure chain:
 *
 *   Gemini returns non-empty but unusable score batches (unrecognized lead IDs)
 *   -> initial, retry AND micro-batch attempts all yield nothing usable (no throw)
 *   -> heuristic recovery must still persist a score for every evaluable lead
 *   -> thin leads are persisted as DISQUALIFY
 *   -> journey-event logging failures must not affect persisted scores
 *   -> the batch must report zero unscored leads
 *   -> the qualifier stage must refuse to continue when any lead remains unscored
 *
 * Runs production `runQualifierStage` + `runBatchLeadScoringAgent` against an in-memory
 * fake of the Prisma lead/campaign tables (no real database or network is touched).
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { runBatchLeadScoringAgent, type LeadScoringDeps } from "./lead-scoring.agent";
import { runQualifierStage } from "./orchestration.graph";
import { shutdownAll } from "./worker-runtime";
import { redis } from "../../lib/ioredis";

const CAMPAIGN_ID = "camp-incident-34";
const RICH_COUNT = 33;
const THIN_ID = "lead-thin-00";
const READ_TIME = new Date("2026-11-18T10:00:00.000Z");

type Row = Record<string, any>;

function makeRichLead(i: number): Row {
    const n = String(i).padStart(2, "0");
    return {
        id: `lead-rich-${n}`,
        campaignId: CAMPAIGN_ID,
        firstName: `First${n}`,
        lastName: `Last${n}`,
        email: `person${n}@acme${n}.example.com`,
        title: "VP of Sales",
        companyName: `Acme ${n}`,
        website: `https://acme${n}.example.com`,
        linkedinUrl: `https://linkedin.com/in/person${n}`,
        qualificationScore: null,
        qualificationReason: null,
        recommendedAction: null,
        updatedAt: READ_TIME,
        deletedAt: null,
        signals: [
            { signalType: "HIRING_SIGNAL", value: "Hiring AEs", confidence: 0.9, explanation: "Growing" },
        ],
        company: { domain: `acme${n}.example.com`, signals: [] },
    };
}

function makeThinLead(): Row {
    return {
        id: THIN_ID,
        campaignId: CAMPAIGN_ID,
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
        updatedAt: READ_TIME,
        deletedAt: null,
        signals: [],
        company: null,
    };
}

/** Minimal in-memory Prisma fake supporting exactly the query shapes the scorer/qualifier issue. */
function createFakeDb(options: { failUpdateForLeadId?: string } = {}) {
    const rows = new Map<string, Row>();
    rows.set(THIN_ID, makeThinLead());
    for (let i = 1; i <= RICH_COUNT; i++) {
        const lead = makeRichLead(i);
        rows.set(lead.id, lead);
    }

    const matches = (row: Row, where: Row = {}): boolean => {
        if (where.id !== undefined) {
            if (typeof where.id === "string") {
                if (row.id !== where.id) return false;
            } else if (where.id?.in && !where.id.in.includes(row.id)) {
                return false;
            }
        }
        if (where.campaignId !== undefined && row.campaignId !== where.campaignId) return false;
        if ("deletedAt" in where && where.deletedAt === null && row.deletedAt !== null) return false;
        if (where.updatedAt && row.updatedAt.getTime() !== where.updatedAt.getTime()) return false;
        if (Array.isArray(where.OR)) {
            const anyMatch = where.OR.some((cond: Row) =>
                Object.entries(cond).every(([k, v]) => row[k] === v),
            );
            if (!anyMatch) return false;
        }
        return true;
    };

    const lead = {
        findMany: async ({ where }: any) => [...rows.values()].filter((r) => matches(r, where)),
        findUnique: async ({ where }: any) => rows.get(where.id) ?? null,
        count: async ({ where }: any) => [...rows.values()].filter((r) => matches(r, where)).length,
        updateMany: async ({ where, data }: any) => {
            if (options.failUpdateForLeadId && where.id === options.failUpdateForLeadId) {
                throw new Error("simulated database write failure");
            }
            const targets = [...rows.values()].filter((r) => matches(r, where));
            for (const t of targets) Object.assign(t, data);
            return { count: targets.length };
        },
    };

    const client = {
        lead,
        campaign: {
            findUnique: async () => ({
                icpDescription: "B2B SaaS sales leaders at Series A/B companies",
                qualificationThreshold: 0.5,
            }),
        },
        $transaction: async (ops: Promise<any>[]) => Promise.all(ops),
    };

    return { rows, client };
}

function buildScoringDeps(client: any, counters: { fetchCalls: number; journeyCalls: number }): LeadScoringDeps {
    return {
        // Non-empty but unusable: every entry references a hallucinated lead ID. Never throws.
        fetchScores: async () => {
            counters.fetchCalls++;
            return [
                {
                    leadId: "hallucinated-lead-id",
                    qualificationReason: "irrelevant",
                    breakdownScores: { icpMatch: 90 },
                },
            ];
        },
        // Journey-event logging is broken for the entire run.
        logJourneyEvent: async () => {
            counters.journeyCalls++;
            throw new Error("lead journey table unavailable");
        },
        prismaClient: client,
    };
}

describe("Incident regression — 34-lead failure chain (33 rich + 1 thin)", () => {
    it("recovers every lead via heuristics, disqualifies the thin lead, ignores journey failures, and the qualifier completes", async () => {
        const { rows, client } = createFakeDb();
        const counters = { fetchCalls: 0, journeyCalls: 0 };
        const deps = buildScoringDeps(client, counters);

        const result = await runQualifierStage(CAMPAIGN_ID, {
            prismaClient: client as any,
            scoreLeads: (ids, icp, force, threshold) =>
                runBatchLeadScoringAgent(ids, icp, force, threshold, deps),
        });

        // Gemini was exercised across initial + retry + micro-batch attempts (1 + 1 + ceil(33/2)=17).
        assert.equal(counters.fetchCalls, 1 + 1 + Math.ceil(RICH_COUNT / 2));

        // Heuristic recovery persisted a score for all 33 rich leads.
        for (let i = 1; i <= RICH_COUNT; i++) {
            const row = rows.get(`lead-rich-${String(i).padStart(2, "0")}`)!;
            assert.equal(typeof row.qualificationScore, "number", `${row.id} must have a persisted score`);
            assert.notEqual(row.recommendedAction, null, `${row.id} must have a recommendedAction`);
            assert.ok(
                String(row.qualificationReason).startsWith("[HEURISTIC]"),
                `${row.id} must be scored by heuristic fallback`,
            );
            assert.notEqual(row.recommendedAction, "DISQUALIFY", `${row.id} should qualify heuristically`);
        }

        // Thin lead persisted as DISQUALIFY.
        const thin = rows.get(THIN_ID)!;
        assert.equal(thin.recommendedAction, "DISQUALIFY");
        assert.equal(thin.qualificationScore, 0);

        // Journey logging failed for every persisted rich lead, without affecting scores.
        assert.equal(counters.journeyCalls, RICH_COUNT);
        assert.equal(result.diagnostics?.journeyEventFailureCount, RICH_COUNT);
        assert.equal(result.diagnostics?.dbErrorCount, 0);

        // No unscored leads remain anywhere.
        assert.equal(result.requestedCount, RICH_COUNT + 1);
        assert.equal(result.unscoredCount, 0);
        assert.equal(result.qualifiedCount, RICH_COUNT);
        assert.equal(result.disqualifiedCount, 1);
        assert.equal(result.diagnostics?.heuristicFallbackCount, RICH_COUNT);
        assert.equal(result.diagnostics?.thinDisqualifiedCount, 1);
        assert.equal(
            [...rows.values()].filter((r) => r.qualificationScore === null || r.recommendedAction === null).length,
            0,
        );
    });

    it("the batch scorer itself reports no unscored leads for the same chain", async () => {
        const { client } = createFakeDb();
        const counters = { fetchCalls: 0, journeyCalls: 0 };
        const map = await runBatchLeadScoringAgent(
            [THIN_ID, ...Array.from({ length: RICH_COUNT }, (_, i) => `lead-rich-${String(i + 1).padStart(2, "0")}`)],
            "B2B SaaS sales leaders",
            false,
            0.5,
            buildScoringDeps(client, counters),
        );

        assert.deepEqual(map.unscoredLeadIds, []);
        assert.equal(map.unscoredCount, 0);
        assert.equal(Object.keys(map).length, RICH_COUNT + 1);
    });

    it("the qualifier REFUSES to continue when a lead's score cannot be persisted", async () => {
        const failingId = "lead-rich-07";
        const { rows, client } = createFakeDb({ failUpdateForLeadId: failingId });
        const counters = { fetchCalls: 0, journeyCalls: 0 };
        const deps = buildScoringDeps(client, counters);

        await assert.rejects(
            () =>
                runQualifierStage(CAMPAIGN_ID, {
                    prismaClient: client as any,
                    scoreLeads: (ids, icp, force, threshold) =>
                        runBatchLeadScoringAgent(ids, icp, force, threshold, deps),
                }),
            /\[qualifier\] Failed to qualify 1 of 34 pre-existing leads/,
        );

        // The failing lead remains unscored; every other lead was still persisted.
        assert.equal(rows.get(failingId)!.qualificationScore, null);
        assert.equal(rows.get(THIN_ID)!.recommendedAction, "DISQUALIFY");
        const scored = [...rows.values()].filter((r) => typeof r.qualificationScore === "number").length;
        assert.equal(scored, RICH_COUNT); // 32 rich + 1 thin
    });
});

after(async () => {
    await shutdownAll().catch(() => {});
    redis.disconnect();
});

