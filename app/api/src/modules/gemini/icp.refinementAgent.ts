import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { z } from "zod";
import { callGateway } from "../../lib/llm-gateway";
import { MODELS } from "./gemini.client";
import { logger } from "../../lib/logger";
import { leadScoringQueue } from "./campaign.queue";

const APOLLO_INDUSTRY_TAXONOMY = new Set([
    "Accounting", "Airlines/Aviation", "Alternative Dispute Resolution",
    "Alternative Medicine", "Animation", "Apparel & Fashion",
    "Architecture & Planning", "Arts and Crafts", "Automotive",
    "Aviation & Aerospace", "Banking", "Biotechnology",
    "Broadcast Media", "Building Materials", "Business Supplies and Equipment",
    "Capital Markets", "Chemicals", "Civic & Social Organization",
    "Civil Engineering", "Commercial Real Estate", "Computer & Network Security",
    "Computer Games", "Computer Hardware", "Computer Networking",
    "Computer Software", "Construction", "Consumer Electronics",
    "Consumer Goods", "Consumer Services", "Cosmetics",
    "Dairy", "Defense & Space", "Design",
    "E-Learning", "Education Management", "Electrical/Electronic Manufacturing",
    "Entertainment", "Environmental Services", "Events Services",
    "Executive Office", "Facilities Services", "Farming",
    "Financial Services", "Fine Art", "Fishery",
    "Food & Beverages", "Food Production", "Fund-Raising",
    "Furniture", "Gambling & Casinos", "Glass, Ceramics & Concrete",
    "Government Administration", "Government Relations", "Graphic Design",
    "Health, Wellness and Fitness", "Higher Education", "Hospital & Health Care",
    "Hospitality", "Human Resources", "Import and Export",
    "Individual & Family Services", "Industrial Automation", "Information Services",
    "Information Technology and Services", "Insurance", "International Affairs",
    "International Trade and Development", "Internet", "Investment Banking",
    "Investment Management", "Judiciary", "Law Enforcement",
    "Law Practice", "Legal Services", "Legislative Office",
    "Leisure, Travel & Tourism", "Libraries", "Logistics and Supply Chain",
    "Luxury Goods & Jewelry", "Machinery", "Management Consulting",
    "Maritime", "Market Research", "Marketing and Advertising",
    "Mechanical or Industrial Engineering", "Media Production", "Medical Devices",
    "Medical Practice", "Mental Health Care", "Military",
    "Mining & Metals", "Motion Pictures and Film", "Museums and Institutions",
    "Music", "Nanotechnology", "Newspapers",
    "Non-profit Organization Management", "Oil & Energy", "Online Media",
    "Outsourcing/Offshoring", "Package/Freight Delivery", "Packaging and Containers",
    "Paper & Forest Products", "Performing Arts", "Pharmaceuticals",
    "Philanthropy", "Photography", "Plastics",
    "Political Organization", "Primary/Secondary Education", "Printing",
    "Professional Training & Coaching", "Program Development", "Public Policy",
    "Public Relations and Communications", "Public Safety", "Publishing",
    "Railroad Manufacture", "Ranching", "Real Estate",
    "Recreational Facilities and Services", "Religious Institutions", "Renewables & Environment",
    "Research", "Restaurants", "Retail",
    "Security and Investigations", "Semiconductors", "Shipbuilding",
    "Sporting Goods", "Sports", "Staffing and Recruiting",
    "Supermarkets", "Telecommunications", "Textiles",
    "Think Tanks", "Tobacco", "Translation and Localization",
    "Transportation/Trucking/Railroad", "Utilities", "Venture Capital & Private Equity",
    "Veterinary", "Warehousing", "Wholesale",
    "Wine and Spirits", "Wireless", "Writing and Editing",
]);

const AUTO_REFINE_COOLDOWN_HOURS = 168;

export interface RefinedICP {
    icpDescription: string;
    targetIndustry: string | null;
    targetRegion: string | null;
    refinementNotes: string;
}

interface IcpBaseline {
    original: string;
    refined: string;
    industry: string | null;
    region: string | null;
    notes: string;
}

export interface IcpRefinementDb {
    campaign: {
        findUnique: (args: Prisma.CampaignFindUniqueArgs) => Promise<{
            id?: string;
            name?: string;
            icpDescription?: string;
            targetIndustry?: string | null;
            targetRegion?: string | null;
            enrichmentData?: Prisma.JsonValue | null;
        } | null>;
        update: (args: Prisma.CampaignUpdateArgs) => Promise<unknown>;
    };
    lead: {
        count: (args: Prisma.LeadCountArgs) => Promise<number>;
    };
    outreachMessage: {
        count: (args: Prisma.OutreachMessageCountArgs) => Promise<number>;
    };
    reply: {
        count: (args: Prisma.ReplyCountArgs) => Promise<number>;
    };
    leadSignal: {
        groupBy: (args: {
            by: ["signalType"];
            where: Record<string, unknown>;
            _count: { id: true };
            orderBy: { _count: { id: "desc" } };
            take: number;
        }) => Promise<Array<{ signalType: string }>>;
    };
    campaignStateStore: {
        findUnique: (args: Prisma.CampaignStateStoreFindUniqueArgs) => Promise<{
            approvalStatuses?: Prisma.JsonValue | null;
        } | null>;
        upsert: (args: Prisma.CampaignStateStoreUpsertArgs) => Promise<unknown>;
    };
    $transaction?: <T>(
        fn: (tx: {
            campaign: IcpRefinementDb["campaign"];
        }) => Promise<T>,
    ) => Promise<T>;
}

export interface IcpRefinementDeps {
    prismaClient?: IcpRefinementDb;
    callGatewayFn?: typeof callGateway;
    enqueueRescoreFn?: (campaignId: string) => Promise<unknown>;
}

interface CampaignPerformanceStats {
    totalLeads: number;
    contacted: number;
    openRate: number | null;
    replyRate: number | null;
    positiveReplyRate: number | null;
    topSignalTypes: string[];
}

function asJsonRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}

function normalizeOptionalFilter(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

function parseIcpBaseline(enrichment: Record<string, unknown>): IcpBaseline | null {
    const raw = enrichment.icpBaseline;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    if (
        typeof obj.original !== "string" ||
        typeof obj.refined !== "string" ||
        obj.original.trim().length === 0 ||
        obj.refined.trim().length === 0
    ) {
        return null;
    }
    return {
        original: obj.original,
        refined: obj.refined,
        industry: normalizeOptionalFilter(obj.industry),
        region: normalizeOptionalFilter(obj.region),
        notes: typeof obj.notes === "string" ? obj.notes : "",
    };
}

async function getCampaignPerformance(
    campaignId: string,
    db: IcpRefinementDb = prisma as unknown as IcpRefinementDb,
): Promise<CampaignPerformanceStats> {
    const scoredLeadFilter = {
        campaignId,
        deletedAt: null,
        OR: [
            { recommendedAction: null },
            { recommendedAction: { not: "DISQUALIFY" as const } },
        ],
    };

    const [totalLeads, contacted, sent, opened, replied, positiveReplies, topSignals] =
        await Promise.all([
            db.lead.count({ where: scoredLeadFilter }),
            db.lead.count({
                where: {
                    ...scoredLeadFilter,
                    outreachMessages: {
                        some: {
                            deliveryState: { in: ["SENT", "DELIVERED", "OPENED", "REPLIED"] },
                        },
                    },
                },
            }),
            db.outreachMessage.count({
                where: {
                    lead: scoredLeadFilter,
                    deliveryState: { in: ["SENT", "DELIVERED", "OPENED", "REPLIED"] },
                },
            }),
            db.outreachMessage.count({
                where: {
                    lead: scoredLeadFilter,
                    deliveryState: { in: ["OPENED", "REPLIED"] },
                },
            }),
            db.outreachMessage.count({
                where: { lead: scoredLeadFilter, deliveryState: "REPLIED" },
            }),
            db.reply.count({
                where: {
                    lead: scoredLeadFilter,
                    intent: { in: ["POSITIVE", "MEETING_REQUEST"] },
                    deletedAt: null,
                },
            }),
            db.leadSignal.groupBy({
                by: ["signalType"],
                where: { lead: scoredLeadFilter },
                _count: { id: true },
                orderBy: { _count: { id: "desc" } },
                take: 5,
            }),
        ]);

    return {
        totalLeads,
        contacted,
        openRate: sent > 0 ? opened / sent : null,
        replyRate: sent > 0 ? replied / sent : null,
        positiveReplyRate: replied > 0 ? positiveReplies / replied : null,
        topSignalTypes: topSignals.map((s) => s.signalType),
    };
}

export async function runIcpRefinementAgent(
    campaignId: string,
    deps: IcpRefinementDeps = {},
): Promise<RefinedICP> {
    const db = deps.prismaClient ?? (prisma as unknown as IcpRefinementDb);
    const runGateway = deps.callGatewayFn ?? callGateway;
    const enqueueRescore =
        deps.enqueueRescoreFn ??
        ((id: string) =>
            leadScoringQueue.add(
                "rescore-after-icp-refinement",
                { campaignId: id, pipelineStageFilter: "PROSPECT" },
                {
                    jobId: `rescore-icp-${id}`,
                    attempts: 2,
                    backoff: { type: "fixed", delay: 30_000 },
                    removeOnComplete: { age: 3600 },
                    removeOnFail: { age: 3600 },
                },
            ));

    const campaign = await db.campaign.findUnique({
        where: { id: campaignId },
        select: {
            id: true,
            name: true,
            icpDescription: true,
            targetIndustry: true,
            targetRegion: true,
            enrichmentData: true,
        },
    });

    if (!campaign) throw new Error("Campaign not found");

    const previousIcp = campaign.icpDescription ?? "";

    logger.info({ campaignId }, "[icp-refinement.agent] Starting ICP refinement");

    const stats = await getCampaignPerformance(campaignId, db);

    // Preserve the user's original ICP across refinements and short-circuit repeats before outreach begins.
    const existingEnrichment = asJsonRecord(campaign.enrichmentData);
    const storedBaseline = parseIcpBaseline(existingEnrichment);
    const currentIcp = previousIcp.trim();
    const currentIndustry = normalizeOptionalFilter(campaign.targetIndustry);
    const currentRegion = normalizeOptionalFilter(campaign.targetRegion);
    const userEdited = !storedBaseline || storedBaseline.refined.trim() !== currentIcp;
    const baselineIcp = storedBaseline && !userEdited ? storedBaseline.original : currentIcp;

    if (
        storedBaseline &&
        !userEdited &&
        stats.contacted === 0 &&
        storedBaseline.industry === currentIndustry &&
        storedBaseline.region === currentRegion
    ) {
        logger.info(
            { campaignId },
            "[icp-refinement.agent] Inputs unchanged and no outreach data - reusing cached refinement (no LLM call)",
        );
        return {
            icpDescription: storedBaseline.refined,
            targetIndustry: storedBaseline.industry,
            targetRegion: storedBaseline.region,
            refinementNotes: storedBaseline.notes || "ICP unchanged - reused cached refinement.",
        };
    }

    const hasPerformanceData = stats.contacted > 0;

    const performanceBlock = hasPerformanceData
        ? `Campaign performance so far:
- Total leads: ${stats.totalLeads}
- Contacted: ${stats.contacted}
- Open rate: ${stats.openRate !== null ? (stats.openRate * 100).toFixed(1) + "%" : "N/A"}
- Reply rate: ${stats.replyRate !== null ? (stats.replyRate * 100).toFixed(1) + "%" : "N/A"}
- Positive reply rate: ${stats.positiveReplyRate !== null ? (stats.positiveReplyRate * 100).toFixed(1) + "%" : "N/A"}
- Most common qualifying signal types: ${stats.topSignalTypes.length > 0 ? stats.topSignalTypes.join(", ") : "none yet"}

Use this data to sharpen the ICP using the observed outreach performance and the most common qualifying lead signals. Preserve the original target market while making the ICP more actionable.`
        : `No outreach data yet — sharpen the ICP description linguistically without data-driven narrowing.`;

    const proposal = await runGateway<{
        icpDescription: string;
        targetIndustry: string | null;
        targetRegion: string | null;
        refinementNotes: string;
    }>({
        agentName: "icp-refinement.refiner",
        model: MODELS.RESEARCH,
        systemPrompt: `You are a senior B2B go-to-market strategist. Your job is to take a vague ICP description and rewrite it into a sharply defined, actionable targeting brief that will produce better lead qualification and email personalization downstream.

A strong ICP description includes:
- Specific job titles (not just "decision makers")
- Company size range (employees or revenue)
- Industry verticals with enough specificity to filter Apollo
- Key pain points or triggers that make a company ready to buy
- What success looks like for the prospect

Return ONLY a JSON object:
{
  "icpDescription": string,
  "targetIndustry": string | null — single best Apollo industry tag; null means intentionally clear the industry filter,
  "targetRegion": string | null — refined region string; null means leave the existing region unchanged,
  "refinementNotes": string
}`,
        userPrompt: `Campaign: ${campaign.name ?? ""}

Original ICP description:
${baselineIcp}

Current industry filter: ${campaign.targetIndustry ?? "not set"}
Current region filter: ${campaign.targetRegion ?? "not set"}

${performanceBlock}

Rewrite the ICP to be more specific and actionable. Preserve the user's intent — only sharpen, never change the target market.`,
        responseMode: "structured",
        outputSchema: z.object({
            icpDescription: z.string(),
            targetIndustry: z.string().nullable(),
            targetRegion: z.string().nullable(),
            refinementNotes: z.string(),
        }),
        metadata: { campaignId },
        temperature: 0.3,
    });

    const refined: RefinedICP = proposal.payload;

    const validDescription =
        typeof refined.icpDescription === "string" && refined.icpDescription.trim().length > 0
            ? refined.icpDescription.trim()
            : null;

    const refinementNotes =
        typeof refined.refinementNotes === "string" && refined.refinementNotes.trim().length > 0
            ? refined.refinementNotes.trim()
            : "ICP refined.";

    if (!validDescription) {
        logger.warn(
            { campaignId, raw: refined.icpDescription },
            "[icp-refinement.agent] Gemini returned invalid icpDescription — keeping original",
        );
        return {
            ...refined,
            refinementNotes,
            icpDescription: previousIcp,
        };
    }

    const icpChanged = validDescription.trim() !== previousIcp.trim();

    const existingState = await db.campaignStateStore.findUnique({
        where: { campaignId },
        select: { approvalStatuses: true },
    }).catch(() => null);

    const existingApprovalStatuses =
        (existingState?.approvalStatuses as Record<string, unknown>) ?? {};

    const nextApprovalStatuses = {
        ...existingApprovalStatuses,
        icpRefinement: {
            previousIcp,
            refinedIcp: validDescription,
            notes: refinementNotes,
            refinedAt: new Date().toISOString(),
        },
    };

    const rawIndustry =
        typeof refined.targetIndustry === "string" ? refined.targetIndustry.trim() : null;

    const resolvedIndustry = rawIndustry
        ? APOLLO_INDUSTRY_TAXONOMY.has(rawIndustry)
            ? rawIndustry
            : (Array.from(APOLLO_INDUSTRY_TAXONOMY).find(
                  (tag) => tag.toLowerCase() === rawIndustry.toLowerCase()
              ) ?? null)
        : refined.targetIndustry === null
        ? null
        : undefined;

    if (rawIndustry && resolvedIndustry === null) {
        logger.warn(
            { campaignId, rawIndustry },
            "[icp-refinement.agent] LLM returned unrecognised industry tag — preserving existing value"
        );
    }

    const targetIndustryUpdate =
        resolvedIndustry !== undefined
            ? { targetIndustry: resolvedIndustry }
            : {};

    const targetRegionUpdate =
        typeof refined.targetRegion === "string" && refined.targetRegion.trim().length > 0
            ? { targetRegion: refined.targetRegion.trim() }
            : {};

    const applyUpdate = async (
        campaignRepo: IcpRefinementDb["campaign"],
    ): Promise<{ appliedIndustry: string | null; appliedRegion: string | null }> => {
        // Re-read enrichmentData inside the write transaction so concurrent updates
        // to sibling keys (e.g. clientUrls) during the LLM call are preserved.
        const latestCampaign = await campaignRepo.findUnique({
            where: { id: campaignId },
            select: {
                targetIndustry: true,
                targetRegion: true,
                enrichmentData: true,
            },
        });
        const latestEnrichment = asJsonRecord(latestCampaign?.enrichmentData ?? existingEnrichment);
        const appliedIndustry =
            "targetIndustry" in targetIndustryUpdate
                ? normalizeOptionalFilter(targetIndustryUpdate.targetIndustry)
                : normalizeOptionalFilter(latestCampaign?.targetIndustry ?? currentIndustry);
        const appliedRegion =
            "targetRegion" in targetRegionUpdate
                ? normalizeOptionalFilter(targetRegionUpdate.targetRegion)
                : normalizeOptionalFilter(latestCampaign?.targetRegion ?? currentRegion);

        const nextBaseline: IcpBaseline = {
            original: baselineIcp,
            refined: validDescription,
            industry: appliedIndustry,
            region: appliedRegion,
            notes: refinementNotes,
        };

        await campaignRepo.update({
            where: { id: campaignId },
            data: {
                icpDescription: validDescription,
                ...targetIndustryUpdate,
                ...targetRegionUpdate,
                enrichmentData: JSON.parse(
                    JSON.stringify({
                        ...latestEnrichment,
                        icpBaseline: nextBaseline,
                    }),
                ) as Prisma.InputJsonValue,
            },
        });

        return { appliedIndustry, appliedRegion };
    };

    const { appliedIndustry, appliedRegion } = db.$transaction
        ? await db.$transaction(async (tx) => applyUpdate(tx.campaign))
        : await applyUpdate(db.campaign);

    let attempts = 0;
    while (attempts < 5) {
        try {
            await db.campaignStateStore.upsert({
                where: { campaignId },
                create: {
                    campaignId,
                    currentNode: "icp-refined",
                    regenAttemptsCount: 0,
                    approvalStatuses: nextApprovalStatuses as Prisma.InputJsonValue,
                },
                update: {
                    approvalStatuses: nextApprovalStatuses as Prisma.InputJsonValue,
                },
            });
            break;
        } catch {
            attempts++;
            const delay = Math.floor(Math.random() * 200) + attempts * 100;
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    }

    if (icpChanged) {
        await enqueueRescore(campaignId);

        logger.info(
            { campaignId, notes: refinementNotes },
            "[icp-refinement.agent] ICP changed — PROSPECT rescore job queued",
        );
    }

    logger.info(
        { campaignId, notes: refinementNotes, hasPerformanceData, icpChanged },
        "[icp-refinement.agent] ICP refined and saved",
    );

    return {
        icpDescription: validDescription,
        targetIndustry: appliedIndustry,
        targetRegion: appliedRegion,
        refinementNotes,
    };
}

const AUTO_REFINE_MIN_SENDS = 100;
const AUTO_REFINE_POSITIVE_REPLY_THRESHOLD = 0.03;

export async function shouldAutoRefineIcp(campaignId: string): Promise<boolean> {
    const stats = await getCampaignPerformance(campaignId);
    if (stats.contacted < AUTO_REFINE_MIN_SENDS) return false;
    if (stats.positiveReplyRate === null) return false;
    return stats.positiveReplyRate < AUTO_REFINE_POSITIVE_REPLY_THRESHOLD;
}

export async function triggerAutoIcpRefinement(campaignId: string): Promise<RefinedICP | null> {
    const needsRefinement = await shouldAutoRefineIcp(campaignId);
    if (!needsRefinement) return null;

    const stateStore = await prisma.campaignStateStore.findUnique({
        where: { campaignId },
        select: { approvalStatuses: true },
    });
    const approvals = (stateStore?.approvalStatuses as Record<string, unknown>) ?? {};
    const lastRefinement = approvals.icpRefinement as { refinedAt?: string } | undefined;
    if (lastRefinement?.refinedAt) {
        const lastRefinedAt = new Date(lastRefinement.refinedAt);
        const hoursSinceLastRefinement = (Date.now() - lastRefinedAt.getTime()) / (1000 * 60 * 60);
        if (hoursSinceLastRefinement < AUTO_REFINE_COOLDOWN_HOURS) return null;
    }

    logger.info({ campaignId }, "[icp-refinement.agent] Auto-triggering ICP refinement — positive reply rate below 3%");
    return runIcpRefinementAgent(campaignId);
}