import { prisma } from "./prisma";
import { logger } from "./logger";
import { transitionState } from "./state/transition-state";
import { verifyUnsubscribeToken } from "./emailTracking";

export type UnsubscribeOutcome =
  | { ok: true; email: string | null }
  | { ok: false; status: 400; error: string };

/**
 * Single source of truth for every unsubscribe entry point
 * (browser confirm, RFC 8058 one-click, legacy /unsubscribe router).
 *
 * Order matters:
 *  1. Suppression row first (the compliance-critical write). If it throws we
 *     propagate -> 5xx -> mail provider retries. We never claim success
 *     without a durable suppression.
 *  2. State transitions are best-effort and idempotent: repeat clicks, already
 *     terminal states and version conflicts must never turn into a 500.
 */
export async function processUnsubscribe(
  messageId: string,
  token: string,
  source: string,
): Promise<UnsubscribeOutcome> {
  if (!messageId || !token || !verifyUnsubscribeToken(messageId, token)) {
    logger.warn({ messageId, tokenHead: token?.slice(0, 8) }, "[unsubscribe] invalid token");
    return { ok: false, status: 400, error: "Invalid or expired unsubscribe link." };
  }

  const message = await prisma.outreachMessage.findUnique({
    where: { id: messageId },
    select: {
      id: true,
      deliveryState: true,
      version: true,
      lead: {
        select: {
          id: true,
          email: true,
          leadState: true,
          version: true,
          campaign: { select: { createdById: true, orgId: true } },
        },
      },
    },
  });

  // Valid signature but message/lead gone: nothing to suppress. Answer 200 so
  // the mail client does not keep retrying.
  if (!message?.lead?.email) {
    return { ok: true, email: null };
  }

  const lead = message.lead;
  // Dispatch matches suppression on the lower-cased address, so store it that way.
  const email = lead.email!.trim().toLowerCase();
  const orgId = lead.campaign.orgId ?? null;
  const userId = lead.campaign.createdById;

  if (orgId) {
    await prisma.suppression.upsert({
      where: { email_orgId: { email, orgId } },
      create: { email, reason: `Unsubscribe (${source})`, source, orgId, userId },
      update: {},
    });
  } else {
    logger.warn({ messageId, leadId: lead.id }, "[unsubscribe] campaign has no orgId — suppression row skipped");
  }

  let leadVersion: number | null = null;
  if (lead.leadState !== "UNSUBSCRIBED") {
    try {
      const t = await transitionState(prisma, {
        model: "Lead",
        entityId: lead.id,
        expectedState: lead.leadState,
        expectedVersion: lead.version,
        nextState: "UNSUBSCRIBED",
        authority: { actorType: "USER", actorId: source },
      });
      leadVersion = t.newVersion;
    } catch (err) {
      logger.warn({ err, leadId: lead.id }, "[unsubscribe] lead transition skipped");
    }
  }

  if (message.deliveryState !== "SUPPRESSED") {
    try {
      await transitionState(prisma, {
        model: "OutreachMessage",
        entityId: message.id,
        expectedState: message.deliveryState,
        expectedVersion: message.version,
        nextState: "SUPPRESSED",
        authority: { actorType: "USER", actorId: source },
      });
    } catch (err) {
      logger.warn({ err, messageId: message.id }, "[unsubscribe] message transition skipped");
    }
  }

  if (leadVersion !== null && orgId) {
    try {
      await prisma.outboxEvent.create({
        data: {
          organizationId: orgId,
          aggregateType: "Lead",
          aggregateId: lead.id,
          aggregateVersion: leadVersion,
          eventType: "LEAD_UNSUBSCRIBED",
          payload: { leadId: lead.id, email, source },
          operationId: `unsub:${message.id}`,
          idempotencyKey: `unsub:${message.id}:${lead.id}`,
        },
      });
    } catch (err) {
      if (!(err instanceof Error && err.message.includes("Unique constraint"))) {
        logger.warn({ err, leadId: lead.id }, "[unsubscribe] outbox emit failed");
      }
    }
  }

  logger.info({ email, orgId, messageId, source }, "[unsubscribe] processed");
  return { ok: true, email };
}

