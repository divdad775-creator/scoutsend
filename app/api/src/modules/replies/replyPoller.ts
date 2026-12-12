import { prisma } from "../../lib/prisma";
import { createMailProvider, MailboxCredentials, InboundReply, OutlookCredentials } from "../../lib/mail";
import { logger } from "../../lib/logger";
import { decryptMailboxCredentials, encryptJson } from "../../lib/mail/crypto";
import { redis } from "../../lib/ioredis";
import { createReply } from "./replies.services";
import pLimit from "p-limit";
import { randomUUID } from "crypto";

const POLL_OVERLAP_MS = 3 * 60 * 1000;
const MAX_RETRY_WINDOW_MS = 48 * 60 * 60 * 1000;

interface ReplyPollLimiters {
    mailbox: ReturnType<typeof pLimit>;
}

export function createReplyPollLimiters(): ReplyPollLimiters {
    return {
        mailbox: pLimit(10),
    };
}

/** Redis key prefix for consecutive poll-failure counts per mailbox. */
const POLL_FAIL_KEY = (mailboxId: string) => `reply-poll:fail:${mailboxId}`;

/** Base backoff in ms. Consecutive failures are shifted: 2^n minutes, capped at 64 min. */
const POLL_BACKOFF_BASE_MS = 60_000;
const POLL_BACKOFF_MAX_FAILURES = 6; // 2^6 = 64 minutes maximum

/**
 * Returns true if this mailbox should be skipped due to recent consecutive failures.
 * Uses Redis to track fail-count and last-fail timestamp.
 */
async function shouldSkipDueToBackoff(mailboxId: string): Promise<boolean> {
    const raw = await redis.get(POLL_FAIL_KEY(mailboxId));
    if (!raw) return false;
    const { count, lastFailAt } = JSON.parse(raw) as { count: number; lastFailAt: number };
    const backoffMs = Math.min(Math.pow(2, count) * POLL_BACKOFF_BASE_MS, Math.pow(2, POLL_BACKOFF_MAX_FAILURES) * POLL_BACKOFF_BASE_MS);
    const elapsed = Date.now() - lastFailAt;
    if (elapsed < backoffMs) {
        logger.info(
            { mailboxId, failCount: count, backoffMs, remainingMs: backoffMs - elapsed },
            "[replyPoller] Skipping mailbox — within backoff window",
        );
        return true;
    }
    return false;
}

/** Record a poll failure for this mailbox (increments Redis counter). */
async function recordPollFailure(mailboxId: string): Promise<void> {
    const raw = await redis.get(POLL_FAIL_KEY(mailboxId));
    const prev = raw ? (JSON.parse(raw) as { count: number }) : { count: 0 };
    const next = { count: prev.count + 1, lastFailAt: Date.now() };
    // TTL of 24 hours; after a day without failures the backoff resets automatically
    await redis.set(POLL_FAIL_KEY(mailboxId), JSON.stringify(next), "EX", 86_400);
}

/** Clear the backoff counter after a successful poll. */
async function clearPollBackoff(mailboxId: string): Promise<void> {
    await redis.del(POLL_FAIL_KEY(mailboxId));
}





export async function pollMailboxReplies(mailboxId: string, limiters: ReplyPollLimiters = createReplyPollLimiters()): Promise<void> {
    void limiters;

    const mailbox = await prisma.senderMailbox.findUnique({
        where: { id: mailboxId },
        select: {
            id: true,
            credentials: true,
            lastReplyCheckedAt: true,
            emailAddress: true,
            providerType: true,
            createdById: true,
            orgId: true,
        },
    });

    if (!mailbox) {
        logger.warn({ mailboxId }, "[replyPoller] Mailbox not found");
        return;
    }

    // Skip if this mailbox is in an exponential backoff window after consecutive failures.
    if (await shouldSkipDueToBackoff(mailboxId)) return;

    const pollStartedAt = new Date(Date.now() - POLL_OVERLAP_MS);
    const since = mailbox.lastReplyCheckedAt ?? new Date(Date.now() - 24 * 60 * 60 * 1000);

    let replies: InboundReply[] = [];
    try {
        const _rawCreds = decryptMailboxCredentials<MailboxCredentials>(mailbox.credentials, `mailbox:${mailboxId}`);
        const provider = createMailProvider(_rawCreds, {
            outlook: {
                mailboxId,
                redis,
                onTokenRotation: async (newRefreshToken) => {
                    const rotated = { ..._rawCreds, refreshToken: newRefreshToken } as OutlookCredentials;
                    await prisma.senderMailbox.update({
                        where: { id: mailboxId },
                        data: { credentials: encryptJson(rotated) },
                    });
                },
            },
        });

        replies = await provider.fetchReplies(since);
        // Clear backoff on successful fetch.
        await clearPollBackoff(mailboxId);
    } catch (err: unknown) {
        const safeErr = err instanceof Error
            ? { message: err.message, name: err.name, code: (err as any).code }
            : String(err);
        logger.error({ err: safeErr, mailboxId }, "[replyPoller] mailbox poll/fetch error");
        // Record the failure so subsequent calls apply exponential backoff.
        await recordPollFailure(mailboxId);
        // Fix D: Rethrow so pollAllMailboxes().Promise.allSettled() sees status:'rejected'
        // and increments the failed counter correctly.
        // Without this, pollMailboxReplies returns void (resolved) and every IMAP
        // failure is counted as succeeded.
        throw err;
    }

    logger.info({ mailboxId, count: replies.length, since }, "[replyPoller] fetched replies");

    if (replies.length === 0) {
        await prisma.senderMailbox.update({
            where: { id: mailboxId },
            data: { lastReplyCheckedAt: pollStartedAt },
        });
        return;
    }

    const existingReplies = await prisma.reply.findMany({
        where: { providerMessageId: { in: replies.map((r) => r.providerMessageId) } },
        select: { providerMessageId: true },
    });
    const seenIds = new Set(existingReplies.map((r) => r.providerMessageId));

    const BOUNCE_SENDER_PATTERNS = [
        /mailer-daemon/i,
        /postmaster/i,
        /no-?reply@.*bounce/i,
        /bounce[+@]/i,
    ];

    const newReplies = replies.filter((r) => {
        if (seenIds.has(r.providerMessageId)) return false;
        if (BOUNCE_SENDER_PATTERNS.some((p) => p.test(r.fromEmail) || p.test(r.subject))) {
            return false;
        }
        return true;
    });

    if (newReplies.length === 0) {
        await prisma.senderMailbox.update({
            where: { id: mailboxId },
            data: { lastReplyCheckedAt: pollStartedAt },
        });
        return;
    }

    const inReplyToIds = [
        ...new Set(newReplies.flatMap((r) => (r.inReplyToId ? [r.inReplyToId] : []))),
    ];
    const outreachByExternalId = new Map<string, { id: string; leadId: string }>();

    if (inReplyToIds.length > 0) {
        const matched = await prisma.outreachMessage.findMany({
            where: {
                externalMessageId: { in: inReplyToIds },
                lead: {
                    campaign: {
                        OR: [
                            { senderMailboxId: mailboxId },
                            { senderMailboxes: { some: { id: mailboxId } } },
                            { createdById: mailbox.createdById },
                            ...(mailbox.orgId ? [{ orgId: mailbox.orgId }] : []),
                        ],
                    },
                },
            },
            select: { id: true, leadId: true, externalMessageId: true },
        });
        for (const m of matched) {
            if (m.externalMessageId) {
                outreachByExternalId.set(m.externalMessageId, { id: m.id, leadId: m.leadId });
            }
        }
    }

    const unresolvedReplies = newReplies.filter(
        (r) => !r.inReplyToId || !outreachByExternalId.has(r.inReplyToId),
    );
    const outreachByEmail = new Map<string, { id: string; leadId: string }>();

    if (unresolvedReplies.length > 0) {
        const fromEmails = [...new Set(unresolvedReplies.map((r) => r.fromEmail.trim().toLowerCase()).filter(Boolean))];
        const leads = await prisma.lead.findMany({
            where: {
                OR: fromEmails.map((e) => ({ email: { equals: e, mode: "insensitive" as const } })),
                deletedAt: null,
                campaign: {
                    OR: [
                        { senderMailboxId: mailboxId },
                        { senderMailboxes: { some: { id: mailboxId } } },
                        { createdById: mailbox.createdById },
                        ...(mailbox.orgId ? [{ orgId: mailbox.orgId }] : []),
                    ],
                },
            },
            select: {
                id: true,
                email: true,
                outreachMessages: {
                    select: { id: true },
                    where: { deliveryState: { in: ["SENT", "DELIVERED", "OPENED", "REPLIED"] } },
                    orderBy: { createdAt: "desc" },
                    take: 1,
                },
            },
            orderBy: { createdAt: "desc" },
        });
        for (const lead of leads) {
            const emailKey = lead.email?.trim().toLowerCase();
            if (!emailKey || !lead.outreachMessages[0] || outreachByEmail.has(emailKey)) continue;
            outreachByEmail.set(emailKey, { id: lead.outreachMessages[0].id, leadId: lead.id });
        }
    }

    let recorded = 0;
    let failed = 0;

    for (const reply of newReplies) {
        const outreach =
            (reply.inReplyToId ? outreachByExternalId.get(reply.inReplyToId) : undefined) ??
            outreachByEmail.get(reply.fromEmail.trim().toLowerCase());

        if (!outreach) {
            logger.debug(
                { providerMessageId: reply.providerMessageId, fromEmail: reply.fromEmail },
                "[replyPoller] Could not correlate reply to an outreach message, skipping",
            );
            continue;
        }

        try {
            await createReply({
                body: reply.bodyText,
                providerMessageId: reply.providerMessageId,
                outreachMessageId: outreach.id,
                leadId: outreach.leadId,
            });
            recorded++;
        } catch (err) {
            logger.error(
                { err, providerMessageId: reply.providerMessageId },
                "[replyPoller] failed to record reply",
            );
            failed++;
        }
    }

    const stuckTooLong = Date.now() - since.getTime() > MAX_RETRY_WINDOW_MS;
    if (failed === 0 || stuckTooLong) {
        if (failed > 0) {
            logger.error(
                { mailboxId, failed },
                "[replyPoller] giving up on failed replies after 48h window - advancing",
            );
        }
        await prisma.senderMailbox.update({
            where: { id: mailboxId },
            data: { lastReplyCheckedAt: pollStartedAt },
        });
    } else {
        logger.warn(
            { mailboxId, failed },
            "[replyPoller] not advancing lastReplyCheckedAt - failed replies will be retried",
        );
    }

    if (recorded > 0) {
        logger.info({ mailboxId, recorded }, "[replyPoller] recorded new replies");
    }
}

const MAILBOX_POLL_PAGE_SIZE = 100;
const POLL_ALL_LOCK_KEY = "reply-poller:poll-all-lock";
const POLL_ALL_LOCK_TTL_MS = 10 * 60 * 1000;

export interface PollSummary {
    totalPolled: number;
    succeeded: number;
    failed: number;
}

export async function pollAllMailboxes(): Promise<PollSummary> {
    const lockToken = randomUUID();
    const lockAcquired = await redis.set(POLL_ALL_LOCK_KEY, lockToken, "PX", POLL_ALL_LOCK_TTL_MS, "NX");
    if (!lockAcquired) {
        logger.info("[replyPoller] pollAllMailboxes skipped — previous run still in progress");
        return { totalPolled: 0, succeeded: 0, failed: 0 };
    }

    const limiters = createReplyPollLimiters();
    const limit = limiters.mailbox;
    let cursor: string | undefined;
    let totalPolled = 0;
    let succeeded = 0;
    let failed = 0;

    try {
        while (true) {
            const mailboxes = await prisma.senderMailbox.findMany({
                where: { health: { not: "BLOCKED" } },
                select: { id: true },
                take: MAILBOX_POLL_PAGE_SIZE,
                ...(cursor && { skip: 1, cursor: { id: cursor } }),
                orderBy: { id: "asc" },
            });

            if (mailboxes.length === 0) break;

            logger.info({ count: mailboxes.length, cursor }, "[replyPoller] polling mailbox page");

            const results = await Promise.allSettled(
                mailboxes.map((mb) => limit(() => pollMailboxReplies(mb.id))),
            );

            for (const [i, result] of results.entries()) {
                if (result.status === "rejected") {
                    failed++;
                    const reason = result.reason;
                    const safeReason = reason instanceof Error
                        ? { message: reason.message, name: reason.name, code: (reason as any).code }
                        : String(reason);
                    logger.error(
                        { err: safeReason, mailboxId: mailboxes[i].id },
                        "[replyPoller] uncaught error polling mailbox",
                    );
                } else {
                    succeeded++;
                }
            }

            totalPolled += mailboxes.length;
            if (mailboxes.length < MAILBOX_POLL_PAGE_SIZE) break;
            cursor = mailboxes[mailboxes.length - 1].id;
        }
    } finally {
        await redis
            .eval(
                "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
                1,
                POLL_ALL_LOCK_KEY,
                lockToken,
            )
            .catch(() => null);
    }

    logger.info({ totalPolled, succeeded, failed }, "[replyPoller] polling complete");
    return { totalPolled, succeeded, failed };
}