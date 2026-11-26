/**
 * Phase 2 Real-DB Integration Tests — Shared Authorization, Unified Quota & Outbox
 *
 * Designed to run against a dedicated migrated test PostgreSQL database
 * (never production). Covers:
 *  - OUTREACH_MESSAGE (QUEUED+APPROVED & legacy VALIDATED) and REPLY target authorization
 *  - Missing / empty organizationId rejection
 *  - Cross-organization access blocking (OutreachMessage, Reply, SenderMailbox, SenderDomain)
 *  - Approval, compliance, suppression, and campaign status gates
 *  - Concurrent duplicate authorization protection
 *  - Mailbox and domain quota contention
 *  - Timezone-aware lazy daily resets (using getQuotaWindowStart / local midnight)
 *  - Warmup ramp daily cap enforcement
 *  - Reply quota enforcement (mailbox quota enforced, cold campaign cap does NOT block replies)
 *  - Atomic rollback (failed authorization leaves 0 QuotaReservations, 0 OutboxEvents, untouched targets)
 *  - Outbox idempotency + PII-minimal payload invariant + post-FAILED retry generation
 *  - manual-review.service.ts settlement using intent.operationId (not sendIntentId)
 */

import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import { prisma } from "../prisma";
import {
  authorizeAndCreateSendIntent,
  getQuotaWindowStart,
  settleQuotaReservation,
} from "./index";
import { processOperatorReviewAction } from "./manual-review.service";

interface OrgFixture {
  userId: string;
  orgId: string;
  domainId: string;
  mailboxId: string;
  campaignId: string;
  leadId: string;
}

const createdOrgIds: string[] = [];
const createdUserIds: string[] = [];

function verifiedEmailProof(email: string, verifiedAt = new Date()) {
  return {
    emailVerified: true,
    emailVerifiedAddress: email.toLowerCase(),
    emailVerifiedAt: verifiedAt,
    emailVerificationProvider: "ZEROBOUNCE" as const,
    emailValidationStatus: "VALID" as const,
  };
}

async function createOrgFixture(opts: {
  domainName?: string;
  mailboxDailyLimit?: number;
  domainDailyLimit?: number;
  campaignDailyLimit?: number;
  warmupEnabled?: boolean;
  mailboxTimezone?: string;
  mailboxCurrentSent?: number;
  mailboxLastResetAt?: Date;
} = {}): Promise<OrgFixture> {
  const uid = randomUUID().slice(0, 8);
  const user = await prisma.user.create({
    data: {
      email: `p2-${uid}@example.com`,
      passwordHash: "hash",
      firstName: "Phase2",
      lastName: "Tester",
    },
  });
  createdUserIds.push(user.id);

  const org = await prisma.organization.create({
    data: {
      name: `Phase2 Org ${uid}`,
      slug: `p2-org-${uid}`,
    },
  });
  createdOrgIds.push(org.id);

  const domainStr = opts.domainName ?? `p2-${uid}.example.com`;
  const domain = await prisma.senderDomain.create({
    data: {
      domain: domainStr,
      dailyLimit: opts.domainDailyLimit ?? 50,
      currentSent: 0,
      warmupEnabled: opts.warmupEnabled ?? false,
      timezone: "UTC",
      orgId: org.id,
      createdById: user.id,
    },
  });

  const mailbox = await prisma.senderMailbox.create({
    data: {
      label: `Mailbox ${uid}`,
      providerType: "SMTP",
      credentials: {},
      emailAddress: `sender-${uid}@${domainStr}`,
      dailyLimit: opts.mailboxDailyLimit ?? 10,
      currentSent: opts.mailboxCurrentSent ?? 0,
      lastResetAt: opts.mailboxLastResetAt ?? new Date(),
      timezone: opts.mailboxTimezone ?? "UTC",
      warmupEnabled: opts.warmupEnabled ?? false,
      orgId: org.id,
      createdById: user.id,
    },
  });

  const campaign = await prisma.campaign.create({
    data: {
      name: `Phase2 Campaign ${uid}`,
      icpDescription: "Phase 2 test ICP",
      status: "QUEUED",
      dailySendLimit: opts.campaignDailyLimit ?? 25,
      senderDomainId: domain.id,
      senderMailboxId: mailbox.id,
      orgId: org.id,
      createdById: user.id,
    },
  });

  const leadEmail = `prospect-${uid}@client.example.org`;
  const lead = await prisma.lead.create({
    data: {
      companyName: `Acme ${uid}`,
      email: leadEmail,
      ...verifiedEmailProof(leadEmail),
      leadState: "SEND_ELIGIBLE",
      campaignId: campaign.id,
    },
  });

  return {
    userId: user.id,
    orgId: org.id,
    domainId: domain.id,
    mailboxId: mailbox.id,
    campaignId: campaign.id,
    leadId: lead.id,
  };
}

describe("Phase 2 — Shared Authorization, Unified Quota & Transactional Outbox", () => {
  let fxA: OrgFixture;
  let fxB: OrgFixture;

  before(async () => {
    const dbCheck = await prisma.$queryRaw<Array<{ db: string }>>`SELECT current_database() AS db`;
    const dbName = dbCheck[0]?.db ?? "";
    assert.ok(
      dbName !== "app" && dbName !== "postgres" && dbName.includes("test"),
      `Refusing to run Phase 2 DB test against non-test database: "${dbName}"`,
    );

    fxA = await createOrgFixture({ mailboxDailyLimit: 20, domainDailyLimit: 20, campaignDailyLimit: 20 });
    fxB = await createOrgFixture({ mailboxDailyLimit: 20, domainDailyLimit: 20, campaignDailyLimit: 20 });
  });

  after(async () => {
    for (const orgId of createdOrgIds) {
      await prisma.outboxEvent.deleteMany({ where: { organizationId: orgId } }).catch(() => null);
      await prisma.sendIntent.deleteMany({ where: { organizationId: orgId } }).catch(() => null);
      await prisma.quotaReservation.deleteMany({
        where: { operationId: { startsWith: "op_p2_" } },
      }).catch(() => null);
    }
    // FK-safe teardown for campaigns, leads, mailboxes, domains, orgs, users
    const campaigns = await prisma.campaign.findMany({
      where: { orgId: { in: createdOrgIds } },
      select: { id: true },
    });
    const campaignIds = campaigns.map((c) => c.id);
    if (campaignIds.length > 0) {
      await prisma.sendIntent.deleteMany({ where: { campaignId: { in: campaignIds } } }).catch(() => null);
      await prisma.reply.deleteMany({ where: { lead: { campaignId: { in: campaignIds } } } }).catch(() => null);
      await prisma.outreachMessage.deleteMany({ where: { lead: { campaignId: { in: campaignIds } } } }).catch(() => null);
      await prisma.lead.deleteMany({ where: { campaignId: { in: campaignIds } } }).catch(() => null);
      await prisma.campaign.deleteMany({ where: { id: { in: campaignIds } } }).catch(() => null);
    }
    await prisma.suppression.deleteMany({ where: { orgId: { in: createdOrgIds } } }).catch(() => null);
    await prisma.senderMailbox.deleteMany({ where: { orgId: { in: createdOrgIds } } }).catch(() => null);
    await prisma.senderDomain.deleteMany({ where: { orgId: { in: createdOrgIds } } }).catch(() => null);
    await prisma.organization.deleteMany({ where: { id: { in: createdOrgIds } } }).catch(() => null);
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => null);
    await prisma.$disconnect();
  });

  test("1. Both target types: OUTREACH_MESSAGE (QUEUED+APPROVED) and REPLY authorize cleanly", async () => {
    const msg = await prisma.outreachMessage.create({
      data: {
        leadId: fxA.leadId,
        subject: "Confidential Subject Line",
        body: "Sensitive body content",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });

    const opOutreach = `op_p2_${randomUUID()}`;
    const resOutreach = await authorizeAndCreateSendIntent({
      operationId: opOutreach,
      organizationId: fxA.orgId,
      targetType: "OUTREACH_MESSAGE",
      outreachMessageId: msg.id,
      leadId: fxA.leadId,
      campaignId: fxA.campaignId,
      mailboxId: fxA.mailboxId,
      idempotencyKey: `p2_outreach_${msg.id}`,
      sequenceStep: 1,
    });

    assert.equal(resOutreach.success, true);
    if (!resOutreach.success) return;

    const intentOutreach = await prisma.sendIntent.findUnique({ where: { id: resOutreach.sendIntentId } });
    assert.equal(intentOutreach?.targetType, "OUTREACH_MESSAGE");
    assert.equal(intentOutreach?.organizationId, fxA.orgId);
    assert.equal(intentOutreach?.outreachMessageId, msg.id);
    assert.equal(intentOutreach?.replyId, null);

    const outRes = await prisma.quotaReservation.findMany({ where: { operationId: opOutreach } });
    assert.equal(outRes.length, 3); // MAILBOX + DOMAIN + CAMPAIGN

    // REPLY target referencing that sent/created outreachMessage
    const reply = await prisma.reply.create({
      data: {
        outreachMessageId: msg.id,
        leadId: fxA.leadId,
        body: "Sounds interesting, when can we talk?",
        intent: "POSITIVE",
        draftSubject: "Re: Confidential Subject Line",
        draftBody: "How about Tuesday at 2pm?",
      },
    });

    const opReply = `op_p2_${randomUUID()}`;
    const resReply = await authorizeAndCreateSendIntent({
      operationId: opReply,
      organizationId: fxA.orgId,
      targetType: "REPLY",
      replyId: reply.id,
      mailboxId: fxA.mailboxId,
      idempotencyKey: `p2_reply_${reply.id}`,
      sentByUserId: fxA.userId,
    });

    assert.equal(resReply.success, true);
    if (!resReply.success) return;

    const updatedReply = await prisma.reply.findUnique({ where: { id: reply.id } });
    assert.equal(updatedReply?.draftDeliveryState, "AUTHORIZED");
    assert.equal(updatedReply?.draftSentAt, null); // Never prematurely marked sent!
    assert.equal(updatedReply?.draftSentBy, fxA.userId);

    const intentReply = await prisma.sendIntent.findUnique({ where: { id: resReply.sendIntentId } });
    assert.equal(intentReply?.targetType, "REPLY");
    assert.equal(intentReply?.replyId, reply.id);
    assert.equal(intentReply?.outreachMessageId, null);
    assert.equal(intentReply?.sequenceStep, null);

    const replyRes = await prisma.quotaReservation.findMany({ where: { operationId: opReply } });
    assert.equal(replyRes.length, 2); // MAILBOX + DOMAIN only (no CAMPAIGN cap reservation)
  });

  test("2. Missing organizationId fails atomically with no SendIntent, reservation, or outbox event", async () => {
    const msg = await prisma.outreachMessage.create({
      data: {
        leadId: fxA.leadId,
        subject: "Org Required",
        body: "Body",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });
    const op = `op_p2_${randomUUID()}`;
    const res = await authorizeAndCreateSendIntent({
      operationId: op,
      organizationId: "",
      outreachMessageId: msg.id,
      mailboxId: fxA.mailboxId,
      idempotencyKey: `p2_missing_org_${msg.id}`,
    });

    assert.equal(res.success, false);
    if (!res.success) assert.equal(res.reason, "ORGANIZATION_ID_REQUIRED");

    assert.equal(await prisma.quotaReservation.count({ where: { operationId: op } }), 0);
    assert.equal(await prisma.outboxEvent.count({ where: { operationId: op } }), 0);
  });

  test("3. Cross-organization access attempts are blocked across target, mailbox, and domain", async () => {
    const msgA = await prisma.outreachMessage.create({
      data: {
        leadId: fxA.leadId,
        subject: "Tenant A Msg",
        body: "Body",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });
    const replyA = await prisma.reply.create({
      data: {
        outreachMessageId: msgA.id,
        leadId: fxA.leadId,
        body: "Inbound",
        draftSubject: "Re: Tenant A",
        draftBody: "Draft reply",
      },
    });

    // Org B tries to send Org A's outreach message
    const crossOutreach = await authorizeAndCreateSendIntent({
      operationId: `op_p2_${randomUUID()}`,
      organizationId: fxB.orgId,
      outreachMessageId: msgA.id,
      mailboxId: fxB.mailboxId,
      idempotencyKey: `p2_cross_out_${msgA.id}`,
    });
    assert.equal(crossOutreach.success, false);
    if (!crossOutreach.success) assert.match(crossOutreach.reason, /CROSS_ORGANIZATION_FORBIDDEN/);

    // Org B tries to send Org A's reply
    const crossReply = await authorizeAndCreateSendIntent({
      operationId: `op_p2_${randomUUID()}`,
      organizationId: fxB.orgId,
      targetType: "REPLY",
      replyId: replyA.id,
      mailboxId: fxB.mailboxId,
      idempotencyKey: `p2_cross_rep_${replyA.id}`,
    });
    assert.equal(crossReply.success, false);
    if (!crossReply.success) assert.match(crossReply.reason, /CROSS_ORGANIZATION_FORBIDDEN/);

    // Org A tries to use Org B's mailbox
    const crossMailbox = await authorizeAndCreateSendIntent({
      operationId: `op_p2_${randomUUID()}`,
      organizationId: fxA.orgId,
      outreachMessageId: msgA.id,
      mailboxId: fxB.mailboxId,
      idempotencyKey: `p2_cross_mb_${msgA.id}`,
    });
    assert.equal(crossMailbox.success, false);
    if (!crossMailbox.success) assert.match(crossMailbox.reason, /CROSS_ORGANIZATION_MAILBOX_FORBIDDEN/);
  });

  test("4. Suppression, approval, compliance, and campaign eligibility checks reject cleanly", async () => {
    const fxGate = await createOrgFixture({ mailboxDailyLimit: 10, domainDailyLimit: 10 });

    // PENDING approval blocked
    const pendingMsg = await prisma.outreachMessage.create({
      data: {
        leadId: fxGate.leadId,
        subject: "Pending",
        body: "Body",
        approvalStatus: "PENDING",
        deliveryState: "QUEUED",
      },
    });
    const r1 = await authorizeAndCreateSendIntent({
      operationId: `op_p2_${randomUUID()}`,
      organizationId: fxGate.orgId,
      outreachMessageId: pendingMsg.id,
      mailboxId: fxGate.mailboxId,
      idempotencyKey: `p2_pending_${pendingMsg.id}`,
    });
    assert.equal(r1.success, false);

    // Compliance BLOCKED rejected even if APPROVED+QUEUED
    const blockedMsg = await prisma.outreachMessage.create({
      data: {
        leadId: fxGate.leadId,
        subject: "Blocked",
        body: "Body",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
        complianceStatus: "BLOCKED",
      },
    });
    const r2 = await authorizeAndCreateSendIntent({
      operationId: `op_p2_${randomUUID()}`,
      organizationId: fxGate.orgId,
      outreachMessageId: blockedMsg.id,
      mailboxId: fxGate.mailboxId,
      idempotencyKey: `p2_blocked_${blockedMsg.id}`,
    });
    assert.equal(r2.success, false);
    if (!r2.success) assert.equal(r2.reason, "COMPLIANCE_BLOCKED");

    // Org domain suppression blocks send
    await prisma.suppression.create({
      data: {
        domain: "client.example.org",
        reason: "OPT_OUT_DOMAIN",
        orgId: fxGate.orgId,
      },
    });
    const okMsg = await prisma.outreachMessage.create({
      data: {
        leadId: fxGate.leadId,
        subject: "Valid",
        body: "Body",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });
    const r3 = await authorizeAndCreateSendIntent({
      operationId: `op_p2_${randomUUID()}`,
      organizationId: fxGate.orgId,
      outreachMessageId: okMsg.id,
      mailboxId: fxGate.mailboxId,
      idempotencyKey: `p2_supp_${okMsg.id}`,
    });
    assert.equal(r3.success, false);
    if (!r3.success) assert.match(r3.reason, /LEAD_SUPPRESSED/);
  });

  test("5. Duplicate concurrent authorization allows strictly one winner", async () => {
    const fxDup = await createOrgFixture();
    const msg = await prisma.outreachMessage.create({
      data: {
        leadId: fxDup.leadId,
        subject: "Concurrent Target",
        body: "Body",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        authorizeAndCreateSendIntent({
          operationId: `op_p2_${randomUUID()}`,
          organizationId: fxDup.orgId,
          outreachMessageId: msg.id,
          mailboxId: fxDup.mailboxId,
          idempotencyKey: `p2_conc_dup_${msg.id}_${idx}`,
        }),
      ),
    );

    const successes = results.filter((r) => r.success);
    const failures = results.filter((r) => !r.success);
    assert.equal(successes.length, 1);
    assert.equal(failures.length, 4);
    assert.equal(
      await prisma.sendIntent.count({ where: { outreachMessageId: msg.id } }),
      1,
    );
  });

  test("6. Mailbox & domain quota contention prevents over-allocation under concurrency", async () => {
    const fxQuota = await createOrgFixture({
      mailboxDailyLimit: 5,
      domainDailyLimit: 2,
      campaignDailyLimit: 20,
    });

    const leads = await Promise.all(
      Array.from({ length: 6 }, (_, i) => {
        const email = `lead-${i}-${randomUUID().slice(0, 6)}@buyer.example.net`;
        return prisma.lead.create({
          data: {
            companyName: `Co ${i}`,
            email,
            ...verifiedEmailProof(email),
            leadState: "SEND_ELIGIBLE",
            campaignId: fxQuota.campaignId,
          },
        });
      }),
    );

    const msgs = await Promise.all(
      leads.map((lead, i) =>
        prisma.outreachMessage.create({
          data: {
            leadId: lead.id,
            subject: `Subj ${i}`,
            body: `Body ${i}`,
            approvalStatus: "APPROVED",
            deliveryState: "QUEUED",
          },
        }),
      ),
    );

    const results = await Promise.all(
      msgs.map((msg) =>
        authorizeAndCreateSendIntent({
          operationId: `op_p2_${randomUUID()}`,
          organizationId: fxQuota.orgId,
          outreachMessageId: msg.id,
          mailboxId: fxQuota.mailboxId,
          idempotencyKey: `p2_domain_cap_${msg.id}`,
        }),
      ),
    );

    const succeeded = results.filter((r) => r.success);
    const failed = results.filter((r) => !r.success);
    assert.equal(succeeded.length, 2); // Tighter SenderDomain dailyLimit = 2 enforced!
    assert.equal(failed.length, 4);

    // Failed authorizations must leave ZERO reservations on the failed operations
    const mbReserved = await prisma.quotaReservation.count({
      where: { scope: "MAILBOX", scopeId: fxQuota.mailboxId, status: "RESERVED" },
    });
    const domReserved = await prisma.quotaReservation.count({
      where: { scope: "DOMAIN", scopeId: fxQuota.domainId, status: "RESERVED" },
    });
    assert.equal(mbReserved, 2);
    assert.equal(domReserved, 2);
  });

  test("7. Timezone-aware lazy reset resets stale yesterday count inside authorization", async () => {
    const laMidnight = getQuotaWindowStart("America/Los_Angeles");
    const beforeLocalMidnight = new Date(laMidnight.getTime() - 60_000);

    const fxTz = await createOrgFixture({
      mailboxDailyLimit: 1,
      domainDailyLimit: 5,
      campaignDailyLimit: 5,
      mailboxTimezone: "America/Los_Angeles",
      mailboxCurrentSent: 1,
      mailboxLastResetAt: beforeLocalMidnight,
    });

    const msg = await prisma.outreachMessage.create({
      data: {
        leadId: fxTz.leadId,
        subject: "After LA Midnight",
        body: "Body",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });

    const res = await authorizeAndCreateSendIntent({
      operationId: `op_p2_${randomUUID()}`,
      organizationId: fxTz.orgId,
      outreachMessageId: msg.id,
      mailboxId: fxTz.mailboxId,
      idempotencyKey: `p2_tz_${msg.id}`,
    });

    assert.equal(res.success, true);

    const mb = await prisma.senderMailbox.findUnique({ where: { id: fxTz.mailboxId } });
    // currentSent reset to 0 lazily, and NOT incremented before CONSUMED!
    assert.equal(mb?.currentSent, 0);
  });

  test("8. Warmup ramp cap blocks 6th authorization on fresh mailbox even with high dailyLimit=50", async () => {
    const fxWarmup = await createOrgFixture({
      mailboxDailyLimit: 50,
      domainDailyLimit: 100,
      campaignDailyLimit: 100,
      warmupEnabled: true,
    });

    const leads = await Promise.all(
      Array.from({ length: 6 }, (_, i) => {
        const email = `warm-${i}-${randomUUID().slice(0, 6)}@warm.example.org`;
        return prisma.lead.create({
          data: {
            companyName: `Warm ${i}`,
            email,
            ...verifiedEmailProof(email),
            leadState: "SEND_ELIGIBLE",
            campaignId: fxWarmup.campaignId,
          },
        });
      }),
    );
    const msgs = await Promise.all(
      leads.map((l) =>
        prisma.outreachMessage.create({
          data: {
            leadId: l.id,
            subject: "Warmup Test",
            body: "Body",
            approvalStatus: "APPROVED",
            deliveryState: "QUEUED",
          },
        }),
      ),
    );

    const outcomes: boolean[] = [];
    for (const msg of msgs) {
      const r = await authorizeAndCreateSendIntent({
        operationId: `op_p2_${randomUUID()}`,
        organizationId: fxWarmup.orgId,
        outreachMessageId: msg.id,
        mailboxId: fxWarmup.mailboxId,
        idempotencyKey: `p2_warm_${msg.id}`,
      });
      outcomes.push(r.success);
    }

    assert.deepEqual(outcomes, [true, true, true, true, true, false]);
  });

  test("9. Replies bypass cold campaign cap but strictly enforce mailbox quota", async () => {
    const fxReplyQuota = await createOrgFixture({
      mailboxDailyLimit: 2,
      domainDailyLimit: 10,
      campaignDailyLimit: 1, // Cold campaign cap = 1
    });

    const lead2Email = `lead2-${randomUUID().slice(0, 6)}@buyer.example.org`;
    const lead2 = await prisma.lead.create({
      data: {
        companyName: "Lead 2",
        email: lead2Email,
        ...verifiedEmailProof(lead2Email),
        leadState: "SEND_ELIGIBLE",
        campaignId: fxReplyQuota.campaignId,
      },
    });

    const msg1 = await prisma.outreachMessage.create({
      data: {
        leadId: fxReplyQuota.leadId,
        subject: "Cold 1",
        body: "Body 1",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });
    const msg2 = await prisma.outreachMessage.create({
      data: {
        leadId: lead2.id,
        subject: "Cold 2",
        body: "Body 2",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });

    // Uses 1/1 campaign quota and 1/2 mailbox quota
    const cold1 = await authorizeAndCreateSendIntent({
      operationId: `op_p2_${randomUUID()}`,
      organizationId: fxReplyQuota.orgId,
      outreachMessageId: msg1.id,
      mailboxId: fxReplyQuota.mailboxId,
      idempotencyKey: `p2_rq_c1_${msg1.id}`,
    });
    assert.equal(cold1.success, true);

    // 2nd cold outreach blocked by campaign cap = 1
    const opFailedCold = `op_p2_${randomUUID()}`;
    const cold2 = await authorizeAndCreateSendIntent({
      operationId: opFailedCold,
      organizationId: fxReplyQuota.orgId,
      outreachMessageId: msg2.id,
      mailboxId: fxReplyQuota.mailboxId,
      idempotencyKey: `p2_rq_c2_${msg2.id}`,
    });
    assert.equal(cold2.success, false);
    if (!cold2.success) assert.match(cold2.reason, /CAMPAIGN_QUOTA_EXCEEDED/);
    // Rollback check: NO orphaned MAILBOX or DOMAIN reservation left by failed campaign check!
    assert.equal(await prisma.quotaReservation.count({ where: { operationId: opFailedCold } }), 0);

    // Reply 1 succeeds despite exhausted cold campaign cap (uses 2/2 mailbox quota)
    const reply1 = await prisma.reply.create({
      data: {
        outreachMessageId: msg1.id,
        leadId: fxReplyQuota.leadId,
        body: "Yes please send pricing",
        draftSubject: "Re: Cold 1",
        draftBody: "Here is pricing",
      },
    });
    const repRes1 = await authorizeAndCreateSendIntent({
      operationId: `op_p2_${randomUUID()}`,
      organizationId: fxReplyQuota.orgId,
      targetType: "REPLY",
      replyId: reply1.id,
      mailboxId: fxReplyQuota.mailboxId,
      idempotencyKey: `p2_rq_r1_${reply1.id}`,
    });
    assert.equal(repRes1.success, true);

    // Reply 2 fails because mailbox quota (2/2) is now exhausted!
    const reply2 = await prisma.reply.create({
      data: {
        outreachMessageId: msg2.id,
        leadId: lead2.id,
        body: "Tell me more",
        draftSubject: "Re: Cold 2",
        draftBody: "Happy to explain",
      },
    });
    const repRes2 = await authorizeAndCreateSendIntent({
      operationId: `op_p2_${randomUUID()}`,
      organizationId: fxReplyQuota.orgId,
      targetType: "REPLY",
      replyId: reply2.id,
      mailboxId: fxReplyQuota.mailboxId,
      idempotencyKey: `p2_rq_r2_${reply2.id}`,
    });
    assert.equal(repRes2.success, false);
    if (!repRes2.success) assert.match(repRes2.reason, /MAILBOX_QUOTA_EXCEEDED/);
  });

  test("10. Outbox idempotency, PII minimalism, post-FAILED retry, and manual-review settlement", async () => {
    const fxIdemp = await createOrgFixture({ mailboxDailyLimit: 5, domainDailyLimit: 5 });
    const msg = await prisma.outreachMessage.create({
      data: {
        leadId: fxIdemp.leadId,
        subject: "SECRET SUBJECT SHOULD NOT BE IN OUTBOX",
        body: "SECRET BODY SHOULD NOT BE IN OUTBOX",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });

    const op1 = `op_p2_${randomUUID()}`;
    const key1 = `p2_idemp_${msg.id}_g1`;

    const first = await authorizeAndCreateSendIntent({
      operationId: op1,
      organizationId: fxIdemp.orgId,
      outreachMessageId: msg.id,
      mailboxId: fxIdemp.mailboxId,
      idempotencyKey: key1,
    });
    const replay = await authorizeAndCreateSendIntent({
      operationId: op1,
      organizationId: fxIdemp.orgId,
      outreachMessageId: msg.id,
      mailboxId: fxIdemp.mailboxId,
      idempotencyKey: key1,
    });

    assert.equal(first.success, true);
    assert.equal(replay.success, true);
    if (!first.success || !replay.success) return;
    assert.equal(first.sendIntentId, replay.sendIntentId);
    assert.equal(replay.alreadyExisted, true);

    const outbox = await prisma.outboxEvent.findMany({ where: { operationId: op1 } });
    assert.equal(outbox.length, 1);
    const payloadStr = JSON.stringify(outbox[0]!.payload);
    assert.equal(payloadStr.includes("SECRET SUBJECT"), false);
    assert.equal(payloadStr.includes("SECRET BODY"), false);
    assert.equal(payloadStr.includes("prospect-"), false); // No raw email PII in payload

    // Move intent to UNKNOWN then verify manual-review settles QuotaReservation via intent.operationId!
    await prisma.sendIntent.update({
      where: { id: first.sendIntentId },
      data: { status: "UNKNOWN", version: 2 },
    });

    const reviewRes = await processOperatorReviewAction({
      sendIntentId: first.sendIntentId,
      organizationId: fxIdemp.orgId,
      operatorId: fxIdemp.userId,
      action: "CONFIRM_NOT_SENT",
      reason: "Provider confirmed never received",
    });
    assert.equal(reviewRes.success, true);
    assert.equal(reviewRes.newState, "FAILED");
    const failedIntent = await prisma.sendIntent.findUnique({ where: { id: first.sendIntentId } });
    assert.equal(failedIntent?.status, "FAILED");

    const settledRes = await prisma.quotaReservation.findMany({ where: { operationId: op1 } });
    assert.ok(settledRes.length >= 2);
    assert.ok(settledRes.every((r) => r.status === "RELEASED"));

    // Reset target message to QUEUED+APPROVED and confirm partial unique index allows retry gen 2!
    await prisma.outreachMessage.update({
      where: { id: msg.id },
      data: { deliveryState: "QUEUED", approvalStatus: "APPROVED" },
    });
    const retryOp = `op_p2_${randomUUID()}`;
    const retryRes = await authorizeAndCreateSendIntent({
      operationId: retryOp,
      organizationId: fxIdemp.orgId,
      outreachMessageId: msg.id,
      mailboxId: fxIdemp.mailboxId,
      idempotencyKey: `p2_idemp_${msg.id}_g2`,
      attemptGeneration: 2,
    });
    assert.equal(retryRes.success, true);
    if (retryRes.success) {
      assert.notEqual(retryRes.sendIntentId, first.sendIntentId);
      // Verify CONFIRM_SENT also routes through HUMAN_REVIEW -> ACCEPTED and settles CONSUMED once via intent.operationId.
      const mbBefore = await prisma.senderMailbox.findUnique({ where: { id: fxIdemp.mailboxId } });
      await prisma.sendIntent.update({
        where: { id: retryRes.sendIntentId },
        data: { status: "UNKNOWN", version: 2 },
      });
      const confirmSentRes = await processOperatorReviewAction({
        sendIntentId: retryRes.sendIntentId,
        organizationId: fxIdemp.orgId,
        operatorId: fxIdemp.userId,
        action: "CONFIRM_SENT",
        reason: "Provider webhook confirmed acceptance",
      });
      assert.equal(confirmSentRes.success, true);
      assert.equal(confirmSentRes.newState, "ACCEPTED");
      const mbAfter = await prisma.senderMailbox.findUnique({ where: { id: fxIdemp.mailboxId } });
      assert.equal(mbAfter!.currentSent, mbBefore!.currentSent + 1);
    }
  });
});

