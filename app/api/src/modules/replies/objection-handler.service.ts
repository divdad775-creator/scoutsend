/**
 * Execution Service for Objection-Aware Reply Drafting
 *
 * Handles DB loading (Reply + WinPatterns) and persistence while delegating
 * pure LLM proposal generation to `objection-handler.agent.ts`.
 */

import pLimit from "p-limit";
import { prisma } from "../../lib/prisma";
import { logger } from "../../lib/logger";
import type { ReplyIntent } from "../gemini/reply.agent";
import { getWinPatterns } from "../memory/memory.service";
import {
    detectObjection,
    generateDraftWithFramework,
    shouldForceHumanReview,
    type ObjectionAwareDraftResult,
    type ObjectionFrameworkOverrides,
} from "../gemini/objection-handler.agent";

const BATCH_CONCURRENCY = 4;

export async function generateObjectionAwareDraftFromContext(params: {
    replyBody: string;
    intent: ReplyIntent;
    originalSubject: string;
    originalBody?: string;
    leadFirstName?: string;
    companyName?: string;
    title?: string;
    messageId: string;
    targetIndustry?: string;
    targetRegion?: string;
    confidence?: number;
    frameworkOverrides?: ObjectionFrameworkOverrides;
    threadHistory?: Array<{ role: "prospect" | "sender"; body: string; sentAt?: string }>;
}): Promise<ObjectionAwareDraftResult> {
    const {
        replyBody,
        intent,
        originalSubject,
        originalBody,
        leadFirstName,
        companyName,
        title,
        messageId,
        targetIndustry,
        targetRegion,
        confidence,
        frameworkOverrides,
        threadHistory,
    } = params;

    const [objection, winPatterns] = await Promise.all([
        detectObjection({ replyBody, intent, messageId }),
        getWinPatterns({ targetIndustry, targetRegion, limit: 3 }).catch(() => []),
    ]);

    logger.info(
        {
            messageId,
            objectionCategory: objection.category,
            secondaryObjectionCategory: objection.secondaryCategory,
            intent,
        },
        "[objection-handler.service] Objection detected (context path)",
    );

    const draft = await generateDraftWithFramework({
        objection,
        originalSubject,
        originalBody,
        leadFirstName,
        companyName,
        title,
        replyBody,
        messageId,
        winPatterns,
        frameworkOverrides,
        threadHistory,
    });

    const requiresHumanReview = shouldForceHumanReview(objection.category, confidence ?? 0);

    return {
        subject: draft.subject,
        body: draft.body,
        objectionCategory: objection.category,
        secondaryObjectionCategory: objection.secondaryCategory,
        requiresHumanReview,
    };
}

export async function generateObjectionAwareDraft(params: {
    replyId: string;
    frameworkOverrides?: ObjectionFrameworkOverrides;
}): Promise<ObjectionAwareDraftResult | null> {
    const reply = await prisma.reply.findUnique({
        where: { id: params.replyId },
        include: {
            outreachMessage: {
                select: { subject: true, body: true },
            },
            lead: {
                select: {
                    firstName: true,
                    lastName: true,
                    companyName: true,
                    title: true,
                    campaign: {
                        select: {
                            targetIndustry: true,
                            targetRegion: true,
                        },
                    },
                },
            },
        },
    });

    if (!reply) {
        logger.warn({ replyId: params.replyId }, "[objection-handler.service] Reply not found");
        return null;
    }

    if (reply.draftBody) {
        logger.info(
            { replyId: params.replyId },
            "[objection-handler.service] Draft already exists — skipping",
        );
        return null;
    }

    const intent = reply.intent as ReplyIntent;

    const [objection, winPatterns] = await Promise.all([
        detectObjection({
            replyBody: reply.body,
            intent,
            messageId: reply.outreachMessageId,
        }),
        getWinPatterns({
            targetIndustry: reply.lead.campaign?.targetIndustry ?? undefined,
            targetRegion: reply.lead.campaign?.targetRegion ?? undefined,
            limit: 3,
        }).catch(() => []),
    ]);

    logger.info(
        {
            replyId: params.replyId,
            objectionCategory: objection.category,
            secondaryObjectionCategory: objection.secondaryCategory,
            winPatternCount: winPatterns.length,
        },
        "[objection-handler.service] Objection detected (db path)",
    );

    const draft = await generateDraftWithFramework({
        objection,
        originalSubject: reply.outreachMessage.subject,
        originalBody: reply.outreachMessage.body,
        leadFirstName: reply.lead.firstName ?? undefined,
        companyName: reply.lead.companyName,
        title: reply.lead.title ?? undefined,
        replyBody: reply.body,
        messageId: reply.outreachMessageId,
        winPatterns,
        frameworkOverrides: params.frameworkOverrides,
    });

    await prisma.reply.update({
        where: { id: params.replyId },
        data: {
            draftSubject: draft.subject,
            draftBody: draft.body,
            objectionCategory: objection.category,
        },
    });

    logger.info(
        { replyId: params.replyId },
        "[objection-handler.service] Draft saved (db path)",
    );

    return {
        subject: draft.subject,
        body: draft.body,
        objectionCategory: objection.category,
        secondaryObjectionCategory: objection.secondaryCategory,
    };
}

export async function runObjectionHandlerForCampaign(
    campaignId: string,
    frameworkOverrides?: ObjectionFrameworkOverrides,
): Promise<void> {
    const replies = await prisma.reply.findMany({
        where: {
            lead: { campaignId },
            intent: { in: ["POSITIVE", "MEETING_REQUEST", "QUESTION"] },
            requiresHumanReview: true,
            draftBody: null,
            deletedAt: null,
        },
        select: { id: true },
    });

    logger.info(
        { campaignId, count: replies.length },
        "[objection-handler.service] Batch processing replies",
    );

    const limit = pLimit(BATCH_CONCURRENCY);

    await Promise.allSettled(
        replies.map((reply) =>
            limit(async () => {
                try {
                    await generateObjectionAwareDraft({ replyId: reply.id, frameworkOverrides });
                } catch (err) {
                    logger.error(
                        { err, replyId: reply.id },
                        "[objection-handler.service] Failed for reply",
                    );
                }
            }),
        ),
    );

    logger.info({ campaignId }, "[objection-handler.service] Batch done");
}

