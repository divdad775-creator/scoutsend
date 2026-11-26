import { prisma } from "../../lib/prisma";
import { createMailProvider, MailboxCredentials } from "../../lib/mail";
import { decryptMailboxCredentials } from "../../lib/mail/crypto";
import { logger } from "../../lib/logger";
import { DeliveryState, Prisma } from "@prisma/client";
import pLimit from "p-limit";
import { redis } from "../../lib/ioredis";
import { classifyBounceEvidence, type BounceKind } from "./bounce-classifier";

interface DeliveryPollLimiters {
    mailbox: ReturnType<typeof pLimit>;
}

export function createDeliveryPollLimiters(): DeliveryPollLimiters {
    return {
        mailbox: pLimit(10),
    };
}



const TERMINAL_STATES: DeliveryState[] = ["BOUNCED", "SPAM", "REPLIED"];

const BOUNCE_SUBJECTS = [
    /delivery.{0,20}fail/i,
    /undeliverable/i,
    /mail.{0,10}return/i,
    /returned.{0,10}mail/i,
    /delivery.{0,10}status.{0,10}notif/i,
    /failure.{0,10}notice/i,
    /non.?delivery/i,
];

const BOUNCE_FROM = [
    /mailer-daemon/i,
    /postmaster/i,
    /no-?reply@.*bounce/i,
    /bounce[+@]/i,
];

const SPAM_COMPLAINT_SUBJECTS = [
    /abuse.{0,20}report/i,
    /spam.{0,20}complaint/i,
    /feedback.{0,20}loop/i,
    /arf.{0,20}report/i,
];

type InboxClassification =
    | { type: "BOUNCE"; kind: BounceKind }
    | { type: "SPAM" }
    | { type: "REPLY" };

function classifyInboxMessage(
    fromEmail: string,
    subject: string,
    bodyText: string = "",
): InboxClassification {
    const combined = `${subject}\n${bodyText.slice(0, 4000)}`;

    const isBounce =
        BOUNCE_FROM.some((pattern) => pattern.test(fromEmail)) ||
        BOUNCE_SUBJECTS.some((pattern) => pattern.test(subject));

    if (isBounce) {
        return {
            type: "BOUNCE",
            kind: classifyBounceEvidence({ diagnosticCode: combined }),
        };
    }

    for (const pattern of SPAM_COMPLAINT_SUBJECTS) {
        if (pattern.test(subject)) return { type: "SPAM" };
    }

    return { type: "REPLY" };
}

function normalizeMessageIdToken(raw: string): string | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const inner = trimmed.replace(/^<+|>+$/g, "").trim();
    if (!inner || !inner.includes("@")) return null;
    return `<${inner}>`;
}

export function extractDsnBounceEvidence(bodyText: string): {
    messageIds: string[];
    recipientEmails: string[];
} {
    const messageIdSet = new Set<string>();
    const recipientSet = new Set<string>();

    const origMsgIdPatterns = [
        /^X-Original-Message-ID:\s*(.+)$/gim,
        /^Message-ID:\s*(<ss\.[^>\r\n]+>)$/gim,
        /^Message-ID:\s*(<[^>\r\n]+@[^>\r\n]+>)$/gim,
    ];
    for (const re of origMsgIdPatterns) {
        for (const match of bodyText.matchAll(re)) {
            const normalized = normalizeMessageIdToken(match[1] ?? "");
            if (
                normalized &&
                !normalized.toLowerCase().includes("mailer-daemon") &&
                !normalized.toLowerCase().includes("mailchannels.net") &&
                !normalized.toLowerCase().includes("mx.google.com")
            ) {
                messageIdSet.add(normalized);
            }
        }
    }

    const recipientPatterns = [
        /Final-Recipient:\s*[^;\r\n]*;\s*([^\s<>\r\n]+@[^\s<>\r\n]+)/gi,
        /Original-Recipient:\s*[^;\r\n]*;\s*([^\s<>\r\n]+@[^\s<>\r\n]+)/gi,
        /wasn['’]t delivered to\s+([^\s<>\r\n]+@[^\s<>\r\n]+)/gi,
        /<([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>:\s*host\b/gi,
    ];
    for (const re of recipientPatterns) {
        for (const match of bodyText.matchAll(re)) {
            const email = (match[1] ?? "").trim().toLowerCase().replace(/[.,;>]+$/, "");
            if (email && email.includes("@")) {
                recipientSet.add(email);
            }
        }
    }

    return {
        messageIds: Array.from(messageIdSet),
        recipientEmails: Array.from(recipientSet),
    };
}

async function recordDeliveryEvent(
    outreachMessageId: string,
    newState: DeliveryState,
    recipientEmail: string | null,
    receivedAt: Date,
    mailboxId: string,
    userId: string,
    bounceKind: BounceKind | null = null,
): Promise<boolean> {
    const updated = await prisma.outreachMessage.updateMany({
        where: {
            id: outreachMessageId,
            deliveryState: { notIn: TERMINAL_STATES },
        },
        data: {
            deliveryState: newState,
            ...(newState === "OPENED" ? { openedAt: receivedAt } : {}),
        },
    });

    if (updated.count === 0) return false;

    if (newState === "BOUNCED" || newState === "SPAM") {
        const shouldSuppress = newState === "SPAM" || bounceKind === "HARD";

        const msgContext = await prisma.outreachMessage.findUnique({
            where: { id: outreachMessageId },
            select: {
                leadId: true,
                lead: {
                    select: {
                        campaignId: true,
                        campaign: { select: { orgId: true, senderDomainId: true } },
                    },
                },
            },
        });

        if (shouldSuppress && msgContext?.leadId && newState === "BOUNCED") {
            await prisma.lead.update({
                where: { id: msgContext.leadId },
                data: { emailStatus: "BOUNCED" },
                select: { id: true },
            }).catch(() => null);
        }

        if (shouldSuppress && recipientEmail) {
            const orgId = msgContext?.lead?.campaign?.orgId;
            if (orgId) {
                await prisma.suppression.upsert({
                    where: { email_orgId: { email: recipientEmail.toLowerCase(), orgId } },
                    create: {
                        email: recipientEmail.toLowerCase(),
                        orgId,
                        reason: newState === "BOUNCED"
                            ? "Hard bounce — permanent delivery failure"
                            : "Spam complaint detected via inbox poll",
                        source: "delivery-poller",
                        userId,
                    },
                    update: {},
                });
            }
        }

        const eventType = newState === "BOUNCED"
            ? bounceKind === "HARD"
                ? "HARD_BOUNCE"
                : bounceKind === "SOFT"
                    ? "SOFT_BOUNCE"
                    : "BOUNCE"
            : "SPAM_COMPLAINT";

        await prisma.deliverabilityEvent.create({
            data: {
                type: eventType,
                severity: bounceKind === "HARD" || newState === "SPAM" ? "CRITICAL" : "WARNING",
                campaignId: msgContext?.lead?.campaignId ?? null,
                senderDomainId: msgContext?.lead?.campaign?.senderDomainId ?? null,
                senderMailboxId: mailboxId,
                metadata: {
                    outreachMessageId,
                    recipientEmail,
                    bounceKind,
                    detectedAt: receivedAt.toISOString(),
                },
            },
        }).catch(() => null);

        await incrementMailboxDeliverabilityRate(mailboxId, newState);
        await incrementDomainDeliverabilityRate(outreachMessageId, newState);
    }

    return true;
}

async function incrementMailboxDeliverabilityRate(
    mailboxId: string,
    event: "BOUNCED" | "SPAM"
): Promise<void> {
    await prisma.$transaction(async (tx) => {
        const mailbox = await tx.senderMailbox.findUnique({
            where: { id: mailboxId },
            select: { totalSent: true },
        });

        if (!mailbox || mailbox.totalSent === 0) return;

        const total = mailbox.totalSent;
        const rateField = event === "BOUNCED" ? "bounceRate" : "complaintRate";
        const ALLOWED_RATE_FIELDS = new Set(["bounceRate", "complaintRate"]);
        if (!ALLOWED_RATE_FIELDS.has(rateField)) throw new Error(`[deliverypoll] Invalid rateField: ${rateField}`);

        await tx.$executeRaw`
            UPDATE "SenderMailbox"
            SET ${Prisma.raw(`"${rateField}"`)} = (FLOOR(${Prisma.raw(`"${rateField}"`)} * ${total}) + 1.0) / ${total}
            WHERE id = ${mailboxId}
        `;
    });
}

async function incrementDomainDeliverabilityRate(
    outreachMessageId: string,
    event: "BOUNCED" | "SPAM"
): Promise<void> {
    const message = await prisma.outreachMessage.findUnique({
        where: { id: outreachMessageId },
        select: {
            lead: {
                select: {
                    campaign: {
                        select: {
                            senderDomain: {
                                select: {
                                    id: true,
                                    totalSent: true,
                                },
                            },
                        },
                    },
                },
            },
        },
    });

    const domain = message?.lead?.campaign?.senderDomain;
    if (!domain || domain.totalSent === 0) return;

    await prisma.$transaction(async (tx) => {
        const fresh = await tx.senderDomain.findUnique({
            where: { id: domain.id },
            select: { totalSent: true },
        });

        if (!fresh || fresh.totalSent === 0) return;

        const total = fresh.totalSent;
        const rateField = event === "BOUNCED" ? "bounceRate" : "complaintRate";
        const ALLOWED_RATE_FIELDS = new Set(["bounceRate", "complaintRate"]);
        if (!ALLOWED_RATE_FIELDS.has(rateField)) throw new Error(`[deliverypoll] Invalid rateField: ${rateField}`);

        await tx.$executeRaw`
            UPDATE "SenderDomain"
            SET ${Prisma.raw(`"${rateField}"`)} = (FLOOR(${Prisma.raw(`"${rateField}"`)} * ${total}) + 1.0) / ${total}
            WHERE id = ${domain.id}
        `;
    });
}

/** Redis key prefix for consecutive delivery-poll failure counts per mailbox. */
const DELIVERY_POLL_FAIL_KEY = (mailboxId: string) => `delivery-poll:fail:${mailboxId}`;

/** Base backoff in ms. Consecutive failures are shifted: 2^n minutes, capped at 64 min. */
const DELIVERY_POLL_BACKOFF_BASE_MS = 60_000;
const DELIVERY_POLL_BACKOFF_MAX_FAILURES = 6; // 2^6 = 64 minutes maximum

/**
 * Returns true if this mailbox should be skipped due to recent consecutive
 * delivery-poll failures. Uses Redis to track fail-count and last-fail timestamp.
 */
async function shouldSkipDeliveryDueToBackoff(mailboxId: string): Promise<boolean> {
    const raw = await redis.get(DELIVERY_POLL_FAIL_KEY(mailboxId));
    if (!raw) return false;
    const { count, lastFailAt } = JSON.parse(raw) as { count: number; lastFailAt: number };
    const backoffMs = Math.min(
        Math.pow(2, count) * DELIVERY_POLL_BACKOFF_BASE_MS,
        Math.pow(2, DELIVERY_POLL_BACKOFF_MAX_FAILURES) * DELIVERY_POLL_BACKOFF_BASE_MS,
    );
    const elapsed = Date.now() - lastFailAt;
    if (elapsed < backoffMs) {
        logger.info(
            { mailboxId, failCount: count, backoffMs, remainingMs: backoffMs - elapsed },
            "[deliveryPoller] Skipping mailbox — within backoff window",
        );
        return true;
    }
    return false;
}

/** Record a delivery-poll failure for this mailbox (increments Redis counter). */
async function recordDeliveryPollFailure(mailboxId: string): Promise<void> {
    const raw = await redis.get(DELIVERY_POLL_FAIL_KEY(mailboxId));
    const prev = raw ? (JSON.parse(raw) as { count: number }) : { count: 0 };
    const next = { count: prev.count + 1, lastFailAt: Date.now() };
    // TTL of 24 hours; after a day without failures the backoff resets automatically.
    await redis.set(DELIVERY_POLL_FAIL_KEY(mailboxId), JSON.stringify(next), "EX", 86_400);
}

/** Clear the delivery-poll backoff counter after a successful poll. */
async function clearDeliveryPollBackoff(mailboxId: string): Promise<void> {
    await redis.del(DELIVERY_POLL_FAIL_KEY(mailboxId));
}

/**
 * @internal — TEST USE ONLY. Not part of the public API.
 * Exposes the private backoff helpers so unit tests can exercise them directly
 * with real Redis in CJS mode (where mock.module() is unavailable).
 */
export const _deliveryBackoffTestHelpers =
    process.env.NODE_ENV === "test"
        ? { shouldSkipDeliveryDueToBackoff, recordDeliveryPollFailure, clearDeliveryPollBackoff, DELIVERY_POLL_FAIL_KEY }
        : undefined;

export async function pollMailboxDeliveryEvents(mailboxId: string, limiters: DeliveryPollLimiters = createDeliveryPollLimiters()): Promise<void> {
    void limiters;

    const mailbox = await prisma.senderMailbox.findUnique({
        where: { id: mailboxId },
        select: {
            id: true,
            credentials: true,
            lastDeliveryCheckedAt: true,
            emailAddress: true,
            providerType: true,
            createdById: true,
            orgId: true,
        },
    });

    if (!mailbox) {
        logger.warn({ mailboxId }, "[deliveryPoller] Mailbox not found");
        return;
    }

    // Skip if this mailbox is in an exponential backoff window after consecutive failures.
    if (await shouldSkipDeliveryDueToBackoff(mailboxId)) return;

    const since = mailbox.lastDeliveryCheckedAt ?? new Date(Date.now() - 24 * 60 * 60 * 1000);

    const provider = createMailProvider(decryptMailboxCredentials<MailboxCredentials>(mailbox.credentials, `mailbox:${mailboxId}`));

    let inboxMessages: Awaited<ReturnType<typeof provider.fetchReplies>>;
    try {
        inboxMessages = await provider.fetchReplies(since);
    } catch (err: unknown) {
        logger.error({ err: formatSafeError(err), mailboxId }, "[deliveryPoller] fetchReplies error");
        await recordDeliveryPollFailure(mailboxId);
        return;
    }

    let bounces = 0;
    let complaints = 0;

    const bounceSpamMessages = inboxMessages
        .map((msg) => ({
            msg,
            classification: classifyInboxMessage(msg.fromEmail, msg.subject, msg.bodyText),
            evidence: extractDsnBounceEvidence(msg.bodyText),
        }))
        .filter((entry) => entry.classification.type !== "REPLY");

    const allMessageIdCandidates = Array.from(
        new Set(
            bounceSpamMessages.flatMap((entry) => [
                ...(entry.msg.inReplyToId ? [entry.msg.inReplyToId] : []),
                ...entry.evidence.messageIds,
            ]),
        ),
    );

    const outreachByExternalId = allMessageIdCandidates.length > 0
        ? new Map(
            (await prisma.outreachMessage.findMany({
                where: { externalMessageId: { in: allMessageIdCandidates } },
                select: { id: true, externalMessageId: true, lead: { select: { email: true } } },
            })).map((o) => [o.externalMessageId!, o])
          )
        : new Map<string, { id: string; lead: { email: string | null } }>();

    for (const { msg, classification, evidence } of bounceSpamMessages) {
        const newState: DeliveryState = classification.type === "BOUNCE" ? "BOUNCED" : "SPAM";
        const bounceKind = classification.type === "BOUNCE" ? classification.kind : null;

        let matchedOutreachId: string | null = null;
        let matchedRecipientEmail: string | null = null;

        const messageIdCandidates = [
            ...(msg.inReplyToId ? [msg.inReplyToId] : []),
            ...evidence.messageIds,
        ];
        for (const extId of messageIdCandidates) {
            const outreach = outreachByExternalId.get(extId);
            if (outreach) {
                matchedOutreachId = outreach.id;
                matchedRecipientEmail = outreach.lead.email ?? evidence.recipientEmails[0] ?? null;
                break;
            }
        }

        if (!matchedOutreachId) {
            const candidateEmails = [...evidence.recipientEmails, msg.fromEmail.toLowerCase()].filter(Boolean);
            for (const candidateEmail of candidateEmails) {
                const lead = await prisma.lead.findFirst({
                    where: {
                        email: { equals: candidateEmail, mode: "insensitive" },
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
                            where: { deliveryState: { in: ["SENT", "DELIVERED", "OPENED"] } },
                            orderBy: { sentAt: "desc" },
                            take: 1,
                            select: { id: true },
                        },
                    },
                });
                if (lead?.outreachMessages[0]) {
                    matchedOutreachId = lead.outreachMessages[0].id;
                    matchedRecipientEmail = lead.email ?? candidateEmail;
                    break;
                }
            }
        }

        if (matchedOutreachId) {
            const recorded = await recordDeliveryEvent(
                matchedOutreachId,
                newState,
                matchedRecipientEmail,
                msg.receivedAt,
                mailboxId,
                mailbox.createdById,
                bounceKind,
            );
            if (recorded) {
                if (newState === "BOUNCED") bounces++;
                else complaints++;
            }
        }
    }

    await prisma.senderMailbox.update({
        where: { id: mailboxId },
        data: { lastDeliveryCheckedAt: new Date() },
    });

    // Clear the delivery-poll backoff after a successful fetch and DB write.
    await clearDeliveryPollBackoff(mailboxId);

    if (bounces > 0 || complaints > 0) {
        logger.info({ mailboxId, bounces, complaints }, "[deliveryPoller] delivery events recorded");
    }
}

function formatSafeError(err: unknown): { message: string; name: string; code: unknown } | string {
    return err instanceof Error
        ? { message: err.message, name: err.name, code: (err as Error & { code?: unknown }).code }
        : String(err);
}

export async function pollAllMailboxDeliveryEvents(): Promise<void> {
    const limiters = createDeliveryPollLimiters();
    const mailboxes = await prisma.senderMailbox.findMany({
        where: { health: { not: "BLOCKED" } },
        select: { id: true },
    });

    logger.info({ count: mailboxes.length }, "[deliveryPoller] polling mailboxes for delivery events");

    for (const mb of mailboxes) {
        try {
            await limiters.mailbox(() => pollMailboxDeliveryEvents(mb.id, limiters));
        } catch (err: unknown) {
            logger.error({ err: formatSafeError(err), mailboxId: mb.id }, "[deliveryPoller] uncaught error polling mailbox");
        }
    }
}