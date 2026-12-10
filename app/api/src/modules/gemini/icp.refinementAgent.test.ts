import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import type { Prisma } from "@prisma/client";
import {
    runIcpRefinementAgent,
    type IcpRefinementDb,
    type IcpRefinementDeps,
} from "./icp.refinementAgent";
import { shutdownAll } from "./worker-runtime";
import { redis } from "../../lib/ioredis";

interface FakeCampaignState {
    id: string;
    name: string;
    icpDescription: string;
    targetIndustry: string | null;
    targetRegion: string | null;
    enrichmentData: Prisma.JsonValue | null;
}

function createFakeStore(
    initialCampaign: FakeCampaignState,
    statsOverrides: { contacted?: number; totalLeads?: number } = {},
) {
    const campaign = { ...initialCampaign };
    const stateStore: { approvalStatuses: Record<string, unknown> } = {
        approvalStatuses: {},
    };
    const rescoreCalls: string[] = [];
    const gatewayPrompts: string[] = [];
    let gatewayCallCount = 0;

    const prismaClient: IcpRefinementDb = {
        campaign: {
            findUnique: async () => ({ ...campaign }),
            update: async (args) => {
                const data = args.data as Record<string, unknown>;
                if (typeof data.icpDescription === "string") {
                    campaign.icpDescription = data.icpDescription;
                }
                if ("targetIndustry" in data) {
                    campaign.targetIndustry = (data.targetIndustry as string | null) ?? null;
                }
                if ("targetRegion" in data) {
                    campaign.targetRegion = (data.targetRegion as string | null) ?? null;
                }
                if ("enrichmentData" in data) {
                    campaign.enrichmentData = (data.enrichmentData as Prisma.JsonValue) ?? null;
                }
                return { ...campaign };
            },
        },
        lead: {
            count: async (args) => {
                const where = (args.where ?? {}) as Record<string, unknown>;
                if ("outreachMessages" in where) {
                    return statsOverrides.contacted ?? 0;
                }
                return statsOverrides.totalLeads ?? 10;
            },
        },
        outreachMessage: {
            count: async () => statsOverrides.contacted ?? 0,
        },
        reply: {
            count: async () => 0,
        },
        leadSignal: {
            groupBy: async () => [],
        },
        campaignStateStore: {
            findUnique: async () => ({
                approvalStatuses: stateStore.approvalStatuses as Prisma.JsonValue,
            }),
            upsert: async (args) => {
                stateStore.approvalStatuses =
                    (args.update.approvalStatuses as Record<string, unknown>) ?? {};
                return stateStore;
            },
        },
    };

    const makeDeps = (
        responder?: (
            callIndex: number,
            userPrompt: string,
        ) => {
            icpDescription: string;
            targetIndustry: string | null;
            targetRegion: string | null;
            refinementNotes: string;
        },
    ): IcpRefinementDeps => ({
        prismaClient,
        callGatewayFn: (async (params: { userPrompt: string }) => {
            gatewayCallCount++;
            gatewayPrompts.push(params.userPrompt);
            const payload = responder
                ? responder(gatewayCallCount, params.userPrompt)
                : {
                      icpDescription: `Refined ICP #${gatewayCallCount}`,
                      targetIndustry: "Computer Software",
                      targetRegion: "United States",
                      refinementNotes: `Refinement pass #${gatewayCallCount}`,
                  };
            return {
                payload,
                traceId: `trace-${gatewayCallCount}`,
                model: "gemini-2.5-flash",
                latencyMs: 12,
            };
        }) as unknown as NonNullable<IcpRefinementDeps["callGatewayFn"]>,
        enqueueRescoreFn: async (id: string) => {
            rescoreCalls.push(id);
            return id;
        },
    });

    return {
        campaign,
        stateStore,
        rescoreCalls,
        gatewayPrompts,
        getGatewayCallCount: () => gatewayCallCount,
        makeDeps,
    };
}

describe("Production icp.refinementAgent — baseline preservation & zero-outreach cache", () => {
    it("1. Stores icpBaseline on first run while preserving existing enrichmentData keys, then hits cache on unchanged zero-outreach rerun", async () => {
        const harness = createFakeStore({
            id: "camp-1",
            name: "SaaS Outbound",
            icpDescription: "Series A B2B SaaS VP of Sales",
            targetIndustry: null,
            targetRegion: null,
            enrichmentData: {
                clientUrls: ["https://example.com"],
                competitorTechUids: ["hubspot"],
            },
        });

        const deps = harness.makeDeps(() => ({
            icpDescription: "VP Sales at 25-200 person Series A B2B SaaS firms",
            targetIndustry: "Computer Software",
            targetRegion: "North America",
            refinementNotes: "Sharpened titles and headcount.",
        }));

        const first = await runIcpRefinementAgent("camp-1", deps);
        assert.equal(first.icpDescription, "VP Sales at 25-200 person Series A B2B SaaS firms");
        assert.equal(first.targetIndustry, "Computer Software");
        assert.equal(first.targetRegion, "North America");
        assert.equal(harness.getGatewayCallCount(), 1);
        assert.deepEqual(harness.rescoreCalls, ["camp-1"]);

        const enrichment = harness.campaign.enrichmentData as Record<string, unknown>;
        assert.deepEqual(enrichment.clientUrls, ["https://example.com"]);
        assert.deepEqual(enrichment.competitorTechUids, ["hubspot"]);
        assert.deepEqual(enrichment.icpBaseline, {
            original: "Series A B2B SaaS VP of Sales",
            refined: "VP Sales at 25-200 person Series A B2B SaaS firms",
            industry: "Computer Software",
            region: "North America",
            notes: "Sharpened titles and headcount.",
        });

        // Second run with contacted === 0 and unchanged inputs should hit cache with zero LLM/rescore calls.
        const second = await runIcpRefinementAgent("camp-1", deps);
        assert.equal(harness.getGatewayCallCount(), 1);
        assert.deepEqual(harness.rescoreCalls, ["camp-1"]);
        assert.deepEqual(second, first);
    });

    it("2. Detects manual user edit to icpDescription and resets baseline original", async () => {
        const harness = createFakeStore({
            id: "camp-2",
            name: "Fintech",
            icpDescription: "CFOs at Series B Fintech startups in the UK",
            targetIndustry: "Financial Services",
            targetRegion: "United Kingdom",
            enrichmentData: {
                icpBaseline: {
                    original: "SaaS founders",
                    refined: "B2B SaaS founders in US",
                    industry: "Financial Services",
                    region: "United Kingdom",
                    notes: "Old refinement",
                },
            },
        });

        const deps = harness.makeDeps(() => ({
            icpDescription: "UK Series B Fintech CFOs managing 50-250 employees",
            targetIndustry: "Financial Services",
            targetRegion: "United Kingdom",
            refinementNotes: "Re-anchored to user edit.",
        }));

        const result = await runIcpRefinementAgent("camp-2", deps);
        assert.equal(harness.getGatewayCallCount(), 1);
        assert.match(harness.gatewayPrompts[0], /CFOs at Series B Fintech startups in the UK/);
        assert.equal(result.icpDescription, "UK Series B Fintech CFOs managing 50-250 employees");

        const savedBaseline = (harness.campaign.enrichmentData as Record<string, unknown>)
            .icpBaseline as Record<string, unknown>;
        assert.equal(savedBaseline.original, "CFOs at Series B Fintech startups in the UK");
        assert.equal(
            savedBaseline.refined,
            "UK Series B Fintech CFOs managing 50-250 employees",
        );
    });

    it("3. Invalidates cache when industry or region filter changes, while preserving original ICP baseline", async () => {
        const harness = createFakeStore({
            id: "camp-3",
            name: "Filter Update",
            icpDescription: "AI-refined long text from pass 1",
            targetIndustry: "Marketing and Advertising",
            targetRegion: "United States",
            enrichmentData: {
                icpBaseline: {
                    original: "Growth leads at PLG companies",
                    refined: "AI-refined long text from pass 1",
                    industry: "Computer Software",
                    region: "United States",
                    notes: "Pass 1",
                },
            },
        });

        const deps = harness.makeDeps(() => ({
            icpDescription: "AI-refined text anchored to marketing filter",
            targetIndustry: "Marketing and Advertising",
            targetRegion: null,
            refinementNotes: "Updated for new industry filter.",
        }));

        const result = await runIcpRefinementAgent("camp-3", deps);
        assert.equal(harness.getGatewayCallCount(), 1);
        assert.match(harness.gatewayPrompts[0], /Growth leads at PLG companies/);
        assert.doesNotMatch(harness.gatewayPrompts[0], /AI-refined long text from pass 1/);
        assert.equal(result.targetIndustry, "Marketing and Advertising");
        assert.equal(result.targetRegion, "United States");

        const savedBaseline = (harness.campaign.enrichmentData as Record<string, unknown>)
            .icpBaseline as Record<string, unknown>;
        assert.equal(savedBaseline.original, "Growth leads at PLG companies");
        assert.equal(savedBaseline.industry, "Marketing and Advertising");
        assert.equal(savedBaseline.region, "United States");
    });

    it("4. Bypasses cache when outreach exists (contacted > 0) and anchors prompt on original user ICP", async () => {
        const harness = createFakeStore(
            {
                id: "camp-4",
                name: "Auto Refine",
                icpDescription: "AI-refined pass 1 description",
                targetIndustry: "Computer Software",
                targetRegion: "United States",
                enrichmentData: {
                    icpBaseline: {
                        original: "Original user ICP brief",
                        refined: "AI-refined pass 1 description",
                        industry: "Computer Software",
                        region: "United States",
                        notes: "Pass 1",
                    },
                },
            },
            { contacted: 120, totalLeads: 150 },
        );

        const deps = harness.makeDeps(() => ({
            icpDescription: "AI-refined pass 2 with reply insights",
            targetIndustry: "Computer Software",
            targetRegion: "United States",
            refinementNotes: "Refined with 120 contacted leads.",
        }));

        const result = await runIcpRefinementAgent("camp-4", deps);
        assert.equal(harness.getGatewayCallCount(), 1);
        assert.match(harness.gatewayPrompts[0], /Original user ICP brief/);
        assert.doesNotMatch(harness.gatewayPrompts[0], /AI-refined pass 1 description/);
        assert.match(harness.gatewayPrompts[0], /Contacted: 120/);
        assert.equal(result.icpDescription, "AI-refined pass 2 with reply insights");

        const savedBaseline = (harness.campaign.enrichmentData as Record<string, unknown>)
            .icpBaseline as Record<string, unknown>;
        assert.equal(savedBaseline.original, "Original user ICP brief");
        assert.equal(savedBaseline.refined, "AI-refined pass 2 with reply insights");
    });

    it("5. Preserves concurrent enrichmentData writes made during the LLM call and tolerates malformed baseline JSON", async () => {
        const harness = createFakeStore({
            id: "camp-5",
            name: "Concurrency Safety",
            icpDescription: "B2B SaaS engineering managers",
            targetIndustry: null,
            targetRegion: null,
            enrichmentData: {
                icpBaseline: { unexpected: true },
            },
        });

        const baseDeps = harness.makeDeps(() => ({
            icpDescription: "Engineering managers at 50-500 employee SaaS companies",
            targetIndustry: null,
            targetRegion: "Canada",
            refinementNotes: "Added Canada filter.",
        }));

        const deps: IcpRefinementDeps = {
            ...baseDeps,
            callGatewayFn: (async (params: { userPrompt: string }) => {
                // Simulate lookalike.service writing clientUrls while Gemini request is in-flight
                harness.campaign.enrichmentData = {
                    ...(harness.campaign.enrichmentData as Record<string, unknown>),
                    clientUrls: ["https://concurrent-client.io"],
                };
                return baseDeps.callGatewayFn!(params as never);
            }) as unknown as NonNullable<IcpRefinementDeps["callGatewayFn"]>,
        };

        await runIcpRefinementAgent("camp-5", deps);
        assert.match(harness.gatewayPrompts[0], /B2B SaaS engineering managers/);

        const finalEnrichment = harness.campaign.enrichmentData as Record<string, unknown>;
        assert.deepEqual(finalEnrichment.clientUrls, ["https://concurrent-client.io"]);
        assert.deepEqual(finalEnrichment.icpBaseline, {
            original: "B2B SaaS engineering managers",
            refined: "Engineering managers at 50-500 employee SaaS companies",
            industry: null,
            region: "Canada",
            notes: "Added Canada filter.",
        });
    });

    it("6. Keeps existing campaign ICP and baseline untouched when Gemini returns an empty icpDescription", async () => {
        const harness = createFakeStore({
            id: "camp-6",
            name: "Invalid Output Guard",
            icpDescription: "Original valid ICP",
            targetIndustry: "Internet",
            targetRegion: "US",
            enrichmentData: { existingKey: "keep-me" },
        });

        const deps = harness.makeDeps(() => ({
            icpDescription: "   ",
            targetIndustry: null,
            targetRegion: null,
            refinementNotes: "Empty output.",
        }));

        const result = await runIcpRefinementAgent("camp-6", deps);
        assert.equal(result.icpDescription, "Original valid ICP");
        assert.equal(harness.campaign.icpDescription, "Original valid ICP");
        assert.deepEqual(harness.campaign.enrichmentData, { existingKey: "keep-me" });
        assert.deepEqual(harness.rescoreCalls, []);
    });
});

after(async () => {
    await shutdownAll().catch(() => {});
    redis.disconnect();
});

