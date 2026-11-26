/**
 * Phase 4 Real-DB Integration Tests — Autopilot Migration
 *
 * Strictly verifies DB identity (`app_phase2_test` / non-production test DB) before execution.
 * Covers all three migrated Autopilot paths + cross-cutting fixes:
 *   1. Initial Autopilot Outreach (`postReviewRouter` + `runSendAgent` + multi-mailbox pool +
 *      durable `scheduledFor` stagger without sleep + Outbox relay + Phase 3 dispatch + convergence
 *      excluding suppressed/disqualified leads + idempotent re-run)
 *   2. Send-Window Boundary Deferral + UNKNOWN / HUMAN_REVIEW Escalation Convergence
 *   3. Automated Follow-Ups (`runFollowUpAgent`) on `COMPLETED` campaigns, OOO/reply/in-flight guards,
 *      shared `runReviewAgent` -> `runSendAgent` -> Phase 2 -> Phase 3 dispatch, and direct manual guard
 *   4. Email Sequences (`runEmailSequenceAgent`) passing through `runReviewAgent`/`runComplianceAgent`
 *      (`PENDING+DRAFT`, `null` self-scores), blocking compliance violations, skipping replied/suppressed
 *      leads, scheduling next steps only on clean approvals, and dispatching via shared Phase 2/3 pipeline
 */

import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import { prisma } from "../prisma";
import { redis } from "../ioredis";
import { encryptJson } from "../mail/crypto";
import type { MailProvider, SmtpCredentials } from "../mail";
import {
  authorizeAndCreateSendIntent,
  dispatchSendIntent,
  sweepOutboxEvents,
  sweepUnknownIntents,
} from "./index";
import { evaluateCampaignConvergence } from "./campaign-convergence.engine";
import { runSendAgent } from "../../modules/gemini/send.agent";
import { runFollowUpAgent } from "../../modules/gemini/followup.agent";
import { runEmailSequenceAgent } from "../../modules/gemini/email-sequence.agent";
import { runComplianceAgent } from "../../modules/gemini/compliance.agent";
import { postReviewRouter, type CampaignState } from "../../modules/gemini/orchestration.graph";
import { getCampaignPreflight } from "../../modules/campaigns/campaigns.service";
import {
  approveOutreachMessage,
  editOutreachMessage,
  sendOutreachMessage,
} from "../../modules/messages/message.service";
import { sendReplyDraft } from "../../modules/replies/replies.services";

interface MultiMailboxFixture {
  userId: string;
  orgId: string;
  domainId: string;
  mailboxIds: string[];
  campaignId: string;
  domainName: string;
}

const createdOrgIds: string[] = [];
const createdUserIds: string[] = [];
const createdRedisKeys: string[] = [];

function verifiedEmailProof(email: string, verifiedAt = new Date()) {
  return {
    emailVerified: true,
    emailVerifiedAddress: email.toLowerCase(),
    emailVerifiedAt: verifiedAt,
    emailVerificationProvider: "ZEROBOUNCE" as const,
    emailValidationStatus: "VALID" as const,
  };
}

async function createMultiMailboxFixture(opts: {
  campaignStatus: "QUEUED" | "SENDING" | "COMPLETED";
  mailboxConfigs?: Array<{ dailyLimit: number; emailPrefix?: string }>;
  campaignDailyLimit?: number;
  useLegacySingleMailbox?: boolean;
  sendWindowStart?: number;
  sendWindowEnd?: number;
  sendWindowDays?: number[];
  timezone?: string;
  followUpDelayDays?: number;
  followUpMaxSteps?: number;
  catchAllPolicy?: "SKIP" | "SEND" | "HOLD";
  completedAt?: Date | null;
}): Promise<MultiMailboxFixture> {
  const uid = randomUUID().slice(0, 8);
  const userId = `user_p4_${uid}`;
  const orgId = `org_p4_${uid}`;
  const domainId = `dom_p4_${uid}`;
  const campaignId = `camp_p4_${uid}`;
  const domainName = `p4-${uid}.example.test`;

  await prisma.user.create({
    data: {
      id: userId,
      email: `user_p4_${uid}@example.com`,
      passwordHash: "hash",
      firstName: "Phase4",
      lastName: "Tester",
    },
  });
  createdUserIds.push(userId);

  await prisma.organization.create({
    data: { id: orgId, name: `Phase 4 Org ${uid}`, slug: `p4-org-${uid}` },
  });
  createdOrgIds.push(orgId);

  await prisma.brandSettings.create({
    data: {
      userId,
      senderName: "Phase4 Sender",
      companyName: "Phase4 Corp",
      unsubscribeText: "Reply 'unsubscribe' to opt out.",
    },
  });

  await prisma.senderDomain.create({
    data: {
      id: domainId,
      orgId,
      createdById: userId,
      domain: domainName,
      dailyLimit: 200,
      baseDailyLimit: 200,
      warmupEnabled: false,
      warmupState: "STABLE",
      health: "HEALTHY",
      timezone: "UTC",
      lastResetAt: new Date(),
      spfValid: true,
      dkimValid: true,
      dmarcValid: true,
      dkimSelector: "selector1",
      dkimPublicKey: "v=DKIM1; k=rsa; p=MIIBIjANBg",
      dnsCheckedAt: new Date(),
    },
  });

  const configs = opts.mailboxConfigs ?? [{ dailyLimit: 25 }];
  const mailboxIds: string[] = [];

  for (let i = 0; i < configs.length; i++) {
    const cfg = configs[i]!;
    const mailboxId = `mb_p4_${uid}_${i}`;
    const emailAddress = `${cfg.emailPrefix ?? `sender${i}`}@${domainName}`;
    const creds = encryptJson({
      type: "SMTP",
      smtpHost: "smtp.example.test",
      smtpPort: 587,
      secure: false,
      username: emailAddress,
      password: "secret-smtp-password",
    } satisfies SmtpCredentials);

    await prisma.senderMailbox.create({
      data: {
        id: mailboxId,
        orgId,
        createdById: userId,
        label: `Mailbox ${uid} #${i}`,
        providerType: "SMTP",
        credentials: creds,
        emailAddress,
        dailyLimit: cfg.dailyLimit,
        baseDailyLimit: cfg.dailyLimit,
        warmupEnabled: false,
        warmupState: "STABLE",
        health: "HEALTHY",
        timezone: "UTC",
        lastResetAt: new Date(),
        spfValid: true,
        dkimValid: true,
        dmarcValid: true,
        dkimSelector: "selector1",
        dnsCheckedAt: new Date(),
      },
    });
    mailboxIds.push(mailboxId);
  }

  await prisma.campaign.create({
    data: {
      id: campaignId,
      orgId,
      createdById: userId,
      name: `Phase 4 Campaign ${uid}`,
      icpDescription: "B2B SaaS Engineering Leaders",
      status: opts.campaignStatus,
      completedAt: opts.completedAt ?? (opts.campaignStatus === "COMPLETED" ? new Date() : null),
      dailySendLimit: opts.campaignDailyLimit ?? 50,
      senderDomainId: domainId,
      senderMailboxId: opts.useLegacySingleMailbox ? mailboxIds[0]! : null,
      senderMailboxes: {
        connect: mailboxIds.map((id) => ({ id })),
      },
      sendWindowStart: opts.sendWindowStart ?? 0,
      sendWindowEnd: opts.sendWindowEnd ?? 24,
      sendWindowDays: opts.sendWindowDays ?? [1, 2, 3, 4, 5, 6, 7],
      timezone: opts.timezone ?? "UTC",
      followUpDelayDays: opts.followUpDelayDays ?? 2,
      followUpMaxSteps: opts.followUpMaxSteps ?? 2,
      catchAllPolicy: opts.catchAllPolicy ?? "SKIP",
    },
  });

  return { userId, orgId, domainId, mailboxIds, campaignId, domainName };
}

function makeFakeProvider(overrides: Partial<MailProvider> = {}): MailProvider {
  return {
    type: "SMTP",
    getCapabilities: () => ({
      supportsIdempotency: false,
      supportsLookup: false,
      reconciliationStrategy: "MANUAL_REVIEW",
    }),
    sendEmail: async (p) => ({ success: true, externalId: p.messageId ?? `ext_${randomUUID()}` }),
    fetchReplies: async () => [],
    verify: async () => true,
    ...overrides,
  };
}

describe("Phase 4 Integration — Autopilot Outreach, Follow-Ups & Sequences", () => {
  before(async () => {
    const dbRows = await prisma.$queryRaw<Array<{ current_database: string }>>`
      SELECT current_database()::text AS "current_database"
    `;
    const dbName = dbRows[0]?.current_database ?? "";
    assert.ok(
      dbName !== "app" && dbName !== "postgres" && dbName.includes("test"),
      `Refusing to run Phase 4 DB test against non-test database: "${dbName}"`,
    );
  });

  after(async () => {
    for (const key of createdRedisKeys) {
      await redis.del(key).catch(() => null);
    }
    for (const orgId of createdOrgIds) {
      await prisma.outboxEvent.deleteMany({ where: { organizationId: orgId } }).catch(() => null);
      await prisma.sendIntent.deleteMany({ where: { organizationId: orgId } }).catch(() => null);
    }
    await prisma.quotaReservation.deleteMany({ where: { operationId: { startsWith: "send:camp_p4_" } } }).catch(() => null);
    await prisma.quotaReservation.deleteMany({ where: { operationId: { startsWith: "op_p4_" } } }).catch(() => null);
    await prisma.quotaReservation.deleteMany({ where: { operationId: { startsWith: "op:manual:" } } }).catch(() => null);
    await prisma.quotaReservation.deleteMany({ where: { operationId: { startsWith: "op:reply:" } } }).catch(() => null);
    const campaigns = await prisma.campaign.findMany({
      where: { orgId: { in: createdOrgIds } },
      select: { id: true },
    });
    const campaignIds = campaigns.map((c) => c.id);
    if (campaignIds.length > 0) {
      await prisma.sendIntent.deleteMany({ where: { campaignId: { in: campaignIds } } }).catch(() => null);
      await prisma.leadStepStatus.deleteMany({ where: { lead: { campaignId: { in: campaignIds } } } }).catch(() => null);
      await prisma.sequenceStep.deleteMany({ where: { campaignId: { in: campaignIds } } }).catch(() => null);
      await prisma.reply.deleteMany({ where: { lead: { campaignId: { in: campaignIds } } } }).catch(() => null);
      await prisma.outreachMessage.deleteMany({ where: { lead: { campaignId: { in: campaignIds } } } }).catch(() => null);
      await prisma.leadJourneyEvent.deleteMany({ where: { lead: { campaignId: { in: campaignIds } } } }).catch(() => null);
      await prisma.deliverabilityEvent.deleteMany({
        where: {
          OR: [
            { campaignId: { in: campaignIds } },
            { senderDomain: { orgId: { in: createdOrgIds } } },
          ],
        },
      }).catch(() => null);
      await prisma.lead.deleteMany({ where: { campaignId: { in: campaignIds } } }).catch(() => null);
      await prisma.campaignStateStore.deleteMany({ where: { campaignId: { in: campaignIds } } }).catch(() => null);
      await prisma.campaign.deleteMany({ where: { id: { in: campaignIds } } }).catch(() => null);
    }
    await prisma.auditLog.deleteMany({ where: { userId: { in: createdUserIds } } }).catch(() => null);
    await prisma.suppression.deleteMany({ where: { orgId: { in: createdOrgIds } } }).catch(() => null);
    await prisma.senderMailbox.deleteMany({ where: { orgId: { in: createdOrgIds } } }).catch(() => null);
    await prisma.senderDomain.deleteMany({ where: { orgId: { in: createdOrgIds } } }).catch(() => null);
    await prisma.brandSettings.deleteMany({ where: { userId: { in: createdUserIds } } }).catch(() => null);
    await prisma.organization.deleteMany({ where: { id: { in: createdOrgIds } } }).catch(() => null);
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => null);
    await prisma.$disconnect();
  });

  test("1. Initial Autopilot Outreach: multi-mailbox pool routing, durable stagger (no sleep), Phase 2 auth, Phase 3 dispatch & convergence", async () => {
    const fx = await createMultiMailboxFixture({
      campaignStatus: "QUEUED",
      useLegacySingleMailbox: false, // senderMailboxId = null, only M:N senderMailboxes populated
      mailboxConfigs: [{ dailyLimit: 1 }, { dailyLimit: 1 }],
      campaignDailyLimit: 10,
    });

    const uid = randomUUID().slice(0, 6);
    const l1Email = `alice_${uid}@prospect.example.test`;
    const l1 = await prisma.lead.create({
      data: {
        campaignId: fx.campaignId,
        firstName: "Alice",
        companyName: "AlphaCo",
        email: l1Email,
        ...verifiedEmailProof(l1Email),
        emailStatus: "FOUND",
        qualificationScore: 0.9,
      },
    });
    const l2Email = `bob_${uid}@prospect.example.test`;
    const l2 = await prisma.lead.create({
      data: {
        campaignId: fx.campaignId,
        firstName: "Bob",
        companyName: "BetaCo",
        email: l2Email,
        ...verifiedEmailProof(l2Email),
        emailStatus: "FOUND",
        qualificationScore: 0.7,
      },
    });
    const l3Suppressed = await prisma.lead.create({
      data: {
        campaignId: fx.campaignId,
        firstName: "Charlie",
        companyName: "SupCo",
        email: `suppressed_${uid}@blocked.example.test`,
        emailStatus: "FOUND",
        qualificationScore: 0.8,
      },
    });
    await prisma.lead.create({
      data: {
        campaignId: fx.campaignId,
        firstName: "Dana",
        companyName: "DisqualCo",
        email: `dana_${uid}@disq.example.test`,
        emailStatus: "FOUND",
        recommendedAction: "DISQUALIFY",
      },
    });

    createdRedisKeys.push(
      `lead:contacted-today:${fx.userId}:${l1.email!.toLowerCase()}`,
      `lead:contacted-today:${fx.userId}:${l2.email!.toLowerCase()}`,
    );

    await prisma.suppression.create({
      data: {
        orgId: fx.orgId,
        userId: fx.userId,
        email: l3Suppressed.email!,
        reason: "MANUAL_OPT_OUT",
      },
    });

    const [m1, m2, m3] = await Promise.all([
      prisma.outreachMessage.create({
        data: {
          leadId: l1.id,
          subject: "Alice intro",
          body: "Hi Alice,\n\nQuick note about AlphaCo engineering scaling.\n\nReply 'unsubscribe' to opt out.",
          approvalStatus: "APPROVED",
          deliveryState: "QUEUED",
        },
      }),
      prisma.outreachMessage.create({
        data: {
          leadId: l2.id,
          subject: "Bob intro",
          body: "Hi Bob,\n\nQuick note about BetaCo reliability.\n\nReply 'unsubscribe' to opt out.",
          approvalStatus: "APPROVED",
          deliveryState: "QUEUED",
        },
      }),
      prisma.outreachMessage.create({
        data: {
          leadId: l3Suppressed.id,
          subject: "Charlie intro",
          body: "Hi Charlie,\n\nQuick note.\n\nReply 'unsubscribe' to opt out.",
          approvalStatus: "APPROVED",
          deliveryState: "QUEUED",
        },
      }),
    ]);

    // Verify multi-mailbox recognition across graph router, preflight, and worker filter
    const graphState: CampaignState = {
      campaignId: fx.campaignId,
      icpDescription: null,
      reviewSummary: null,
      feedbackMap: {},
      regenCount: 0,
    };
    const route = await postReviewRouter(graphState);
    assert.equal(route, "send", "postReviewRouter must route M:N senderMailboxes campaigns to send");

    const preflight = await getCampaignPreflight(fx.campaignId, fx.orgId);
    assert.equal(preflight.checks.sender.configured, true);
    assert.equal(preflight.checks.sender.type, "mailbox");
    assert.equal(preflight.checks.sender.valid, true);
    assert.equal(preflight.checks.sender.details?.poolSize, 2);

    const maintMatched = await prisma.campaign.findFirst({
      where: {
        id: fx.campaignId,
        OR: [{ senderMailboxId: { not: null } }, { senderMailboxes: { some: {} } }],
      },
      select: { id: true },
    });
    assert.ok(maintMatched, "Maintenance multi-mailbox query must include M:N mailbox pool campaign");

    // Run initial send agent with 90s fixed stagger -> must return in << 90s (no synchronous sleep!)
    const startMs = Date.now();
    let sweepCalled = 0;
    const result = await runSendAgent(fx.campaignId, {
      checkMx: async () => true,
      verifyEmail: async () => "VALID",
      jitterRange: { minMs: 90_000, rangeMs: 0 },
      sweepOutbox: async () => {
        sweepCalled++;
      },
    });
    const elapsedMs = Date.now() - startMs;

    assert.ok(elapsedMs < 30_000, `runSendAgent must not sleep synchronously for 90s; took ${elapsedMs}ms`);
    assert.equal(result.authorized, 2);
    assert.equal(result.suppressed, 1);
    assert.equal(sweepCalled, 1);

    // Check DB states before dispatch
    const [m1After, m2After, m3After, intents, reservations, campSending] = await Promise.all([
      prisma.outreachMessage.findUnique({ where: { id: m1.id } }),
      prisma.outreachMessage.findUnique({ where: { id: m2.id } }),
      prisma.outreachMessage.findUnique({ where: { id: m3.id } }),
      prisma.sendIntent.findMany({
        where: { campaignId: fx.campaignId },
        orderBy: { scheduledFor: "asc" },
      }),
      prisma.quotaReservation.findMany({
        where: { operationId: { in: [`send:${fx.campaignId}:${m1.id}`, `send:${fx.campaignId}:${m2.id}`] } },
      }),
      prisma.campaign.findUnique({ where: { id: fx.campaignId }, select: { status: true } }),
    ]);

    assert.equal(m1After?.deliveryState, "AUTHORIZED");
    assert.equal(m2After?.deliveryState, "AUTHORIZED");
    assert.equal(m3After?.deliveryState, "SUPPRESSED");
    assert.equal(campSending?.status, "SENDING");

    assert.equal(intents.length, 2);
    assert.equal(intents[0]!.status, "PENDING");
    assert.equal(intents[1]!.status, "PENDING");
    assert.ok(intents[0]!.scheduledFor && intents[1]!.scheduledFor);
    const staggerDeltaMs = intents[1]!.scheduledFor!.getTime() - intents[0]!.scheduledFor!.getTime();
    assert.equal(staggerDeltaMs, 90_000, "Second intent must be durably staggered by +90s");

    // Verify mailbox quota spillover across mb0 (limit 1) and mb1 (limit 1)
    const intentMailboxCounts = new Map<string, number>();
    for (const intent of intents) {
      intentMailboxCounts.set(intent.mailboxId!, (intentMailboxCounts.get(intent.mailboxId!) ?? 0) + 1);
    }
    assert.equal(intentMailboxCounts.get(fx.mailboxIds[0]!), 1, "Mailbox #0 has dailyLimit 1 and must get exactly 1 intent");
    assert.equal(intentMailboxCounts.get(fx.mailboxIds[1]!), 1, "Second intent must spill over to Mailbox #1");

    // Check QuotaReservation TTL accounts for future scheduledFor (>= 15min + stagger)
    assert.ok(reservations.length >= 2);
    for (const r of reservations) {
      assert.equal(r.status, "RESERVED");
      assert.ok(r.expiresAt.getTime() > intents[1]!.scheduledFor!.getTime());
    }

    // Mailbox currentSent must remain 0 until confirmed delivery
    const mb0BeforeDispatch = await prisma.senderMailbox.findUnique({ where: { id: fx.mailboxIds[0]! } });
    assert.equal(mb0BeforeDispatch?.currentSent, 0);

    // Outbox relay converts staggered scheduledFor into BullMQ delay
    const queuedJobs: Array<{ name: string; opts: Record<string, unknown>; data: Record<string, unknown> }> = [];
    await sweepOutboxEvents({
      sendQueue: {
        add: async (name, data, opts) => {
          queuedJobs.push({ name, data, opts: (opts ?? {}) as Record<string, unknown> });
        },
      },
      maintenanceQueue: { add: async () => {} },
    });
    const ourDispatchJobs = queuedJobs.filter(
      (j) =>
        j.name === "dispatch-send-intent" &&
        intents.some((it) => it.id === (j.data.payload as Record<string, unknown>)?.sendIntentId),
    );
    assert.equal(ourDispatchJobs.length, 2);
    const delayedJob = ourDispatchJobs.find(
      (j) => (j.data.payload as Record<string, unknown>)?.sendIntentId === intents[1]!.id,
    );
    assert.ok(Number(delayedJob?.opts.delay) > 0, "Staggered intent must enqueue with BullMQ delay > 0");

    // Duplicate runSendAgent trigger is idempotent (0 new intents)
    const dupResult = await runSendAgent(fx.campaignId, {
      checkMx: async () => true,
      verifyEmail: async () => "VALID",
      jitterRange: { minMs: 0, rangeMs: 0 },
      sweepOutbox: async () => {},
    });
    assert.equal(dupResult.authorized, 0);
    assert.equal(
      await prisma.sendIntent.count({ where: { campaignId: fx.campaignId } }),
      2,
    );

    // Phase 3 dispatch of both intents using deterministic fake provider
    const provider = makeFakeProvider();
    const d1 = await dispatchSendIntent({
      sendIntentId: intents[0]!.id,
      workerId: "p4-w1",
      deps: { createProvider: () => provider },
    });
    assert.equal(d1.outcome, "SENT");

    // Mid-flight: intent 2 is staggered in the future so early dispatch skips and campaign remains SENDING
    const earlyD2 = await dispatchSendIntent({
      sendIntentId: intents[1]!.id,
      workerId: "p4-w1-early",
      deps: { createProvider: () => provider },
    });
    assert.equal(earlyD2.outcome, "SKIPPED");

    const midCamp = await prisma.campaign.findUnique({ where: { id: fx.campaignId }, select: { status: true } });
    assert.equal(midCamp?.status, "SENDING");

    // Simulate scheduledFor arrival after verifying delayed BullMQ job
    await prisma.sendIntent.update({
      where: { id: intents[1]!.id },
      data: { scheduledFor: new Date(Date.now() - 1_000) },
    });

    const d2 = await dispatchSendIntent({
      sendIntentId: intents[1]!.id,
      workerId: "p4-w1",
      deps: { createProvider: () => provider },
    });
    assert.equal(d2.outcome, "SENT");

    // Convergence completes campaign cleanly despite disqualified & suppressed leads having no sent intent
    const finalCamp = await prisma.campaign.findUnique({
      where: { id: fx.campaignId },
      select: { status: true, completedAt: true },
    });
    assert.equal(finalCamp?.status, "COMPLETED");
    assert.ok(finalCamp?.completedAt);
  });

  test("2. Send-Window Boundary Deferral & Ambiguous UNKNOWN -> HUMAN_REVIEW Escalation Convergence", async () => {
    const windowNow = new Date(Date.now() - 2_000);
    const currentUtcHour = windowNow.getUTCHours();
    const sendWindowEnd = currentUtcHour + 2;
    const elapsedUtcMs =
      ((windowNow.getUTCHours() * 60 + windowNow.getUTCMinutes()) * 60 + windowNow.getUTCSeconds()) *
      1000;
    const remainingWindowMs = Math.max(60_000, sendWindowEnd * 3600_000 - elapsedUtcMs);
    const stepMs = Math.floor(remainingWindowMs * 0.6);

    const fx = await createMultiMailboxFixture({
      campaignStatus: "QUEUED",
      mailboxConfigs: [{ dailyLimit: 10 }],
      sendWindowStart: 0,
      sendWindowEnd,
      sendWindowDays: [1, 2, 3, 4, 5, 6, 7],
      timezone: "UTC",
    });

    const uid = randomUUID().slice(0, 6);
    const msgs: string[] = [];
    for (let i = 0; i < 3; i++) {
      const email = `win_${uid}_${i}@prospect.example.test`;
      const lead = await prisma.lead.create({
        data: {
          campaignId: fx.campaignId,
          firstName: `Win${i}`,
          companyName: `WinCo${i}`,
          email,
          ...verifiedEmailProof(email, new Date(windowNow.getTime() - 1000)),
          emailStatus: "FOUND",
          qualificationScore: 0.9 - i * 0.1,
        },
      });
      createdRedisKeys.push(`lead:contacted-today:${fx.userId}:${lead.email!.toLowerCase()}`);
      const m = await prisma.outreachMessage.create({
        data: {
          leadId: lead.id,
          subject: `Window ${i}`,
          body: `Hi Win${i},\n\nTesting send window boundary.\n\nReply 'unsubscribe' to opt out.`,
          approvalStatus: "APPROVED",
          deliveryState: "QUEUED",
        },
      });
      msgs.push(m.id);
    }

    // With step = 0.6 * remainingWindowMs: msg0=0, msg1=0.6*rem (< rem) fit; msg2=1.2*rem (>= rem) defers!
    const res = await runSendAgent(fx.campaignId, {
      now: windowNow,
      checkMx: async () => true,
      verifyEmail: async () => "VALID",
      jitterRange: { minMs: stepMs, rangeMs: 0 },
      sweepOutbox: async () => {},
    });

    assert.equal(res.authorized, 2);
    assert.equal(res.deferred, 1);

    const thirdMsg = await prisma.outreachMessage.findUnique({ where: { id: msgs[2]! } });
    assert.equal(thirdMsg?.deliveryState, "QUEUED", "Message exceeding today's send window must stay QUEUED");

    const intents = await prisma.sendIntent.findMany({
      where: { campaignId: fx.campaignId },
      orderBy: { scheduledFor: "asc" },
    });
    assert.equal(intents.length, 2);

    // Future scheduled intent must be SKIPPED if invoked before its scheduledFor time
    const earlyAttempt = await dispatchSendIntent({
      sendIntentId: intents[1]!.id,
      workerId: "p4-w2-early",
      deps: { createProvider: () => makeFakeProvider() },
    });
    assert.equal(earlyAttempt.outcome, "SKIPPED");

    // Simulate scheduledFor arrival
    await prisma.sendIntent.update({
      where: { id: intents[1]!.id },
      data: { scheduledFor: new Date(Date.now() - 1_000) },
    });

    // Deliver intent 0 cleanly, hit ambiguous timeout on intent 1
    await dispatchSendIntent({
      sendIntentId: intents[0]!.id,
      workerId: "p4-w2",
      deps: { createProvider: () => makeFakeProvider() },
    });
    const dUnknown = await dispatchSendIntent({
      sendIntentId: intents[1]!.id,
      workerId: "p4-w2",
      deps: {
        createProvider: () =>
          makeFakeProvider({
            sendEmail: async () => {
              throw new Error("ETIMEDOUT reading SMTP banner");
            },
          }),
      },
    });
    assert.equal(dUnknown.outcome, "UNKNOWN");

    // Sweep unknown SMTP intent -> escalates immediately to HUMAN_REVIEW & convergence puts campaign in REVIEW
    await sweepUnknownIntents();
    const conv = await evaluateCampaignConvergence(fx.campaignId, { tenantOrgId: fx.orgId });
    assert.equal(conv.outcomeStatus, "NEEDS_REVIEW");
    assert.equal(conv.newState, "REVIEW");

    const intent1After = await prisma.sendIntent.findUnique({ where: { id: intents[1]!.id } });
    assert.equal(intent1After?.status, "HUMAN_REVIEW");
  });

  test("3. Automated Follow-Ups (runFollowUpAgent) on COMPLETED Campaign -> Review -> Phase 2 -> Phase 3 Threaded Delivery", async () => {
    const completedAtInitial = new Date(Date.now() - 86_400_000);
    const fx = await createMultiMailboxFixture({
      campaignStatus: "COMPLETED",
      completedAt: completedAtInitial,
      mailboxConfigs: [{ dailyLimit: 10 }],
      followUpDelayDays: 2,
      followUpMaxSteps: 2,
    });

    const uid = randomUUID().slice(0, 6);
    const fiveDaysAgo = new Date(Date.now() - 5 * 86_400_000);

    // Lead A: eligible for follow-up
    const leadAEmail = `elena_${uid}@prospect.example.test`;
    const leadA = await prisma.lead.create({
      data: {
        campaignId: fx.campaignId,
        firstName: "Elena",
        companyName: "ElenaCorp",
        email: leadAEmail,
        ...verifiedEmailProof(leadAEmail),
        emailStatus: "FOUND",
      },
    });
    createdRedisKeys.push(`lead:contacted-today:${fx.userId}:${leadA.email!.toLowerCase()}`);
    const initA = await prisma.outreachMessage.create({
      data: {
        leadId: leadA.id,
        subject: "Initial Elena Subject",
        body: "Hi Elena,\n\nInitial outreach body.\n\nReply 'unsubscribe' to opt out.",
        approvalStatus: "APPROVED",
        deliveryState: "SENT",
        sentAt: fiveDaysAgo,
        externalMessageId: `<init-elena-${uid}@${fx.domainName}>`,
      },
    });
    // Record initial SENT intent so convergence accurately sees Lead A step 1 was sent
    const initOpA = `op_p4_init_${uid}`;
    await prisma.sendIntent.create({
      data: {
        organizationId: fx.orgId,
        operationId: initOpA,
        leadId: leadA.id,
        campaignId: fx.campaignId,
        mailboxId: fx.mailboxIds[0]!,
        targetType: "OUTREACH_MESSAGE",
        outreachMessageId: initA.id,
        sequenceStep: 1,
        idempotencyKey: `init:${uid}:${initA.id}`,
        status: "SENT",
        provider: "SMTP",
        providerMessageId: initA.externalMessageId,
      },
    });

    // Lead B: OOO with future return date -> must be skipped
    const leadB = await prisma.lead.create({
      data: {
        campaignId: fx.campaignId,
        firstName: "OooLead",
        companyName: "OooCorp",
        email: `ooo_${uid}@prospect.example.test`,
        emailStatus: "FOUND",
      },
    });
    const leadC = await prisma.lead.create({
      data: {
        campaignId: fx.campaignId,
        firstName: "RepliedLead",
        companyName: "RepCorp",
        email: `rep_${uid}@prospect.example.test`,
        emailStatus: "FOUND",
      },
    });
    const leadDEmail = `auth_${uid}@prospect.example.test`;
    const leadD = await prisma.lead.create({
      data: {
        campaignId: fx.campaignId,
        firstName: "AuthLead",
        companyName: "AuthCorp",
        email: leadDEmail,
        ...verifiedEmailProof(leadDEmail),
        emailStatus: "FOUND",
      },
    });
    const [initB, initC, initD] = await Promise.all([
      prisma.outreachMessage.create({
        data: {
          leadId: leadB.id,
          subject: "Initial OOO Subject",
          body: "Hi there.",
          approvalStatus: "APPROVED",
          deliveryState: "SENT",
          sentAt: fiveDaysAgo,
        },
      }),
      prisma.outreachMessage.create({
        data: {
          leadId: leadC.id,
          subject: "Initial Replied Subject",
          body: "Hi there.",
          approvalStatus: "APPROVED",
          deliveryState: "SENT",
          sentAt: fiveDaysAgo,
        },
      }),
      prisma.outreachMessage.create({
        data: {
          leadId: leadD.id,
          subject: "Initial Auth Subject",
          body: "Hi there.",
          approvalStatus: "APPROVED",
          deliveryState: "SENT",
          sentAt: fiveDaysAgo,
        },
      }),
    ]);

    await Promise.all([
      prisma.sendIntent.create({
        data: {
          organizationId: fx.orgId,
          operationId: `op_p4_initb_${uid}`,
          leadId: leadB.id,
          campaignId: fx.campaignId,
          mailboxId: fx.mailboxIds[0]!,
          targetType: "OUTREACH_MESSAGE",
          outreachMessageId: initB.id,
          sequenceStep: 1,
          idempotencyKey: `initb:${uid}:${initB.id}`,
          status: "SENT",
          provider: "SMTP",
        },
      }),
      prisma.sendIntent.create({
        data: {
          organizationId: fx.orgId,
          operationId: `op_p4_initc_${uid}`,
          leadId: leadC.id,
          campaignId: fx.campaignId,
          mailboxId: fx.mailboxIds[0]!,
          targetType: "OUTREACH_MESSAGE",
          outreachMessageId: initC.id,
          sequenceStep: 1,
          idempotencyKey: `initc:${uid}:${initC.id}`,
          status: "SENT",
          provider: "SMTP",
        },
      }),
      prisma.sendIntent.create({
        data: {
          organizationId: fx.orgId,
          operationId: `op_p4_initd_${uid}`,
          leadId: leadD.id,
          campaignId: fx.campaignId,
          mailboxId: fx.mailboxIds[0]!,
          targetType: "OUTREACH_MESSAGE",
          outreachMessageId: initD.id,
          sequenceStep: 1,
          idempotencyKey: `initd:${uid}:${initD.id}`,
          status: "SENT",
          provider: "SMTP",
        },
      }),
      prisma.reply.create({
        data: {
          outreachMessageId: initB.id,
          leadId: leadB.id,
          body: "I am out of office until next month.",
          intent: "OUT_OF_OFFICE",
          oooReturnDate: new Date(Date.now() + 7 * 86_400_000),
        },
      }),
      prisma.reply.create({
        data: {
          outreachMessageId: initC.id,
          leadId: leadC.id,
          body: "Thanks, let's chat Thursday.",
          intent: "POSITIVE",
        },
      }),
    ]);

    const authFollowUpD = await prisma.outreachMessage.create({
      data: {
        leadId: leadD.id,
        subject: "Existing Auth Followup",
        body: "Already authorized follow-up.\n\nReply 'unsubscribe' to opt out.",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
        isFollowUp: true,
        followUpStep: 2,
      },
    });
    const authDResult = await authorizeAndCreateSendIntent({
      operationId: `op_p4_authd_${uid}`,
      organizationId: fx.orgId,
      targetType: "OUTREACH_MESSAGE",
      outreachMessageId: authFollowUpD.id,
      leadId: leadD.id,
      campaignId: fx.campaignId,
      mailboxId: fx.mailboxIds[0]!,
      idempotencyKey: `authd:${uid}:${authFollowUpD.id}`,
      actorType: "SYSTEM",
      actorId: "test",
      allowCompletedCampaign: true,
    });
    assert.equal(authDResult.success, true);

    // Contract check: non-followUp message on COMPLETED campaign must still be rejected directly
    const nonFollowUpMsg = await prisma.outreachMessage.create({
      data: {
        leadId: leadD.id,
        subject: "Non-followup on completed",
        body: "Should be blocked",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
        isFollowUp: false,
      },
    });
    const directReject = await authorizeAndCreateSendIntent({
      operationId: `op_p4_nonfu_${uid}`,
      organizationId: fx.orgId,
      targetType: "OUTREACH_MESSAGE",
      outreachMessageId: nonFollowUpMsg.id,
      leadId: leadD.id,
      campaignId: fx.campaignId,
      mailboxId: fx.mailboxIds[0]!,
      idempotencyKey: `nonfu:${uid}`,
      actorType: "SYSTEM",
      actorId: "test",
    });
    assert.equal(directReject.success, false);
    assert.ok(directReject.reason.includes("CAMPAIGN_NOT_ELIGIBLE"));
    await prisma.outreachMessage.delete({ where: { id: nonFollowUpMsg.id } });

    let reviewedScope: string[] | undefined;
    await runFollowUpAgent(fx.campaignId, {
      generateFollowUp: async (p) => ({
        subject: `Re: ${p.originalSubject}`,
        subjectVariant: `Re: ${p.originalSubject}`,
        body: "Hi Elena,\n\nChecking back in on ElenaCorp.\n\nReply 'unsubscribe' to opt out.",
        strategy: "soft_nudge",
      }),
      generateBreakUpEmail: async (p) => ({
        subject: `Re: ${p.originalSubject}`,
        subjectVariant: `Re: ${p.originalSubject}`,
        body: "Hi Elena,\n\nFinal note regarding ElenaCorp — happy to share a quick benchmark.\n\nReply 'unsubscribe' to opt out.",
        strategy: "new_angle",
      }),
      reviewFn: async (cid, opts) => {
        reviewedScope = opts?.scopeToLeadIds;
        await prisma.outreachMessage.updateMany({
          where: {
            leadId: { in: opts?.scopeToLeadIds ?? [] },
            lead: { campaignId: cid },
            deliveryState: "DRAFT",
          },
          data: {
            approvalStatus: "APPROVED",
            deliveryState: "QUEUED",
            spamRiskScore: 0.05,
            personalizationScore: 0.9,
          },
        });
        await runComplianceAgent(cid);
        return {
          total: 1,
          autoApproved: 1,
          sentToQualityAgent: 0,
          heldForReview: 0,
          generationFailed: 0,
          evalTimedOut: 0,
          complianceBlocked: 0,
          rejectionMap: {},
        };
      },
      sendAgentDeps: {
        checkMx: async () => true,
        verifyEmail: async () => "VALID",
        jitterRange: { minMs: 0, rangeMs: 0 },
        sweepOutbox: async () => {},
      },
    });

    assert.deepEqual(reviewedScope, [leadA.id]);

    // Verify ONLY Lead A got a follow-up and it is AUTHORIZED with a SendIntent
    const followUpsA = await prisma.outreachMessage.findMany({
      where: { leadId: leadA.id, isFollowUp: true },
    });
    assert.equal(followUpsA.length, 1);
    assert.equal(followUpsA[0]!.deliveryState, "AUTHORIZED");
    assert.equal(followUpsA[0]!.parentMessageId, initA.id);

    assert.equal(await prisma.outreachMessage.count({ where: { leadId: leadB.id, isFollowUp: true } }), 0);
    assert.equal(await prisma.outreachMessage.count({ where: { leadId: leadC.id, isFollowUp: true } }), 0);
    assert.equal(await prisma.outreachMessage.count({ where: { leadId: leadD.id, isFollowUp: true } }), 1);

    const fuIntent = await prisma.sendIntent.findFirst({
      where: { campaignId: fx.campaignId, outreachMessageId: followUpsA[0]!.id },
    });
    assert.ok(fuIntent, "Follow-up on COMPLETED campaign must authorize a SendIntent");
    assert.equal(fuIntent!.status, "PENDING");

    // Dispatch via Phase 3 and verify parent threading headers & COMPLETED status preservation
    let capturedInReplyTo: string | undefined;
    const dRes = await dispatchSendIntent({
      sendIntentId: fuIntent!.id,
      workerId: "p4-w3",
      deps: {
        createProvider: () =>
          makeFakeProvider({
            sendEmail: async (payload) => {
              capturedInReplyTo = payload.inReplyTo;
              return { success: true, externalId: `fu-ext-${uid}` };
            },
          }),
      },
    });
    assert.equal(dRes.outcome, "SENT");
    assert.equal(capturedInReplyTo, initA.externalMessageId);

    // While leadD's in-flight AUTHORIZED follow-up is still PENDING, campaign remains SENDING
    const midAfter = await prisma.campaign.findUnique({
      where: { id: fx.campaignId },
      select: { status: true },
    });
    assert.equal(midAfter?.status, "SENDING");

    // Once leadD's follow-up dispatches cleanly, campaign converges back to COMPLETED preserving completedAt
    if (authDResult.success) {
      const dResD = await dispatchSendIntent({
        sendIntentId: authDResult.sendIntentId,
        workerId: "p4-w3b",
        deps: { createProvider: () => makeFakeProvider() },
      });
      assert.equal(dResD.outcome, "SENT");
    }

    const campAfter = await prisma.campaign.findUnique({
      where: { id: fx.campaignId },
      select: { status: true, completedAt: true },
    });
    assert.equal(campAfter?.status, "COMPLETED");
    assert.equal(campAfter?.completedAt?.getTime(), completedAtInitial.getTime());
  });

  test("4. Email Sequences (runEmailSequenceAgent): Review+Compliance Gates, Replied/Suppressed Guards & Shared Dispatch", async () => {
    const fx = await createMultiMailboxFixture({
      campaignStatus: "QUEUED",
      useLegacySingleMailbox: false,
      mailboxConfigs: [{ dailyLimit: 10 }],
    });

    const uid = randomUUID().slice(0, 6);
    const step0 = await prisma.sequenceStep.create({
      data: {
        campaignId: fx.campaignId,
        stepIndex: 0,
        channel: "EMAIL",
        trigger: "AFTER_DELAY",
        delayDays: 0,
        subjectTemplate: "Quick note for {firstName} at {companyName}",
        messageTemplate: "Hi {firstName}, noticed {companyName} is growing fast.",
      },
    });
    const step1 = await prisma.sequenceStep.create({
      data: {
        campaignId: fx.campaignId,
        stepIndex: 1,
        channel: "EMAIL",
        trigger: "AFTER_DELAY",
        delayDays: 3,
        subjectTemplate: "Following up, {firstName}",
        messageTemplate: "Wanted to bump this for {companyName}.",
      },
    });

    const pastTime = new Date(Date.now() - 60_000);

    // 1. Clean US lead -> must pass review/compliance and get authorized for send
    const leadCleanEmail = `grace_${uid}@prospect.example.test`;
    const leadClean = await prisma.lead.create({
      data: {
        campaignId: fx.campaignId,
        firstName: "Grace",
        companyName: "CleanCo",
        email: leadCleanEmail,
        ...verifiedEmailProof(leadCleanEmail),
        emailStatus: "FOUND",
        enrichmentData: { country: "US" },
      },
    });
    createdRedisKeys.push(`lead:contacted-today:${fx.userId}:${leadClean.email!.toLowerCase()}`);

    // 2. EU lead (DE) without ConsentRecord -> must be BLOCKED by real runComplianceAgent
    const leadEuNoConsent = await prisma.lead.create({
      data: {
        campaignId: fx.campaignId,
        firstName: "Hans",
        companyName: "EuroCo",
        email: `hans_${uid}@prospect.example.test`,
        emailStatus: "FOUND",
        enrichmentData: { country: "DE" },
      },
    });

    // 3. Replied lead -> must NOT execute sequence step
    const leadReplied = await prisma.lead.create({
      data: {
        campaignId: fx.campaignId,
        firstName: "Irma",
        companyName: "RepliedCo",
        email: `irma_${uid}@prospect.example.test`,
        emailStatus: "FOUND",
      },
    });
    const initReplied = await prisma.outreachMessage.create({
      data: {
        leadId: leadReplied.id,
        subject: "Prior",
        body: "Prior body",
        approvalStatus: "APPROVED",
        deliveryState: "SENT",
        sentAt: pastTime,
      },
    });
    await prisma.reply.create({
      data: {
        outreachMessageId: initReplied.id,
        leadId: leadReplied.id,
        body: "No thanks!",
        intent: "NOT_INTERESTED",
      },
    });

    // 4. Suppressed lead -> step must be marked SKIPPED
    const leadSuppressed = await prisma.lead.create({
      data: {
        campaignId: fx.campaignId,
        firstName: "Karl",
        companyName: "SuppCo",
        email: `karl_${uid}@suppressed.example.test`,
        emailStatus: "FOUND",
      },
    });
    await prisma.suppression.create({
      data: {
        orgId: fx.orgId,
        userId: fx.userId,
        email: leadSuppressed.email!,
        reason: "UNSUBSCRIBED",
      },
    });

    for (const lead of [leadClean, leadEuNoConsent, leadReplied, leadSuppressed]) {
      await prisma.leadStepStatus.create({
        data: {
          leadId: lead.id,
          stepId: step0.id,
          status: "SCHEDULED",
          scheduledAt: pastTime,
        },
      });
    }

    let reviewObservedNullScores = false;
    const seqRes = await runEmailSequenceAgent(fx.campaignId, {
      personalizeEmail: async (p) => ({
        subject: p.baseSubject,
        body: `Hi ${p.lead.firstName ?? "there"},\n\nSaw ${p.lead.companyName ?? "your team"} is expanding platform reliability engineering this quarter and wanted to share a concise operational playbook built for lean infra teams.\n\nReply 'unsubscribe' to opt out.`,
        // Attempt to self-report glowing scores; agent MUST write null until independent review runs!
        spamRiskScore: 0.01,
        personalizationScore: 0.99,
      }),
      runReview: async (cid, opts) => {
        const incoming = await prisma.outreachMessage.findMany({
          where: { leadId: { in: opts?.scopeToLeadIds ?? [] }, lead: { campaignId: cid } },
        });
        assert.equal(incoming.length, 2, "Only clean & EU leads should reach review (replied & suppressed excluded)");
        for (const msg of incoming) {
          assert.equal(msg.approvalStatus, "PENDING");
          assert.equal(msg.deliveryState, "DRAFT");
          assert.equal(msg.spamRiskScore, null);
          assert.equal(msg.personalizationScore, null);
        }
        reviewObservedNullScores = true;

        // Simulate reviewer passing quality check, then let REAL compliance.agent audit them
        await prisma.outreachMessage.updateMany({
          where: { id: { in: incoming.map((m) => m.id) } },
          data: {
            approvalStatus: "APPROVED",
            deliveryState: "QUEUED",
            spamRiskScore: 0.05,
            personalizationScore: 0.85,
          },
        });
        const comp = await runComplianceAgent(cid);
        assert.equal(comp.blocked, 1, "Real compliance agent must block EU lead lacking GDPR consent");
        return {
          total: incoming.length,
          autoApproved: 1,
          sentToQualityAgent: 0,
          heldForReview: 1,
          generationFailed: 0,
          evalTimedOut: 0,
          complianceBlocked: comp.blocked,
          rejectionMap: {},
        };
      },
      sendAgentDeps: {
        checkMx: async () => true,
        verifyEmail: async () => "VALID",
        jitterRange: { minMs: 0, rangeMs: 0 },
        sweepOutbox: async () => {},
      },
    });

    assert.equal(reviewObservedNullScores, true);
    assert.equal(seqRes.processed, 1);
    assert.equal(seqRes.heldForReview, 1);
    assert.equal(seqRes.skipped, 1);
    assert.equal(seqRes.failed, 0);

    // Clean lead approved -> authorized -> SendIntent created & step 1 scheduled
    const [cleanMsg, euMsg, repliedStatus, suppressedStatus, cleanStep1Status, cleanIntents, euIntents] =
      await Promise.all([
        prisma.outreachMessage.findFirst({ where: { leadId: leadClean.id } }),
        prisma.outreachMessage.findFirst({ where: { leadId: leadEuNoConsent.id } }),
        prisma.leadStepStatus.findUnique({ where: { stepId_leadId: { stepId: step0.id, leadId: leadReplied.id } } }),
        prisma.leadStepStatus.findUnique({ where: { stepId_leadId: { stepId: step0.id, leadId: leadSuppressed.id } } }),
        prisma.leadStepStatus.findUnique({ where: { stepId_leadId: { stepId: step1.id, leadId: leadClean.id } } }),
        prisma.sendIntent.findMany({ where: { leadId: leadClean.id } }),
        prisma.sendIntent.findMany({ where: { leadId: leadEuNoConsent.id } }),
      ]);

    assert.equal(cleanMsg?.deliveryState, "AUTHORIZED");
    assert.equal(cleanIntents.length, 1);
    assert.equal(cleanIntents[0]!.status, "PENDING");
    assert.equal(cleanStep1Status?.status, "SCHEDULED");

    assert.equal(euMsg?.approvalStatus, "PENDING");
    assert.equal(euMsg?.deliveryState, "DRAFT");
    assert.equal(euMsg?.complianceStatus, "BLOCKED");
    assert.equal(euIntents.length, 0, "Compliance-blocked sequence message must NEVER authorize a SendIntent");
    assert.equal(
      await prisma.leadStepStatus.count({ where: { leadId: leadEuNoConsent.id, stepId: step1.id } }),
      0,
      "Next sequence step must NOT schedule while current step is held for review",
    );

    assert.equal(repliedStatus?.status, "SCHEDULED", "Replied lead must stay untouched");
    assert.equal(suppressedStatus?.status, "SKIPPED");

    // Dispatch clean sequence intent via Phase 3
    const seqDispatch = await dispatchSendIntent({
      sendIntentId: cleanIntents[0]!.id,
      workerId: "p4-w4",
      deps: { createProvider: () => makeFakeProvider() },
    });
    assert.equal(seqDispatch.outcome, "SENT");
  });

  test("5. Manual Edit+Approve Compliance Re-Audit, Manual Send Now & Shared Reply Delivery", async () => {
    const fx = await createMultiMailboxFixture({
      campaignStatus: "QUEUED",
      useLegacySingleMailbox: false, // M:N senderMailboxes pool only
      mailboxConfigs: [{ dailyLimit: 5 }, { dailyLimit: 5 }],
      campaignDailyLimit: 10,
    });

    await prisma.campaign.update({
      where: { id: fx.campaignId },
      data: { status: "REVIEW" },
    });

    const uid = randomUUID().slice(0, 6);
    const leadManual = await prisma.lead.create({
      data: {
        campaignId: fx.campaignId,
        firstName: "Marcus",
        companyName: "ManualCo",
        email: `marcus_${uid}@prospect.example.test`,
        ...verifiedEmailProof(`marcus_${uid}@prospect.example.test`),
        emailStatus: "FOUND",
      },
    });

    // Draft initially blocked by compliance (unfilled placeholder + missing unsubscribe footer)
    const draftMsg = await prisma.outreachMessage.create({
      data: {
        leadId: leadManual.id,
        subject: "Quick idea for {{companyName}}",
        body: "Hi {{firstName}}, we helped teams like ManualCo cut cloud latency across regions with deterministic routing.",
        approvalStatus: "PENDING",
        deliveryState: "DRAFT",
        complianceStatus: "BLOCKED",
        enrichmentData: {
          complianceViolations: ["unfilled_placeholder", "missing_unsubscribe"],
        },
      },
    });

    // Attempting to approve while placeholder is still unfilled must be rejected by compliance gate
    await assert.rejects(
      () => approveOutreachMessage(draftMsg.id, fx.userId, fx.orgId),
      /unfilled_placeholder/,
    );

    // Operator edits out the unfilled placeholder (without manually adding footer)
    const edited = await editOutreachMessage(
      draftMsg.id,
      {
        subject: "Quick idea for ManualCo",
        body: "Hi Marcus, we helped teams like ManualCo cut cloud latency across regions with deterministic routing and automated failover.",
      },
      fx.userId,
      fx.orgId,
    );
    assert.equal(edited.subject, "Quick idea for ManualCo");

    // Approving now auto-attaches the campaign owner's unsubscribe footer, re-audits compliance -> PASSED, and moves campaign REVIEW -> QUEUED
    const approved = await approveOutreachMessage(draftMsg.id, fx.userId, fx.orgId);
    assert.equal(approved.approvalStatus, "APPROVED");
    assert.equal(approved.deliveryState, "QUEUED");
    assert.equal(approved.complianceStatus, "PASSED");
    assert.ok(approved.body.includes("Reply 'unsubscribe' to opt out."));

    // Manual Send Now authorizes via Phase 2 using the M:N mailbox pool
    const manualSent = await sendOutreachMessage(draftMsg.id, fx.userId, fx.orgId);
    assert.equal(manualSent.deliveryState, "AUTHORIZED");

    const manualIntent = await prisma.sendIntent.findFirst({
      where: { outreachMessageId: draftMsg.id, targetType: "OUTREACH_MESSAGE" },
    });
    assert.ok(manualIntent, "Manual Send Now must create a Phase 2 SendIntent");
    assert.equal(manualIntent!.status, "PENDING");
    assert.ok(fx.mailboxIds.includes(manualIntent!.mailboxId!));

    const manualDispatch = await dispatchSendIntent({
      sendIntentId: manualIntent!.id,
      workerId: "p4-w5-manual",
      deps: { createProvider: () => makeFakeProvider() },
    });
    assert.equal(manualDispatch.outcome, "SENT");

    const afterManualMsg = await prisma.outreachMessage.findUnique({ where: { id: draftMsg.id } });
    assert.equal(afterManualMsg?.deliveryState, "SENT");
    assert.ok(afterManualMsg?.sentAt);

    // Inbound Reply -> sendReplyDraft uses shared Phase 2/3 REPLY pipeline across M:N mailbox pool
    const reply = await prisma.reply.create({
      data: {
        outreachMessageId: draftMsg.id,
        leadId: leadManual.id,
        body: "Sounds interesting, can you share details?",
        intent: "QUESTION",
        draftSubject: "Re: Quick idea for ManualCo",
        draftBody: "Hi Marcus, happy to share our 2-page architecture overview.",
      },
    });

    const replySendRes = await sendReplyDraft(reply.id, fx.userId);
    assert.equal(replySendRes.success, true);
    assert.ok(replySendRes.sendIntentId);

    // Before Phase 3 dispatch completes, draftSentAt MUST remain null and draftDeliveryState is AUTHORIZED
    const replyPreDispatch = await prisma.reply.findUnique({ where: { id: reply.id } });
    assert.equal(replyPreDispatch?.draftDeliveryState, "AUTHORIZED");
    assert.equal(replyPreDispatch?.draftSentAt, null, "draftSentAt must not be set before confirmed provider delivery");
    assert.equal(replyPreDispatch?.draftSentBy, fx.userId);

    const replyDispatch = await dispatchSendIntent({
      sendIntentId: replySendRes.sendIntentId!,
      workerId: "p4-w5-reply",
      deps: { createProvider: () => makeFakeProvider() },
    });
    assert.equal(replyDispatch.outcome, "SENT");

    const replyPostDispatch = await prisma.reply.findUnique({ where: { id: reply.id } });
    assert.equal(replyPostDispatch?.draftDeliveryState, "SENT");
    assert.ok(replyPostDispatch?.draftSentAt, "draftSentAt must be populated after confirmed provider delivery");
    assert.ok(replyPostDispatch?.draftExternalId);
  });
});

