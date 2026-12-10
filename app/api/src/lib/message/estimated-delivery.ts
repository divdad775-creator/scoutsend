import type { PrismaClient } from "@prisma/client";

export const ESTIMATED_DELIVERY_GRACE_MS = 24 * 60 * 60 * 1000;

export interface SentMessagePollCoverage {
  deliveryState: string;
  sentAt: Date | string | null | undefined;
  mailboxLastDeliveryCheckedAt: Date | string | null | undefined;
}

/**
 * A plain-SMTP `SENT` message (which never receives an ESP delivery webhook)
 * counts as "estimated delivered" ONLY when:
 *   1. `deliveryState === "SENT"` (never mutates DB `deliveredAt` or `deliveryState`),
 *   2. `sentAt < now - 24h`, AND
 *   3. `mailboxLastDeliveryCheckedAt > sentAt + 24h` (bounce polling actively covered
 *      the full 24-hour post-send window without recording a bounce).
 */
export function isEstimatedDeliveredSentMessage(
  message: SentMessagePollCoverage,
  now: Date = new Date(),
): boolean {
  if (
    message.deliveryState !== "SENT" ||
    !message.sentAt ||
    !message.mailboxLastDeliveryCheckedAt
  ) {
    return false;
  }

  const sentMs =
    message.sentAt instanceof Date
      ? message.sentAt.getTime()
      : Date.parse(message.sentAt);
  const checkedMs =
    message.mailboxLastDeliveryCheckedAt instanceof Date
      ? message.mailboxLastDeliveryCheckedAt.getTime()
      : Date.parse(message.mailboxLastDeliveryCheckedAt);

  if (!Number.isFinite(sentMs) || !Number.isFinite(checkedMs)) {
    return false;
  }

  return (
    sentMs < now.getTime() - ESTIMATED_DELIVERY_GRACE_MS &&
    checkedMs > sentMs + ESTIMATED_DELIVERY_GRACE_MS
  );
}

export function countEstimatedDeliveredMessages(
  messages: ReadonlyArray<SentMessagePollCoverage>,
  now: Date = new Date(),
): number {
  let count = 0;
  for (const msg of messages) {
    if (isEstimatedDeliveredSentMessage(msg, now)) {
      count++;
    }
  }
  return count;
}

export function formatDeliveredLabel(estimatedDeliveredCount: number): "Delivered" | "Delivered (estimated)" {
  return estimatedDeliveredCount > 0 ? "Delivered (estimated)" : "Delivered";
}

export async function countCampaignEstimatedDelivered(
  db: Pick<PrismaClient, "outreachMessage">,
  campaignId: string,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - ESTIMATED_DELIVERY_GRACE_MS);

  const maturedSentRows = await db.outreachMessage.findMany({
    where: {
      deliveryState: "SENT",
      sentAt: { lt: cutoff },
      lead: { campaignId, deletedAt: null },
    },
    select: {
      deliveryState: true,
      sentAt: true,
      senderMailbox: {
        select: { lastDeliveryCheckedAt: true },
      },
      lead: {
        select: {
          campaign: {
            select: {
              senderMailbox: {
                select: { lastDeliveryCheckedAt: true },
              },
            },
          },
        },
      },
    },
  });

  return countEstimatedDeliveredMessages(
    maturedSentRows.map((row) => ({
      deliveryState: row.deliveryState,
      sentAt: row.sentAt,
      mailboxLastDeliveryCheckedAt:
        row.senderMailbox?.lastDeliveryCheckedAt ??
        row.lead.campaign.senderMailbox?.lastDeliveryCheckedAt ??
        null,
    })),
    now,
  );
}

