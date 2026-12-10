import test from "node:test";
import assert from "node:assert/strict";

import {
  ESTIMATED_DELIVERY_GRACE_MS,
  countCampaignEstimatedDelivered,
  countEstimatedDeliveredMessages,
  formatDeliveredLabel,
  isEstimatedDeliveredSentMessage,
} from "./estimated-delivery";

const now = new Date("2026-12-07T12:00:00.000Z");
const hoursAgo = (h: number) => new Date(now.getTime() - h * 60 * 60 * 1000);

test("unit: SMTP SENT message counts as estimated delivered only when sentAt < now - 24h AND lastDeliveryCheckedAt > sentAt + 24h", () => {
  // 1. Sent 30h ago, mailbox polled 1h ago (29h after send > 24h) -> included
  assert.equal(
    isEstimatedDeliveredSentMessage(
      {
        deliveryState: "SENT",
        sentAt: hoursAgo(30),
        mailboxLastDeliveryCheckedAt: hoursAgo(1),
      },
      now,
    ),
    true,
  );

  // 2. Sent 30h ago, but poller stopped 10h ago (only 20h after send <= 24h) -> excluded
  assert.equal(
    isEstimatedDeliveredSentMessage(
      {
        deliveryState: "SENT",
        sentAt: hoursAgo(30),
        mailboxLastDeliveryCheckedAt: hoursAgo(10),
      },
      now,
    ),
    false,
  );

  // 3. Sent 30h ago, mailbox never polled -> excluded
  assert.equal(
    isEstimatedDeliveredSentMessage(
      {
        deliveryState: "SENT",
        sentAt: hoursAgo(30),
        mailboxLastDeliveryCheckedAt: null,
      },
      now,
    ),
    false,
  );

  // 4. Sent 12h ago (< 24h old), even if mailbox was polled 1m ago -> excluded
  assert.equal(
    isEstimatedDeliveredSentMessage(
      {
        deliveryState: "SENT",
        sentAt: hoursAgo(12),
        mailboxLastDeliveryCheckedAt: hoursAgo(0.1),
      },
      now,
    ),
    false,
  );

  // 5. Strict inequalities at exact 24h boundary -> excluded
  const exact24hSent = new Date(now.getTime() - ESTIMATED_DELIVERY_GRACE_MS);
  assert.equal(
    isEstimatedDeliveredSentMessage(
      {
        deliveryState: "SENT",
        sentAt: exact24hSent,
        mailboxLastDeliveryCheckedAt: now,
      },
      now,
    ),
    false,
  );

  const sent36hAgo = hoursAgo(36);
  const checkedExactly24hAfterSend = new Date(sent36hAgo.getTime() + ESTIMATED_DELIVERY_GRACE_MS);
  assert.equal(
    isEstimatedDeliveredSentMessage(
      {
        deliveryState: "SENT",
        sentAt: sent36hAgo,
        mailboxLastDeliveryCheckedAt: checkedExactly24hAfterSend,
      },
      now,
    ),
    false,
  );

  // 6. Real DELIVERED / OPENED / REPLIED / BOUNCED rows do not count as estimated (kept separate, no double-count)
  for (const state of ["DELIVERED", "OPENED", "REPLIED", "BOUNCED"] as const) {
    assert.equal(
      isEstimatedDeliveredSentMessage(
        {
          deliveryState: state,
          sentAt: hoursAgo(48),
          mailboxLastDeliveryCheckedAt: hoursAgo(1),
        },
        now,
      ),
      false,
    );
  }
});

test("unit: countCampaignEstimatedDelivered never writes deliveredAt and formatDeliveredLabel uses 'Delivered (estimated)' when estimated > 0", async () => {
  assert.equal(formatDeliveredLabel(0), "Delivered");
  assert.equal(formatDeliveredLabel(1), "Delivered (estimated)");
  assert.equal(formatDeliveredLabel(8), "Delivered (estimated)");

  let updateCalled = false;
  const fakeDb = {
    outreachMessage: {
      findMany: async () => [
        // Covered by poll (>24h post-send) -> counted
        {
          deliveryState: "SENT",
          sentAt: hoursAgo(48),
          senderMailbox: { lastDeliveryCheckedAt: hoursAgo(2) },
          lead: { campaign: { senderMailbox: { lastDeliveryCheckedAt: hoursAgo(2) } } },
        },
        // Fallback to campaign.senderMailbox when message.senderMailbox is null -> counted
        {
          deliveryState: "SENT",
          sentAt: hoursAgo(36),
          senderMailbox: null,
          lead: { campaign: { senderMailbox: { lastDeliveryCheckedAt: hoursAgo(4) } } },
        },
        // Not covered by poll (lastDeliveryCheckedAt only 18h after send) -> excluded
        {
          deliveryState: "SENT",
          sentAt: hoursAgo(36),
          senderMailbox: { lastDeliveryCheckedAt: hoursAgo(18) },
          lead: { campaign: { senderMailbox: { lastDeliveryCheckedAt: hoursAgo(18) } } },
        },
      ],
      update: async () => {
        updateCalled = true;
      },
      updateMany: async () => {
        updateCalled = true;
      },
    },
  };

  const estimated = await countCampaignEstimatedDelivered(
    fakeDb as unknown as Parameters<typeof countCampaignEstimatedDelivered>[0],
    "camp-1",
    now,
  );
  assert.equal(estimated, 2);
  assert.equal(updateCalled, false);

  assert.equal(
    countEstimatedDeliveredMessages(
      [
        {
          deliveryState: "SENT",
          sentAt: hoursAgo(48),
          mailboxLastDeliveryCheckedAt: hoursAgo(2),
        },
        {
          deliveryState: "SENT",
          sentAt: hoursAgo(48),
          mailboxLastDeliveryCheckedAt: hoursAgo(30),
        },
      ],
      now,
    ),
    1,
  );
});

