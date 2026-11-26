import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { runIcpRefinementAgent, RefinedICP } from "./icp.refinementAgent";
import { runProspectResearchAgent } from "./gemini.agent";
import { runGenerateAgent } from "./generate.agent";
import { runReviewAgent, ReviewSummary, RejectionReason } from "./review.agent";
import { runSendAgent } from "./send.agent";
import { hasConfiguredEmailMailbox } from "../../lib/send/campaign-mailbox-pool";
import { logger } from "../../lib/logger";
import { redis } from "../../lib/ioredis";
import { randomUUID } from "crypto";
import type { ResumePoint } from "./orchestration.types";
import { runBatchLeadScoringAgent, type BatchLeadScoringMap } from "./lead-scoring.agent";

const ICP_TIMEOUT_MS = 3 * 60_000;
const QUALIFY_TIMEOUT_MS = 10 * 60_000;
const RESEARCH_TIMEOUT_MS = 20 * 60_000;
const GENERATE_TIMEOUT_MS = 18 * 60_000;
const REVIEW_TIMEOUT_MS = 12 * 60_000;
const SEND_TIMEOUT_MS = 8 * 60_000;
const PIPELINE_LOCK_TTL_MS = 15 * 60_000;
const PIPELINE_LOCK_HEARTBEAT_MS = 5 * 60_000;

const LOCK_RELEASE_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

async function withTimeout<T>(
    factory: () => Promise<T>,
    ms: number,
    signal?: AbortSignal,
): Promise<T> {
    if (signal?.aborted) throw new Error("Pipeline aborted");

    let timer: ReturnType<typeof setTimeout> | undefined;
    let abortHandler: (() => void) | undefined;

    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Agent timed out after ${ms}ms`)), ms);
        if (signal) {
            abortHandler = () => {
                clearTimeout(timer);
                reject(new Error("Pipeline aborted"));
            };
            signal.addEventListener("abort", abortHandler, { once: true });
        }
    });

    try {
        return await Promise.race([factory(), timeout]);
    } finally {
        clearTimeout(timer);
        if (signal && abortHandler) {
            signal.removeEventListener("abort", abortHandler);
        }
    }
}

async function finalizeGenerationFailures(campaignId: string): Promise<number> {
    const { count } = await prisma.outreachMessage.updateMany({
        where: {
            lead: { campaignId },
            approvalStatus: "PENDING",
            deliveryState: "DRAFT",
            OR: [{ spamRiskScore: null }, { personalizationScore: null }],
        },
        data: { deliveryState: "FAILED" },
    });
    return count;
}

async function saveGraphCheckpoint(
    campaignId: string,
    currentNode: string,
    regenAttemptsCount: number,
    feedbackMap: Record<string, RejectionReason> = {},
): Promise<void> {
    let attempts = 0;
    const maxAttempts = 5;

    while (attempts < maxAttempts) {
        try {
            const existing = await prisma.campaignStateStore.findUnique({
                where: { campaignId },
                select: { stateVersion: true },
            });

            if (!existing) {
                await prisma.campaignStateStore.create({
                    data: {
                        campaignId,
                        currentNode,
                        regenAttemptsCount,
                        stateVersion: 1,
                        approvalStatuses: { feedbackMap, regenAttemptsCount } as unknown as Prisma.InputJsonValue,
                    },
                });
                return;
            }

            const updated = await prisma.campaignStateStore.updateMany({
                where: { campaignId, stateVersion: existing.stateVersion },
                data: {
                    currentNode,
                    regenAttemptsCount,
                    stateVersion: { increment: 1 },
                    approvalStatuses: { feedbackMap, regenAttemptsCount } as unknown as Prisma.InputJsonValue,
                },
            });

            if (updated.count === 1) {
                return;
            }

            logger.warn(
                { campaignId, currentNode, attempt: attempts + 1 },
                "[graph] Checkpoint OCC conflict — reloading and retrying",
            );
        } catch (err) {
            logger.warn({ err, campaignId, currentNode }, "[graph] Checkpoint write error");
        }

        attempts++;
        const delay = Math.floor(Math.random() * 200) + attempts * 100;
        await new Promise((resolve) => setTimeout(resolve, delay));
    }

    logger.warn({ campaignId, currentNode }, "[graph] Checkpoint failed after max OCC retries — proceeding");
}

const MAX_REGEN_ATTEMPTS = 2;

const emptyReviewSummary: ReviewSummary = {
    total: 0,
    autoApproved: 0,
    sentToQualityAgent: 0,
    heldForReview: 0,
    generationFailed: 0,
    evalTimedOut: 0,
    complianceBlocked: 0,
    rejectionMap: {},
};

export interface CampaignState {
    campaignId: string;
    icpDescription: string | null;
    reviewSummary: ReviewSummary | null;
    feedbackMap: Record<string, RejectionReason>;
    regenCount: number;
}

function initialState(campaignId: string): CampaignState {
    return {
        campaignId,
        icpDescription: null,
        reviewSummary: null,
        feedbackMap: {},
        regenCount: 0,
    };
}

export type NodeFunction = (
    state: CampaignState,
) => Promise<Partial<CampaignState>>;

function applyPatch(
    state: CampaignState,
    patch: Partial<CampaignState>,
): CampaignState {
    return { ...state, ...patch };
}

export class NoSenderError extends Error {
    constructor(campaignId: string) {
        super(`Campaign ${campaignId} has no mailbox or LinkedIn account configured`);
        this.name = "NoSenderError";
    }
}

export class CampaignPausedError extends Error {
    constructor(campaignId: string) {
        super(`Campaign ${campaignId} was paused`);
        this.name = "CampaignPausedError";
    }
}

export class CampaignPipelineBusyError extends Error {
    constructor(campaignId: string) {
        super(`Campaign ${campaignId} pipeline already running — concurrent execution prevented`);
        this.name = "CampaignPipelineBusyError";
    }
}

export async function assertPauseGuard(campaignId: string): Promise<void> {
    const campaign = await prisma.campaign.findUnique({
        where: { id: campaignId },
        select: { status: true },
    });
    if (campaign?.status === "PAUSED") {
        throw new CampaignPausedError(campaignId);
    }
}

export const icpRefinerNode: NodeFunction = async (state) => {
    logger.info({ campaignId: state.campaignId }, "[graph] icpRefinerNode start");

    const result: RefinedICP = await runIcpRefinementAgent(state.campaignId);

    logger.info(
        { campaignId: state.campaignId, notes: result.refinementNotes },
        "[graph] icpRefinerNode complete",
    );

    return { icpDescription: result.icpDescription };
};

export interface QualifierDeps {
    prismaClient?: Pick<typeof prisma, "campaign" | "lead">;
    scoreLeads?: (
        leadIds: string[],
        icpDescription: string,
        force: boolean,
        qualificationThreshold?: number,
    ) => Promise<BatchLeadScoringMap>;
}

export interface QualifierStageResult {
    requestedCount: number;
    qualifiedCount: number;
    disqualifiedCount: number;
    unscoredCount: number;
    diagnostics?: BatchLeadScoringMap["diagnostics"];
}

/**
 * Qualification stage. Throws if any pre-existing lead is still unscored after the
 * scorer's full recovery chain, so the graph can never proceed with unqualified leads.
 */
export async function runQualifierStage(
    campaignId: string,
    deps: QualifierDeps = {},
): Promise<QualifierStageResult> {
    const db = deps.prismaClient ?? prisma;
    const scoreLeads = deps.scoreLeads ?? runBatchLeadScoringAgent;

    logger.info({ campaignId }, "[graph] qualifierNode start");

    const campaign = await db.campaign.findUnique({
        where: { id: campaignId },
        select: { icpDescription: true, qualificationThreshold: true },
    });

    if (!campaign) {
        throw new Error(`Campaign ${campaignId} not found`);
    }

    const unscoredLeads = await db.lead.findMany({
        where: {
            campaignId,
            deletedAt: null,
            OR: [
                { qualificationScore: null },
                { recommendedAction: null },
            ],
        },
        select: { id: true },
    });

    if (unscoredLeads.length === 0) {
        logger.info({ campaignId }, "[graph] qualifierNode no unscored leads to qualify");
        logger.info({ campaignId }, "[graph] qualifierNode complete");
        return {
            requestedCount: 0,
            qualifiedCount: 0,
            disqualifiedCount: 0,
            unscoredCount: 0,
        };
    }

    const leadIds = unscoredLeads.map((l) => l.id);
    logger.info(
        { campaignId, leadCount: leadIds.length },
        "[graph] qualifierNode scoring unscored leads prior to research",
    );

    const scoringMap = await scoreLeads(
        leadIds,
        campaign.icpDescription,
        false,
        campaign.qualificationThreshold ?? undefined,
    );

    const unscoredIds = scoringMap.unscoredLeadIds ?? [];
    const diagnostics = scoringMap.diagnostics;
    const qualifiedCount = Object.values(scoringMap).filter(Boolean).length;
    const disqualifiedCount = Object.values(scoringMap).filter((v) => v === false).length;

    logger.info(
        {
            campaignId,
            requestedCount: leadIds.length,
            qualifiedCount,
            disqualifiedCount,
            unscoredCount: unscoredIds.length,
            ...(diagnostics
                ? {
                      thinDisqualifiedCount: diagnostics.thinDisqualifiedCount,
                      heuristicFallbackCount: diagnostics.heuristicFallbackCount,
                      staleRecoveredCount: diagnostics.staleRecoveredCount,
                      dbErrorCount: diagnostics.dbErrorCount,
                  }
                : {}),
        },
        "[graph] qualifierNode batch scoring diagnostics",
    );

    if (unscoredIds.length > 0) {
        const stillUnscoredCount = await db.lead.count({
            where: {
                campaignId,
                id: { in: unscoredIds },
                deletedAt: null,
                OR: [
                    { qualificationScore: null },
                    { recommendedAction: null },
                ],
            },
        });

        if (stillUnscoredCount > 0) {
            throw new Error(
                `[qualifier] Failed to qualify ${stillUnscoredCount} of ${leadIds.length} pre-existing leads in campaign ${campaignId} (dbErrors=${diagnostics?.dbErrorCount ?? 0}, staleSkipped=${diagnostics?.staleSkippedCount ?? 0}). Halting pipeline so unscored leads do not silently bypass qualification.`,
            );
        }
    }

    logger.info({ campaignId }, "[graph] qualifierNode complete");

    return {
        requestedCount: leadIds.length,
        qualifiedCount,
        disqualifiedCount,
        unscoredCount: unscoredIds.length,
        diagnostics,
    };
}

export const qualifierNode: NodeFunction = async (state) => {
    await runQualifierStage(state.campaignId);
    return {};
};

export const researcherNode: NodeFunction = async (state) => {
    logger.info({ campaignId: state.campaignId }, "[graph] researcherNode start");

    await runProspectResearchAgent(state.campaignId);

    logger.info({ campaignId: state.campaignId }, "[graph] researcherNode complete");

    return {};
};

export const generatorNode: NodeFunction = async (state) => {
    const isRegen = Object.keys(state.feedbackMap).length > 0;

    logger.info(
        {
            campaignId: state.campaignId,
            regenCount: state.regenCount,
            isRegen,
            rejectionCount: Object.keys(state.feedbackMap).length,
        },
        "[graph] generatorNode start",
    );

    await runGenerateAgent(state.campaignId, {
        feedbackMap: isRegen ? state.feedbackMap : undefined,
    });

    logger.info({ campaignId: state.campaignId }, "[graph] generatorNode complete");

    return {};
};

export const reviewerNode: NodeFunction = async (state) => {
    logger.info(
        { campaignId: state.campaignId, regenCount: state.regenCount },
        "[graph] reviewerNode start",
    );

    const regenLeadIds = Object.keys(state.feedbackMap);
    const summary: ReviewSummary = await runReviewAgent(state.campaignId, {
        scopeToLeadIds: regenLeadIds.length > 0 ? regenLeadIds : undefined,
    });

    logger.info(
        {
            campaignId: state.campaignId,
            total: summary.total,
            autoApproved: summary.autoApproved,
            heldForReview: summary.heldForReview,
            scopedToLeadCount: regenLeadIds.length || "all",
        },
        "[graph] reviewerNode complete",
    );

    return {
        reviewSummary: summary,
        feedbackMap: summary.rejectionMap,
        regenCount: state.regenCount + 1,
    };
};

export const senderNode: NodeFunction = async (state) => {
    logger.info({ campaignId: state.campaignId }, "[graph] senderNode start");

    await runSendAgent(state.campaignId);

    logger.info({ campaignId: state.campaignId }, "[graph] senderNode complete");

    return {};
};

export function shouldRegen(
    state: CampaignState,
): "generator" | "postReview" {
    const summary = state.reviewSummary;
    if (
        summary !== null &&
        state.regenCount <= MAX_REGEN_ATTEMPTS &&
        (summary.heldForReview > 0 || summary.generationFailed > 0) &&
        Object.keys(summary.rejectionMap).length > 0
    ) {
        logger.info(
            {
                campaignId: state.campaignId,
                regenCount: state.regenCount,
                maxAttempts: MAX_REGEN_ATTEMPTS,
                heldForReview: summary.heldForReview,
                rejections: Object.keys(summary.rejectionMap).length,
            },
            "[graph] shouldRegen → generator (quality gate failed, looping)",
        );
        return "generator";
    }

    logger.info(
        { campaignId: state.campaignId, regenCount: state.regenCount },
        "[graph] shouldRegen → postReview",
    );
    return "postReview";
}

export type PostReviewRoute =
    | "humanGate"
    | "noSender"
    | "linkedInOnly"
    | "send";

export async function postReviewRouter(
    state: CampaignState,
): Promise<PostReviewRoute> {
    const campaign = await prisma.campaign.findUnique({
        where: { id: state.campaignId },
        select: {
            status: true,
            senderMailboxId: true,
            senderMailboxes: { select: { id: true }, take: 1 },
            linkedInAccountId: true,
        },
    });

    if (campaign?.status === "REVIEW") {
        logger.info({ campaignId: state.campaignId }, "[graph] postReviewRouter → humanGate");
        return "humanGate";
    }

    const hasEmailMailbox = campaign ? hasConfiguredEmailMailbox(campaign) : false;

    if (!hasEmailMailbox && !campaign?.linkedInAccountId) {
        logger.warn({ campaignId: state.campaignId }, "[graph] postReviewRouter → noSender");
        return "noSender";
    }

    if (!hasEmailMailbox) {
        logger.info({ campaignId: state.campaignId }, "[graph] postReviewRouter → linkedInOnly");
        return "linkedInOnly";
    }

    logger.info({ campaignId: state.campaignId }, "[graph] postReviewRouter → send");
    return "send";
}

export interface PipelineOptions {
    resumeFrom?: ResumePoint;
    signal?: AbortSignal;
}

export async function runGraphPipeline(
    campaignId: string,
    opts: PipelineOptions = {},
): Promise<ReviewSummary> {
    const lockKey = `campaign-pipeline-lock:${campaignId}`;
    const lockToken = randomUUID();
    const acquired = await redis.set(lockKey, lockToken, "PX", PIPELINE_LOCK_TTL_MS, "NX");
    if (acquired !== "OK") {
        throw new CampaignPipelineBusyError(campaignId);
    }

    const heartbeat = setInterval(async () => {
        try {
            const currentToken = await redis.get(lockKey);
            if (currentToken !== lockToken) {
                logger.warn({ campaignId }, "[graph] Pipeline lock evicted or stolen — heartbeat skipping refresh");
                return;
            }
            const refreshed = await redis.set(lockKey, lockToken, "PX", PIPELINE_LOCK_TTL_MS, "XX");
            if (refreshed !== "OK") {
                logger.warn({ campaignId }, "[graph] Pipeline lock evicted from Redis mid-run");
            }
        } catch (err) {
            logger.warn({ err, campaignId }, "[graph] Pipeline lock heartbeat error — Redis unreachable");
        }
    }, PIPELINE_LOCK_HEARTBEAT_MS);

    try {
        return await _runGraphPipeline(campaignId, opts);
    } finally {
        clearInterval(heartbeat);
        await redis.eval(LOCK_RELEASE_LUA, 1, lockKey, lockToken).catch(() => null);
    }
}

async function runNode(
    name: string,
    campaignId: string,
    fn: () => Promise<Partial<CampaignState>>,
): Promise<Partial<CampaignState>> {
    try {
        return await fn();
    } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        logger.error({ campaignId, node: name, err }, `[graph] Node "${name}" threw — writing FAILED checkpoint`);
        let attempts = 0;
        while (attempts < 5) {
            try {
                await prisma.campaignStateStore.upsert({
                    where: { campaignId },
                    create: { campaignId, currentNode: name, regenAttemptsCount: 0, approvalStatuses: { failedNode: name, errorMessage } as unknown as Prisma.InputJsonValue },
                    update: { approvalStatuses: { failedNode: name, errorMessage } as unknown as Prisma.InputJsonValue },
                });
                break;
            } catch {
                attempts++;
                const delay = Math.floor(Math.random() * 200) + attempts * 100;
                await new Promise((resolve) => setTimeout(resolve, delay));
            }
        }
        throw err;
    }
}

async function _runGraphPipeline(
    campaignId: string,
    opts: PipelineOptions = {},
): Promise<ReviewSummary> {
    const { resumeFrom, signal } = opts;

    const runIcpAndResearch = !resumeFrom || resumeFrom === "RESEARCHING";
    const runGenerateAndReview = runIcpAndResearch || resumeFrom === "GENERATING";

    let state = initialState(campaignId);

    if (!runGenerateAndReview) {
        state = applyPatch(state, { reviewSummary: emptyReviewSummary });
    }

    if (runIcpAndResearch) {
        state = applyPatch(state, await runNode("ICP_REFINER", campaignId, () => withTimeout(() => icpRefinerNode(state), ICP_TIMEOUT_MS, signal)));
        await assertPauseGuard(campaignId);

        await saveGraphCheckpoint(campaignId, "QUALIFYING", 0);
        state = applyPatch(state, await runNode("QUALIFIER", campaignId, () => withTimeout(() => qualifierNode(state), QUALIFY_TIMEOUT_MS, signal)));
        await assertPauseGuard(campaignId);

        await saveGraphCheckpoint(campaignId, "RESEARCHING", 0);
        state = applyPatch(state, await runNode("RESEARCHER", campaignId, () => withTimeout(() => researcherNode(state), RESEARCH_TIMEOUT_MS, signal)));
        await assertPauseGuard(campaignId);
    }

    if (runGenerateAndReview) {
        if (resumeFrom === "GENERATING" && !runIcpAndResearch) {
            const stored = await prisma.campaignStateStore.findUnique({
                where: { campaignId },
                select: { approvalStatuses: true, regenAttemptsCount: true },
            });
            if (stored && typeof stored.approvalStatuses === "object" && stored.approvalStatuses !== null) {
                const snap = stored.approvalStatuses as Record<string, unknown>;
                if (snap.feedbackMap && typeof snap.feedbackMap === "object") {
                    state = applyPatch(state, {
                        feedbackMap: snap.feedbackMap as Record<string, RejectionReason>,
                        regenCount: stored.regenAttemptsCount,
                    });
                }
            }
        }

        await saveGraphCheckpoint(campaignId, "GENERATING", state.regenCount, state.feedbackMap);
        state = applyPatch(state, await runNode("GENERATOR", campaignId, () => withTimeout(() => generatorNode(state), GENERATE_TIMEOUT_MS, signal)));
        await assertPauseGuard(campaignId);
        state = applyPatch(state, await runNode("REVIEWER", campaignId, () => withTimeout(() => reviewerNode(state), REVIEW_TIMEOUT_MS, signal)));
        await assertPauseGuard(campaignId);

        while (shouldRegen(state) === "generator") {
            await prisma.campaign.update({
                where: { id: campaignId },
                data: { regenAttempts: { increment: 1 } },
            });
            await saveGraphCheckpoint(campaignId, "GENERATING", state.regenCount, state.feedbackMap);
            state = applyPatch(state, await runNode("GENERATOR", campaignId, () => withTimeout(() => generatorNode(state), GENERATE_TIMEOUT_MS, signal)));
            await assertPauseGuard(campaignId);
            state = applyPatch(state, await runNode("REVIEWER", campaignId, () => withTimeout(() => reviewerNode(state), REVIEW_TIMEOUT_MS, signal)));
            await assertPauseGuard(campaignId);
        }
    }

    await saveGraphCheckpoint(campaignId, "SENDING", state.regenCount);
    const route = await postReviewRouter(state);

    if (route === "humanGate") {
        logger.info({ campaignId }, "[graph] Pipeline complete — awaiting human review");
        return state.reviewSummary!;
    }

    if (route === "noSender") {
        throw new NoSenderError(campaignId);
    }

    const abandoned = await finalizeGenerationFailures(campaignId);
    if (abandoned > 0) {
        logger.warn(
            { campaignId, abandoned },
            "[graph] Generation failures persist after max regen — messages marked FAILED",
        );
    }

    if (route === "linkedInOnly") {
        await prisma.campaign.update({
            where: { id: campaignId },
            data: { status: "QUEUED" },
        });
        logger.info({ campaignId }, "[graph] LinkedIn-only campaign queued for outreach scheduler");
        return state.reviewSummary!;
    }

    const [approvedCount, pendingDraftCount] = await Promise.all([
        prisma.outreachMessage.count({
            where: {
                lead: { campaignId, deletedAt: null },
                approvalStatus: "APPROVED",
                deliveryState: "QUEUED",
                OR: [{ complianceStatus: null }, { complianceStatus: { not: "BLOCKED" } }],
            },
        }),
        prisma.outreachMessage.count({
            where: {
                lead: { campaignId, deletedAt: null },
                OR: [
                    { approvalStatus: "PENDING", deliveryState: "DRAFT" },
                    { approvalStatus: "APPROVED", deliveryState: "QUEUED", complianceStatus: "BLOCKED" },
                ],
            },
        }),
    ]);

    if (approvedCount === 0 && pendingDraftCount > 0) {
        await prisma.campaign.update({
            where: { id: campaignId },
            data: { status: "REVIEW" },
        });
        logger.info({ campaignId, pendingDraftCount }, "[graph] Pipeline complete — pending drafts awaiting human review");
        return state.reviewSummary!;
    }

    if (approvedCount === 0) {
        throw new Error(
            "No outreach messages could be generated or approved for this campaign's leads. Ensure leads have valid verified email addresses and qualify against the campaign ICP."
        );
    }

    await prisma.campaign.update({
        where: { id: campaignId },
        data: { status: "QUEUED" },
    });

    state = applyPatch(state, await runNode("SENDER", campaignId, () => withTimeout(() => senderNode(state), SEND_TIMEOUT_MS, signal)));

    return state.reviewSummary!;
}