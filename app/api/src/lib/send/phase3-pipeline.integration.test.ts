/**
 * Phase 3 Real-DB Integration Tests — Shared Dispatch, Finalization, Convergence & Outbox Relay
 *
 * Strictly verifies DB identity (`app_phase2_test` / non-production test DB) before execution.
 * Covers all Phase 3 invariants:
 *   1. Polymorphic dispatch for OUTREACH_MESSAGE & REPLY (deterministic Message-ID, threading, capability check)
 *   2. Missing / XOR-invalid targets & cross-org / blocked mailbox / suppressed lead rejections
 *   3. Fenced lease acquisition, mid-flight lease renewal, concurrent claim rejection & stale worker fencing
 *   4. Stale worker finalization CAS rejection + no double quota settlement
 *   5. Definitive provider rejection -> FAILED + RELEASED + Reply.draftSentAt stays null
 *   6. Ambiguous SMTP timeout (both thrown & returned {success:false}) -> UNKNOWN + quota stays RESERVED
 *   7. UNKNOWN reconciliation -> MANUAL_REVIEW escalation (SMTP) & operator resolution via manual-review
 *   8. Eventual vs strong lookup reconciliation -> GMAIL NOT_FOUND escalates HUMAN_REVIEW; FOUND settles SENT
 *   9. Reply timestamp/deliveryState/version accuracy & isolation from outreach campaign convergence/metrics
 *  10. Outreach finalization + downstream handleSendIntentTerminalOutcome idempotency (LeadJourneyEvent once)
 *  11. Outbox relay: SEND_INTENT_DISPATCH_REQUESTED -> sendQueue (`dispatch-send-intent`, scheduledFor delay,
 *      colon-free jobId, backoff retry & dead-letter), plus strict EMAIL_SEND_REQUESTED isolation
 *  12. Worker crash/restart recovery: pre-wire crash re-claim vs active-window expired takeover -> UNKNOWN (no SMTP retry)
 */

import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "crypto";
import { prisma } from "../prisma";
import { encryptJson } from "../mail/crypto";
import type { MailProvider, SmtpCredentials, GmailCredentials } from "../mail";
import {
  authorizeAndCreateSendIntent,
  dispatchSendIntent,
  executeDispatchSendIntentJob,
  finalizeSendIntent,
  claimSendIntentLease,
  renewSendIntentLease,
  settleQuotaReservation,
  sweepOutboxEvents,
  sweepStaleLeases,
  sweepUnknownIntents,
  handleSendIntentTerminalOutcome,
  handleSendIntentHumanReviewEvent,
  buildDeterministicMessageId,
} from "./index";
import { getCampaignForensicMetrics } from "./campaign-metrics.service";
import { evaluateCampaignConvergence } from "./campaign-convergence.engine";
import { processOperatorReviewAction } from "./manual-review.service";
import { isKillSwitchActive, setKillSwitch } from "./dispatch-kill-switch.service";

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

async function createOrgFixture(opts?: {
  mailboxDailyLimit?: number;
  domainDailyLimit?: number;
  campaignDailyLimit?: number;
  campaignStatus?: "QUEUED" | "SENDING" | "COMPLETED";
  providerType?: "SMTP" | "GMAIL";
}): Promise<OrgFixture> {
  const uid = randomUUID().slice(0, 8);
  const userId = `user_p3_${uid}`;
  const orgId = `org_p3_${uid}`;
  const domainId = `dom_p3_${uid}`;
  const mailboxId = `mb_p3_${uid}`;
  const campaignId = `camp_p3_${uid}`;
  const leadId = `lead_p3_${uid}`;
  const pType = opts?.providerType ?? "SMTP";

  await prisma.user.create({
    data: {
      id: userId,
      email: `user_p3_${uid}@example.com`,
      passwordHash: "hash",
      firstName: "Phase3",
      lastName: "Tester",
    },
  });
  createdUserIds.push(userId);

  await prisma.organization.create({
    data: { id: orgId, name: `Phase 3 Org ${uid}`, slug: `p3-org-${uid}` },
  });
  createdOrgIds.push(orgId);

  const domainName = `p3-${uid}.example.test`;
  await prisma.senderDomain.create({
    data: {
      id: domainId,
      orgId,
      createdById: userId,
      domain: domainName,
      dailyLimit: opts?.domainDailyLimit ?? 50,
      baseDailyLimit: opts?.domainDailyLimit ?? 50,
      warmupEnabled: false,
      warmupState: "STABLE",
      health: "HEALTHY",
      timezone: "UTC",
      lastResetAt: new Date(),
    },
  });

  const creds =
    pType === "GMAIL"
      ? encryptJson({
          type: "GMAIL",
          clientId: "cid",
          clientSecret: "sec",
          refreshToken: "ref",
          emailAddress: `sender@${domainName}`,
        } satisfies GmailCredentials)
      : encryptJson({
          type: "SMTP",
          smtpHost: "smtp.example.test",
          smtpPort: 587,
          secure: false,
          username: `sender@${domainName}`,
          password: "secret-smtp-password",
        } satisfies SmtpCredentials);

  await prisma.senderMailbox.create({
    data: {
      id: mailboxId,
      orgId,
      createdById: userId,
      label: `Mailbox ${uid}`,
      providerType: pType,
      credentials: creds,
      emailAddress: `sender@${domainName}`,
      dailyLimit: opts?.mailboxDailyLimit ?? 50,
      baseDailyLimit: opts?.mailboxDailyLimit ?? 50,
      warmupEnabled: false,
      warmupState: "STABLE",
      health: "HEALTHY",
      timezone: "UTC",
      lastResetAt: new Date(),
    },
  });

  await prisma.campaign.create({
    data: {
      id: campaignId,
      orgId,
      createdById: userId,
      name: `Phase 3 Campaign ${uid}`,
      icpDescription: "Phase 3 ICP",
      status: opts?.campaignStatus ?? "SENDING",
      dailySendLimit: opts?.campaignDailyLimit ?? 50,
      senderDomainId: domainId,
      senderMailboxId: mailboxId,
      outreachApprovalMode: "AUTO",
    },
  });

  const leadEmail = `alice_${uid}@prospect.example.test`;
  await prisma.lead.create({
    data: {
      id: leadId,
      campaignId,
      companyName: `Acme ${uid}`,
      firstName: "Alice",
      email: leadEmail,
      ...verifiedEmailProof(leadEmail),
      emailStatus: "FOUND",
      leadState: "QUEUED",
    },
  });

  return { userId, orgId, domainId, mailboxId, campaignId, leadId };
}

function makeFakeProvider(overrides: Partial<MailProvider> = {}): MailProvider {
  return {
    type: "SMTP",
    getCapabilities: () => ({
      supportsIdempotency: false,
      supportsLookup: false,
      reconciliationStrategy: "MANUAL_REVIEW",
    }),
    sendEmail: async (p) => ({ success: true, externalId: p.messageId ?? "ext_default" }),
    fetchReplies: async () => [],
    verify: async () => true,
    ...overrides,
  };
}

describe("Phase 3 Integration — Dispatch, Finalization, Reconciliation & Outbox Wiring", () => {
  before(async () => {
    const dbRows = await prisma.$queryRaw<Array<{ current_database: string }>>`
      SELECT current_database()::text AS "current_database"
    `;
    const dbName = dbRows[0]?.current_database ?? "";
    assert.ok(
      dbName !== "app" && dbName !== "postgres" && dbName.includes("test"),
      `Refusing to run Phase 3 DB test against non-test database: "${dbName}"`,
    );
  });

  after(async () => {
    for (const orgId of createdOrgIds) {
      await prisma.outboxEvent.deleteMany({ where: { organizationId: orgId } }).catch(() => null);
      await prisma.sendIntent.deleteMany({ where: { organizationId: orgId } }).catch(() => null);
    }
    await prisma.quotaReservation.deleteMany({ where: { operationId: { startsWith: "op_p3_" } } }).catch(() => null);
    const campaigns = await prisma.campaign.findMany({
      where: { orgId: { in: createdOrgIds } },
      select: { id: true },
    });
    const campaignIds = campaigns.map((c) => c.id);
    if (campaignIds.length > 0) {
      await prisma.sendIntent.deleteMany({ where: { campaignId: { in: campaignIds } } }).catch(() => null);
      await prisma.reply.deleteMany({ where: { lead: { campaignId: { in: campaignIds } } } }).catch(() => null);
      await prisma.outreachMessage.deleteMany({ where: { lead: { campaignId: { in: campaignIds } } } }).catch(() => null);
      await prisma.leadJourneyEvent.deleteMany({ where: { lead: { campaignId: { in: campaignIds } } } }).catch(() => null);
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

  test("1. Polymorphic dispatch for OUTREACH_MESSAGE and REPLY sets deterministic Message-ID, settles quota once & isolates campaign convergence", async () => {
    const fx = await createOrgFixture();
    const msg = await prisma.outreachMessage.create({
      data: {
        leadId: fx.leadId,
        subject: "Hi {{firstName}} at {{companyName}}",
        body: "Quick question about your workflow.",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });

    const opOut = `op_p3_${randomUUID()}`;
    const authOut = await authorizeAndCreateSendIntent({
      operationId: opOut,
      organizationId: fx.orgId,
      targetType: "OUTREACH_MESSAGE",
      outreachMessageId: msg.id,
      mailboxId: fx.mailboxId,
      idempotencyKey: `p3_out_${msg.id}`,
      sequenceStep: 1,
    });
    assert.equal(authOut.success, true);
    if (!authOut.success) return;

    let capturedOutreachEmail: Record<string, unknown> | undefined;
    let closeCalled = false;
    const outDispatch = await dispatchSendIntent({
      sendIntentId: authOut.sendIntentId,
      workerId: "w_p3_1",
      deps: {
        createProvider: () =>
          makeFakeProvider({
            sendEmail: async (p) => {
              capturedOutreachEmail = p as unknown as Record<string, unknown>;
              return { success: true, externalId: "smtp_out_ext_1" };
            },
            close: () => {
              closeCalled = true;
            },
          }),
      },
    });
    assert.equal(outDispatch.outcome, "SENT");
    assert.equal(closeCalled, true, "dispatchSendIntent must close provider transport after dispatch");
    assert.equal(
      capturedOutreachEmail?.messageId,
      buildDeterministicMessageId({
        idempotencyKey: `p3_out_${msg.id}`,
        fromEmail: (await prisma.senderMailbox.findUnique({ where: { id: fx.mailboxId } }))!.emailAddress,
      }),
    );
    assert.equal(capturedOutreachEmail?.idempotencyKey, `p3_out_${msg.id}`);

    // Duplicate dispatch must be skipped without hitting provider again
    let dupProviderCalls = 0;
    const dupDispatch = await dispatchSendIntent({
      sendIntentId: authOut.sendIntentId,
      workerId: "w_p3_2",
      deps: {
        createProvider: () =>
          makeFakeProvider({
            sendEmail: async () => {
              dupProviderCalls++;
              return { success: true, externalId: "should_not_run" };
            },
          }),
      },
    });
    assert.equal(dupDispatch.outcome, "SKIPPED");
    assert.equal(dupProviderCalls, 0);

    // Campaign converged to COMPLETED after its sole scheduled lead/outreach intent settled SENT
    const campAfterOut = await prisma.campaign.findUnique({ where: { id: fx.campaignId } });
    assert.equal(campAfterOut?.status, "COMPLETED");

    // Downstream terminal handler creates LeadJourneyEvent idempotently
    const term1 = await handleSendIntentTerminalOutcome({ sendIntentId: authOut.sendIntentId });
    const term2 = await handleSendIntentTerminalOutcome({ sendIntentId: authOut.sendIntentId });
    assert.equal(term1.handled, true);
    assert.equal(term1.journeyLogged, true);
    assert.equal(term2.journeyLogged, false); // idempotent on replay!

    const journeyRows = await prisma.leadJourneyEvent.findMany({ where: { leadId: fx.leadId } });
    assert.equal(journeyRows.length, 1);

    // Reply dispatch on the now-COMPLETED campaign
    const reply = await prisma.reply.create({
      data: {
        outreachMessageId: msg.id,
        leadId: fx.leadId,
        body: "Yes, let's chat.",
        providerMessageId: "<inbound-thread-1@prospect.example.test>",
        intent: "POSITIVE",
        draftSubject: "Re: Hi Alice",
        draftBody: "Here are my open times.",
      },
    });

    const opReply = `op_p3_${randomUUID()}`;
    const authReply = await authorizeAndCreateSendIntent({
      operationId: opReply,
      organizationId: fx.orgId,
      targetType: "REPLY",
      replyId: reply.id,
      mailboxId: fx.mailboxId,
      idempotencyKey: `p3_rep_${reply.id}`,
      sentByUserId: fx.userId,
    });
    assert.equal(authReply.success, true);
    if (!authReply.success) return;

    // Reply draftSentAt MUST stay null while PENDING/AUTHORIZED/DISPATCHING
    const preSendReply = await prisma.reply.findUnique({ where: { id: reply.id } });
    assert.equal(preSendReply?.draftDeliveryState, "AUTHORIZED");
    assert.equal(preSendReply?.draftSentAt, null);
    assert.equal(preSendReply?.draftExternalId, null);

    let capturedReplyParams: Record<string, unknown> | undefined;
    const replyDispatch = await dispatchSendIntent({
      sendIntentId: authReply.sendIntentId,
      workerId: "w_p3_reply",
      deps: {
        createProvider: () =>
          makeFakeProvider({
            sendEmail: async (p) => {
              capturedReplyParams = p as unknown as Record<string, unknown>;
              return { success: true, externalId: "smtp_reply_ext_1" };
            },
          }),
      },
    });
    assert.equal(replyDispatch.outcome, "SENT");
    assert.equal(capturedReplyParams?.inReplyTo, "<inbound-thread-1@prospect.example.test>");

    const postSendReply = await prisma.reply.findUnique({ where: { id: reply.id } });
    assert.equal(postSendReply?.draftDeliveryState, "SENT");
    assert.ok(postSendReply?.draftSentAt instanceof Date);
    assert.equal(postSendReply?.draftExternalId, "smtp_reply_ext_1");
    assert.ok((postSendReply?.version ?? 0) >= 3);

    // Downstream reply handler logs LeadJourneyEvent idempotently WITHOUT mutating campaign convergence/metrics
    const replyTerm = await handleSendIntentTerminalOutcome({ sendIntentId: authReply.sendIntentId });
    assert.equal(replyTerm.handled, true);
    assert.equal(replyTerm.convergenceEvaluated, false);

    const campAfterReply = await prisma.campaign.findUnique({ where: { id: fx.campaignId } });
    assert.equal(campAfterReply?.status, "COMPLETED");

    const metrics = await getCampaignForensicMetrics(fx.campaignId);
    assert.equal(metrics.totalIntended, 1, "Outreach forensic metrics must exclude REPLY SendIntents");

    const mailbox = await prisma.senderMailbox.findUnique({ where: { id: fx.mailboxId } });
    const domain = await prisma.senderDomain.findUnique({ where: { id: fx.domainId } });
    assert.equal(mailbox?.currentSent, 2); // 1 outreach + 1 reply
    assert.equal(domain?.currentSent, 2);
  });

  test("2. Definitive failure releases quota and keeps Reply.draftSentAt null + campaign convergence isolated", async () => {
    const fx = await createOrgFixture({ campaignStatus: "COMPLETED" });
    const msg = await prisma.outreachMessage.create({
      data: {
        leadId: fx.leadId,
        subject: "Initial",
        body: "Sent previously",
        approvalStatus: "APPROVED",
        deliveryState: "SENT",
        sentAt: new Date(),
      },
    });
    // Record already-completed outreach intent so COMPLETED state is consistent
    await prisma.sendIntent.create({
      data: {
        organizationId: fx.orgId,
        operationId: `op_p3_prior_${randomUUID()}`,
        leadId: fx.leadId,
        campaignId: fx.campaignId,
        mailboxId: fx.mailboxId,
        targetType: "OUTREACH_MESSAGE",
        outreachMessageId: msg.id,
        sequenceStep: 1,
        idempotencyKey: `p3_prior_${msg.id}`,
        status: "SENT",
      },
    });

    const reply = await prisma.reply.create({
      data: {
        outreachMessageId: msg.id,
        leadId: fx.leadId,
        body: "Interested",
        intent: "POSITIVE",
        draftSubject: "Re: Initial",
        draftBody: "Draft reply",
      },
    });

    const opId = `op_p3_${randomUUID()}`;
    const auth = await authorizeAndCreateSendIntent({
      operationId: opId,
      organizationId: fx.orgId,
      targetType: "REPLY",
      replyId: reply.id,
      mailboxId: fx.mailboxId,
      idempotencyKey: `p3_fail_rep_${reply.id}`,
    });
    assert.equal(auth.success, true);
    if (!auth.success) return;

    const disp = await dispatchSendIntent({
      sendIntentId: auth.sendIntentId,
      workerId: "w_p3_fail",
      deps: {
        createProvider: () =>
          makeFakeProvider({
            sendEmail: async () => ({ success: false, error: "550 5.1.1 User unknown" }),
          }),
      },
    });
    assert.equal(disp.outcome, "FAILED");

    const updatedReply = await prisma.reply.findUnique({ where: { id: reply.id } });
    assert.equal(updatedReply?.draftDeliveryState, "FAILED");
    assert.equal(updatedReply?.draftSentAt, null);
    assert.equal(updatedReply?.draftExternalId, null);
    assert.ok(updatedReply?.draftLastError?.includes("550"));

    const reservations = await prisma.quotaReservation.findMany({ where: { operationId: opId } });
    assert.ok(reservations.every((r) => r.status === "RELEASED"));

    // Campaign COMPLETED status and metrics remain completely isolated from the failed reply
    const campConv = await evaluateCampaignConvergence(fx.campaignId);
    assert.equal(campConv.newState, "COMPLETED");
    const metrics = await getCampaignForensicMetrics(fx.campaignId);
    assert.equal(metrics.breakdown.failed, 0);
  });

  test("3. Ambiguous SMTP error (returned or thrown) -> UNKNOWN, quota stays RESERVED, escalates HUMAN_REVIEW then manual-review settles", async () => {
    const fx = await createOrgFixture({ providerType: "SMTP" });
    const msg = await prisma.outreachMessage.create({
      data: {
        leadId: fx.leadId,
        subject: "SMTP Ambiguity",
        body: "Body",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });

    const opId = `op_p3_${randomUUID()}`;
    const auth = await authorizeAndCreateSendIntent({
      operationId: opId,
      organizationId: fx.orgId,
      outreachMessageId: msg.id,
      mailboxId: fx.mailboxId,
      idempotencyKey: `p3_ambig_${msg.id}`,
    });
    assert.equal(auth.success, true);
    if (!auth.success) return;

    // Even when SmtpProvider catches ECONNRESET and returns {success: false, error}, dispatch marks UNKNOWN!
    const disp = await dispatchSendIntent({
      sendIntentId: auth.sendIntentId,
      workerId: "w_p3_smtp_ambig",
      deps: {
        createProvider: () =>
          makeFakeProvider({
            sendEmail: async () => ({ success: false, error: "ECONNRESET after DATA transmission" }),
          }),
      },
    });
    assert.equal(disp.outcome, "UNKNOWN");

    const resBefore = await prisma.quotaReservation.findMany({ where: { operationId: opId } });
    assert.ok(resBefore.every((r) => r.status === "RESERVED"), "Quota must remain RESERVED on UNKNOWN");

    const mbBefore = await prisma.senderMailbox.findUnique({ where: { id: fx.mailboxId } });
    assert.equal(mbBefore?.currentSent, 0);

    // Non-lookup SMTP escalates immediately on the default sweep (no 5-tick delay required)
    const sweepRes = await sweepUnknownIntents();
    assert.ok(sweepRes.escalatedToHumanReview >= 1);

    const hrIntent = await prisma.sendIntent.findUnique({ where: { id: auth.sendIntentId } });
    assert.equal(hrIntent?.status, "HUMAN_REVIEW");

    const hrOutbox = await prisma.outboxEvent.findFirst({
      where: { operationId: opId, eventType: "SEND_INTENT_HUMAN_REVIEW_REQUIRED" },
    });
    assert.ok(hrOutbox);
    assert.equal(hrOutbox?.organizationId, fx.orgId);

    const hrHandled = await handleSendIntentHumanReviewEvent({
      sendIntentId: auth.sendIntentId,
      reason: "SMTP timeout",
    });
    assert.equal(hrHandled.handled, true);

    // Operator resolves via processOperatorReviewAction (CONFIRM_SENT) -> ACCEPTED + quota CONSUMED once
    const opRes = await processOperatorReviewAction({
      sendIntentId: auth.sendIntentId,
      organizationId: fx.orgId,
      operatorId: fx.userId,
      action: "CONFIRM_SENT",
      reason: "Confirmed in SMTP relay logs",
    });
    assert.equal(opRes.success, true);
    assert.equal(opRes.newState, "ACCEPTED");

    const mbAfter = await prisma.senderMailbox.findUnique({ where: { id: fx.mailboxId } });
    assert.equal(mbAfter?.currentSent, 1);
  });

  test("4. Lookup-capable provider (Gmail): FOUND resolves REPLY UNKNOWN -> SENT+CONSUMED; eventual NOT_FOUND escalates HUMAN_REVIEW", async () => {
    const fx = await createOrgFixture({ providerType: "GMAIL" });
    const msg = await prisma.outreachMessage.create({
      data: {
        leadId: fx.leadId,
        subject: "Initial",
        body: "Hi",
        approvalStatus: "APPROVED",
        deliveryState: "SENT",
        sentAt: new Date(),
      },
    });
    const reply = await prisma.reply.create({
      data: {
        outreachMessageId: msg.id,
        leadId: fx.leadId,
        body: "Tell me more",
        intent: "POSITIVE",
        draftSubject: "Re: Initial",
        draftBody: "Details attached",
      },
    });

    const op1 = `op_p3_${randomUUID()}`;
    const auth1 = await authorizeAndCreateSendIntent({
      operationId: op1,
      organizationId: fx.orgId,
      targetType: "REPLY",
      replyId: reply.id,
      mailboxId: fx.mailboxId,
      idempotencyKey: `p3_gmail_found_${reply.id}`,
    });
    assert.equal(auth1.success, true);
    if (!auth1.success) return;

    const gmailThrowDisp = await dispatchSendIntent({
      sendIntentId: auth1.sendIntentId,
      workerId: "w_p3_gmail_1",
      deps: {
        createProvider: () =>
          makeFakeProvider({
            type: "GMAIL",
            getCapabilities: () => ({
              supportsIdempotency: false,
              supportsLookup: true,
              reconciliationStrategy: "LOOKUP",
            }),
            sendEmail: async () => {
              throw new Error("ETIMEDOUT reading Gmail API response");
            },
          }),
      },
    });
    assert.equal(gmailThrowDisp.outcome, "UNKNOWN");

    // Reconcile FOUND via lookupMessage
    const sweepFound = await sweepUnknownIntents({
      createProvider: () =>
        makeFakeProvider({
          type: "GMAIL",
          getCapabilities: () => ({
            supportsIdempotency: false,
            supportsLookup: true,
            reconciliationStrategy: "LOOKUP",
          }),
          lookupMessage: async () => ({ status: "FOUND", externalId: "gmail_found_777" }),
        }),
    });
    assert.ok(sweepFound.resolvedSent >= 1);

    const resolvedReply = await prisma.reply.findUnique({ where: { id: reply.id } });
    assert.equal(resolvedReply?.draftDeliveryState, "SENT");
    assert.equal(resolvedReply?.draftExternalId, "gmail_found_777");
    assert.ok(resolvedReply?.draftSentAt instanceof Date);

    // Eventual consistency Gmail NOT_FOUND must NOT auto-release quota as FAILED — escalates HUMAN_REVIEW on maxAttempts
    const msg2 = await prisma.outreachMessage.create({
      data: {
        leadId: fx.leadId,
        subject: "Second msg",
        body: "Body 2",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });
    const op2 = `op_p3_${randomUUID()}`;
    const auth2 = await authorizeAndCreateSendIntent({
      operationId: op2,
      organizationId: fx.orgId,
      targetType: "OUTREACH_MESSAGE",
      outreachMessageId: msg2.id,
      mailboxId: fx.mailboxId,
      idempotencyKey: `p3_gmail_notfound_${msg2.id}`,
      sequenceStep: 2,
    });
    assert.equal(auth2.success, true);
    if (!auth2.success) return;

    await dispatchSendIntent({
      sendIntentId: auth2.sendIntentId,
      workerId: "w_p3_gmail_2",
      deps: {
        createProvider: () =>
          makeFakeProvider({
            type: "GMAIL",
            getCapabilities: () => ({
              supportsIdempotency: false,
              supportsLookup: true,
              reconciliationStrategy: "LOOKUP",
            }),
            sendEmail: async () => ({ success: false, error: "socket hang up" }),
          }),
      },
    });

    const sweepEventual = await sweepUnknownIntents({
      maxAttempts: 1,
      createProvider: () =>
        makeFakeProvider({
          type: "GMAIL",
          getCapabilities: () => ({
            supportsIdempotency: false,
            supportsLookup: true,
            reconciliationStrategy: "LOOKUP",
          }),
          lookupMessage: async () => ({ status: "NOT_FOUND" }),
        }),
    });
    assert.ok(sweepEventual.escalatedToHumanReview >= 1);

    const evIntent = await prisma.sendIntent.findUnique({ where: { id: auth2.sendIntentId } });
    assert.equal(evIntent?.status, "HUMAN_REVIEW");
    const evRes = await prisma.quotaReservation.findMany({ where: { operationId: op2 } });
    assert.ok(evRes.every((r) => r.status === "RESERVED"));
  });

  test("5. Lease fencing, renewal, invalid/suppressed targets, and stale worker finalization rejection", async () => {
    const fx = await createOrgFixture();
    const otherFx = await createOrgFixture();

    const msg = await prisma.outreachMessage.create({
      data: {
        leadId: fx.leadId,
        subject: "Lease Test",
        body: "Body",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });

    const op1 = `op_p3_${randomUUID()}`;
    const auth = await authorizeAndCreateSendIntent({
      operationId: op1,
      organizationId: fx.orgId,
      outreachMessageId: msg.id,
      mailboxId: fx.mailboxId,
      idempotencyKey: `p3_lease_${msg.id}`,
    });
    assert.equal(auth.success, true);
    if (!auth.success) return;

    // Worker A claims lease and renews it
    const claimA = await claimSendIntentLease({ sendIntentId: auth.sendIntentId, workerId: "worker_A" });
    assert.equal(claimA.granted, true);
    if (!claimA.granted) return;

    const renewA = await renewSendIntentLease({
      sendIntentId: auth.sendIntentId,
      workerId: "worker_A",
      fencingEpoch: claimA.lease.fencingEpoch,
      leaseVersion: claimA.lease.leaseVersion,
    });
    assert.equal(renewA.renewed, true);

    // Concurrent Worker B is blocked by active lease
    const concurrentB = await dispatchSendIntent({
      sendIntentId: auth.sendIntentId,
      workerId: "worker_B",
      deps: { createProvider: () => makeFakeProvider() },
    });
    assert.equal(concurrentB.outcome, "SKIPPED");

    // Simulate expired lease & Worker B takeover (fencingEpoch becomes 2)
    await prisma.sendIntent.update({
      where: { id: auth.sendIntentId },
      data: { leaseExpiresAt: new Date(Date.now() - 10_000) },
    });
    const claimB = await claimSendIntentLease({ sendIntentId: auth.sendIntentId, workerId: "worker_B" });
    assert.equal(claimB.granted, true);
    if (!claimB.granted) return;
    assert.equal(claimB.lease.fencingEpoch, 2);

    // Stale Worker A tries to dispatch with old lease -> fenced SKIPPED, provider never called
    let staleCalled = false;
    const staleDisp = await dispatchSendIntent({
      sendIntentId: auth.sendIntentId,
      workerId: "worker_A",
      lease: claimA.lease,
      deps: {
        createProvider: () =>
          makeFakeProvider({
            sendEmail: async () => {
              staleCalled = true;
              return { success: true, externalId: "nope" };
            },
          }),
      },
    });
    assert.equal(staleDisp.outcome, "SKIPPED");
    assert.equal(staleCalled, false);

    // Stale Worker A tries to finalize with old fencingEpoch -> rejected
    const staleFin = await finalizeSendIntent({
      sendIntentId: auth.sendIntentId,
      operationId: op1,
      outreachMessageId: msg.id,
      workerId: "worker_A",
      expectedVersion: claimA.lease.version,
      fencingEpoch: claimA.lease.fencingEpoch,
      leaseVersion: renewA.nextLeaseVersion,
      nextState: "SENT",
      quotaSettlement: "CONSUMED",
      providerMessageId: "stale_msg",
    });
    assert.equal(staleFin.success, false);
    assert.equal((staleFin as { reason: string }).reason, "SEND_INTENT_CAS_CONFLICT");

    // Cross-organization mailbox ownership violation crafted in DB -> dispatch fails safely & releases quota
    const msgCross = await prisma.outreachMessage.create({
      data: {
        leadId: fx.leadId,
        subject: "Cross org",
        body: "Body",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });
    const crossOp = `op_p3_${randomUUID()}`;
    await prisma.quotaReservation.create({
      data: {
        operationId: crossOp,
        scope: "MAILBOX",
        scopeId: otherFx.mailboxId,
        amount: 1,
        windowStart: new Date(),
        expiresAt: new Date(Date.now() + 3600_000),
        status: "RESERVED",
      },
    });
    const crossIntent = await prisma.sendIntent.create({
      data: {
        organizationId: fx.orgId,
        operationId: crossOp,
        leadId: fx.leadId,
        campaignId: fx.campaignId,
        mailboxId: otherFx.mailboxId, // wrong org!
        targetType: "OUTREACH_MESSAGE",
        outreachMessageId: msgCross.id,
        sequenceStep: 99,
        idempotencyKey: `p3_cross_${msgCross.id}`,
        status: "PENDING",
      },
    });
    const crossDisp = await dispatchSendIntent({
      sendIntentId: crossIntent.id,
      workerId: "w_p3_cross",
      deps: { createProvider: () => makeFakeProvider() },
    });
    assert.equal(crossDisp.outcome, "FAILED");
    const releasedCrossRes = await prisma.quotaReservation.findMany({ where: { operationId: crossOp } });
    assert.ok(releasedCrossRes.every((r) => r.status === "RELEASED"));

    // Invalid XOR target contract (OUTREACH_MESSAGE without outreachMessageId) -> FAILED cleanly, provider never called
    const xorOp = `op_p3_${randomUUID()}`;
    const xorIntent = await prisma.sendIntent.create({
      data: {
        organizationId: fx.orgId,
        operationId: xorOp,
        leadId: fx.leadId,
        campaignId: fx.campaignId,
        mailboxId: fx.mailboxId,
        targetType: "OUTREACH_MESSAGE",
        outreachMessageId: null,
        replyId: null,
        idempotencyKey: `p3_xor_bad_${xorOp}`,
        status: "PENDING",
      },
    }).catch(() => null);
    // Notice Phase 1 CHECK constraint blocks corrupt XOR rows at the PostgreSQL layer!
    assert.equal(xorIntent, null, "SendIntent_target_xor_chk constraint rejects corrupt XOR row in DB");

    // Post-auth suppression check -> FAILED safely without reaching provider
    const fxSup = await createOrgFixture();
    const msgMissing = await prisma.outreachMessage.create({
      data: {
        leadId: fxSup.leadId,
        subject: "To be suppressed mid-flight",
        body: "Body",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });
    const supOp = `op_p3_${randomUUID()}`;
    const authSup = await authorizeAndCreateSendIntent({
      operationId: supOp,
      organizationId: fxSup.orgId,
      outreachMessageId: msgMissing.id,
      mailboxId: fxSup.mailboxId,
      idempotencyKey: `p3_sup_${msgMissing.id}`,
      sequenceStep: 1,
    });
    assert.equal(authSup.success, true, `authSup failed: ${JSON.stringify(authSup)}`);
    if (authSup.success) {
      await prisma.suppression.create({
        data: { orgId: fxSup.orgId, userId: fxSup.userId, email: (await prisma.lead.findUnique({ where: { id: fxSup.leadId } }))!.email!, reason: "Post-auth opt-out" },
      });
      let supProviderCalled = false;
      const supDisp = await dispatchSendIntent({
        sendIntentId: authSup.sendIntentId,
        workerId: "w_p3_sup",
        deps: {
          createProvider: () =>
            makeFakeProvider({
              sendEmail: async () => {
                supProviderCalled = true;
                return { success: true, externalId: "never" };
              },
            }),
        },
      });
      assert.equal(supDisp.outcome, "FAILED");
      assert.equal(supProviderCalled, false);
    }
  });

  test("6. Worker crash/restart recovery & active-window expired takeover moves non-idempotent SMTP to UNKNOWN instead of resending", async () => {
    const fx = await createOrgFixture({ providerType: "SMTP" });

    // Case A: Pre-wire stall (expired <= 5s after attempt) -> safely reclaimed by sweepStaleLeases & dispatched
    const msgPreWire = await prisma.outreachMessage.create({
      data: {
        leadId: fx.leadId,
        subject: "Pre-wire crash",
        body: "Body",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });
    const opPre = `op_p3_${randomUUID()}`;
    const authPre = await authorizeAndCreateSendIntent({
      operationId: opPre,
      organizationId: fx.orgId,
      outreachMessageId: msgPreWire.id,
      mailboxId: fx.mailboxId,
      idempotencyKey: `p3_precrash_${msgPreWire.id}`,
      sequenceStep: 1,
    });
    assert.equal(authPre.success, true);
    if (!authPre.success) return;

    const pastBase = Date.now() - 20_000;
    await prisma.sendIntent.update({
      where: { id: authPre.sendIntentId },
      data: {
        status: "DISPATCHING",
        claimedBy: "dead_worker_1",
        fencingEpoch: 1,
        leaseVersion: 1,
        attemptCount: 1,
        lastAttemptAt: new Date(pastBase),
        leaseExpiresAt: new Date(pastBase + 1_000), // expired 1s after claim (<= 5s crash window)
      },
    });

    const stalePre = await sweepStaleLeases();
    assert.ok(stalePre.reclaimed >= 1);
    const reclaimedPre = await prisma.sendIntent.findUnique({ where: { id: authPre.sendIntentId } });
    assert.equal(reclaimedPre?.status, "PENDING");
    assert.equal(reclaimedPre?.fencingEpoch, 2);
    assert.equal(reclaimedPre?.attemptGeneration, 2);
    assert.equal(reclaimedPre?.claimedBy, null);
    assert.equal(reclaimedPre?.leaseExpiresAt, null);
    assert.equal(reclaimedPre?.lastAttemptAt, null);

    const reclaimOutbox = await prisma.outboxEvent.findFirst({
      where: { operationId: opPre, idempotencyKey: `${opPre}:RECLAIM_DISPATCH:g2` },
    });
    assert.ok(reclaimOutbox, "Pre-wire reclaim must emit new SEND_INTENT_DISPATCH_REQUESTED outbox event");

    // Restarted worker dispatches the safely reclaimed pre-wire intent directly without manual lease cleanup
    const postCrashDisp = await dispatchSendIntent({
      sendIntentId: authPre.sendIntentId,
      workerId: "restarted_worker_pre",
      deps: { createProvider: () => makeFakeProvider() },
    });
    assert.equal(postCrashDisp.outcome, "SENT");

    // Case B: Crashed AFTER active 20s dispatch window on non-idempotent SMTP -> MUST NOT blindly re-send!
    // (Use a dedicated campaign fixture since Case A converged fx.campaignId to COMPLETED upon SENT.)
    const fxMid = await createOrgFixture({ providerType: "SMTP" });
    const msgMidFlight = await prisma.outreachMessage.create({
      data: {
        leadId: fxMid.leadId,
        subject: "Mid-flight crash",
        body: "Body",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });
    const opMid = `op_p3_${randomUUID()}`;
    const authMid = await authorizeAndCreateSendIntent({
      operationId: opMid,
      organizationId: fxMid.orgId,
      outreachMessageId: msgMidFlight.id,
      mailboxId: fxMid.mailboxId,
      idempotencyKey: `p3_midcrash_${msgMidFlight.id}`,
      sequenceStep: 1,
    });
    assert.equal(authMid.success, true, `authMid failed: ${JSON.stringify(authMid)}`);
    if (!authMid.success) return;

    await prisma.sendIntent.update({
      where: { id: authMid.sendIntentId },
      data: {
        status: "DISPATCHING",
        claimedBy: "dead_worker_2",
        fencingEpoch: 1,
        leaseVersion: 1,
        attemptCount: 1,
        lastAttemptAt: new Date(Date.now() - 35_000),
        leaseExpiresAt: new Date(Date.now() - 5_000), // 30s active window (> 5s!)
      },
    });

    let smtpCalledOnRestart = false;
    const restartResult = await executeDispatchSendIntentJob({
      jobId: "bull_retry_mid",
      data: { payload: { sendIntentId: authMid.sendIntentId } },
      workerId: "restarted_worker_3",
      deps: {
        createProvider: () =>
          makeFakeProvider({
            sendEmail: async () => {
              smtpCalledOnRestart = true;
              return { success: true, externalId: "dup_smtp_should_not_send" };
            },
          }),
      },
    });

    assert.equal(smtpCalledOnRestart, false, "Restarted worker must NEVER blindly resend ambiguous SMTP intent");
    assert.equal(restartResult.outcome, "UNKNOWN");

    const midRes = await prisma.quotaReservation.findMany({ where: { operationId: opMid } });
    assert.ok(midRes.every((r) => r.status === "RESERVED"));
  });

  test("7. Outbox relay routes SEND_INTENT_DISPATCH_REQUESTED -> sendQueue (`dispatch-send-intent`), honours scheduledFor delay, retries backoff & isolates EMAIL_SEND_REQUESTED", async () => {
    // Drain any outbox events left by earlier test scenarios so this test observes exact relay transitions cleanly.
    await sweepOutboxEvents({
      sendQueue: { add: async () => {} },
      maintenanceQueue: { add: async () => {} },
    });

    const fx = await createOrgFixture();
    const msgNow = await prisma.outreachMessage.create({
      data: {
        leadId: fx.leadId,
        subject: "Relay Now",
        body: "Body",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
      },
    });
    const msgFuture = await prisma.outreachMessage.create({
      data: {
        leadId: fx.leadId,
        subject: "Relay Scheduled",
        body: "Body",
        approvalStatus: "APPROVED",
        deliveryState: "QUEUED",
        followUpStep: 2,
      },
    });

    const opNow = `op_p3_${randomUUID()}`;
    const authNow = await authorizeAndCreateSendIntent({
      operationId: opNow,
      organizationId: fx.orgId,
      outreachMessageId: msgNow.id,
      mailboxId: fx.mailboxId,
      idempotencyKey: `p3_relay_now_${msgNow.id}`,
      sequenceStep: 1,
    });
    assert.equal(authNow.success, true);

    const scheduledAt = new Date(Date.now() + 120_000);
    const opFuture = `op_p3_${randomUUID()}`;
    const authFuture = await authorizeAndCreateSendIntent({
      operationId: opFuture,
      organizationId: fx.orgId,
      outreachMessageId: msgFuture.id,
      mailboxId: fx.mailboxId,
      idempotencyKey: `p3_relay_fut_${msgFuture.id}`,
      sequenceStep: 2,
      scheduledFor: scheduledAt,
    });
    assert.equal(authFuture.success, true);

    // Create a legacy EMAIL_SEND_REQUESTED event that MUST remain strictly isolated
    const legacyKey = `email:p3_legacy_${randomUUID()}`;
    const legacyEvent = await prisma.outboxEvent.create({
      data: {
        organizationId: fx.orgId,
        eventType: "EMAIL_SEND_REQUESTED",
        aggregateType: "OutreachMessage",
        aggregateId: msgNow.id,
        idempotencyKey: legacyKey,
        payload: { outreachMessageId: msgNow.id, leadId: fx.leadId, campaignId: fx.campaignId },
        status: "PENDING",
      },
    });

    const sendAdds: Array<{ name: string; data: Record<string, unknown>; opts: Record<string, unknown> }> = [];
    const maintAdds: Array<{ name: string; data: Record<string, unknown>; opts: Record<string, unknown> }> = [];

    // First sweep fails on sendQueue to verify retry backoff, second sweep succeeds
    const sweepFail = await sweepOutboxEvents({
      sendQueue: {
        add: async () => {
          throw new Error("Transient Redis ECONNRESET");
        },
      },
      maintenanceQueue: { add: async () => {} },
    });
    assert.ok(sweepFail.failed >= 2);

    // Verify failed outbox event got nextRetryAt backoff and isn't prematurely swept before nextRetryAt
    const nowEventRow = await prisma.outboxEvent.findFirst({ where: { operationId: opNow } });
    assert.equal(nowEventRow?.status, "FAILED");
    assert.ok(nowEventRow?.nextRetryAt && nowEventRow.nextRetryAt > new Date());

    // Advance clock past backoff & re-run relay sweep
    const sweepSuccess = await sweepOutboxEvents({
      now: new Date(Date.now() + 30_000),
      sendQueue: {
        add: async (name, data, opts) => {
          sendAdds.push({ name, data, opts: (opts ?? {}) as Record<string, unknown> });
        },
      },
      maintenanceQueue: {
        add: async (name, data, opts) => {
          maintAdds.push({ name, data, opts: (opts ?? {}) as Record<string, unknown> });
        },
      },
    });

    assert.ok(sweepSuccess.published >= 2);

    const dispatchJobs = sendAdds.filter((j) => j.name === "dispatch-send-intent");
    const nowJob = dispatchJobs.find(
      (j) => (j.data.payload as Record<string, unknown>)?.operationId === opNow,
    );
    const scheduledJob = dispatchJobs.find(
      (j) => (j.data.payload as Record<string, unknown>)?.operationId === opFuture,
    );
    assert.ok(nowJob, "Immediate SEND_INTENT_DISPATCH_REQUESTED must relay to sendQueue");
    assert.ok(scheduledJob, "Scheduled SEND_INTENT_DISPATCH_REQUESTED must relay to sendQueue");
    assert.ok(typeof nowJob!.opts.jobId === "string" && !String(nowJob!.opts.jobId).includes(":"));
    assert.ok(typeof scheduledJob!.opts.jobId === "string" && !String(scheduledJob!.opts.jobId).includes(":"));
    assert.ok(Number(scheduledJob!.opts.delay) > 0, "scheduledFor must translate into BullMQ delay");

    // Exhausted relay attempts promote FAILED relay events (non-legacy) to DEAD_LETTER
    const dlOp = `op_p3_dl_${randomUUID()}`;
    const dlEvent = await prisma.outboxEvent.create({
      data: {
        organizationId: fx.orgId,
        eventType: "SEND_INTENT_FAILED",
        aggregateType: "SendIntent",
        aggregateId: `si_dl_${randomUUID()}`,
        idempotencyKey: `${dlOp}:SEND_INTENT_FAILED`,
        operationId: dlOp,
        payload: { sendIntentId: "si_dl", operationId: dlOp },
        status: "FAILED",
        attempts: 5,
      },
    });
    const sweepDead = await sweepOutboxEvents({
      sendQueue: { add: async () => {} },
      maintenanceQueue: { add: async () => {} },
    });
    assert.ok(sweepDead.dead >= 1);
    const dlAfter = await prisma.outboxEvent.findUnique({ where: { id: dlEvent.id } });
    assert.equal(dlAfter?.status, "DEAD_LETTER");

    // Legacy EMAIL_SEND_REQUESTED must STILL be untouched PENDING (never claimed, dead-lettered, or routed!)
    const legacyAfter = await prisma.outboxEvent.findUnique({ where: { id: legacyEvent.id } });
    assert.equal(legacyAfter?.status, "PENDING");
    assert.equal(legacyAfter?.attempts, 0);

    // Kill switch gating through worker job handler throws deferrable error (triggers BullMQ retry pre-wire)
    if (authNow.success) {
      setKillSwitch("ORGANIZATION", fx.orgId, true);
      try {
        assert.equal(isKillSwitchActive({ organizationId: fx.orgId }).blocked, true);
        await assert.rejects(
          () => executeDispatchSendIntentJob({ jobId: "ks_job", data: { sendIntentId: authNow.sendIntentId } }),
          /Deferred dispatch/,
        );
      } finally {
        setKillSwitch("ORGANIZATION", fx.orgId, false);
      }
    }

    await prisma.outboxEvent.delete({ where: { id: legacyEvent.id } }).catch(() => null);
  });
});
