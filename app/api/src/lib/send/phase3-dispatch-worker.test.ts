/**
 * Phase 3 Unit & Contract Tests — Mail Providers, Deterministic Message-ID,
 * Ambiguous Error Classification, BullMQ Job IDs, and Worker Job Contracts.
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import {
  buildDeterministicMessageId,
  executeDispatchSendIntentJob,
  buildOutboxBullMqJobId,
  calculateRelayBackoffMs,
  isAmbiguousDeliveryError,
} from "./index";
import { evaluateProviderEvidence } from "./provider-outcome-convergence.engine";
import { OutlookProvider, GmailProvider, SmtpProvider } from "../mail";

describe("Phase 3 — Provider Contracts, Determinism & Worker Job Semantics", () => {
  test("1. Deterministic RFC 5322 Message-ID is stable and PII-free", () => {
    const id1 = buildDeterministicMessageId({
      idempotencyKey: "send_v1_intent_abc",
      fromEmail: "Sarah Connor <sarah@Acme-Corp.com>",
    });
    const id2 = buildDeterministicMessageId({
      idempotencyKey: "send_v1_intent_abc",
      fromEmail: "Sarah Connor <sarah@Acme-Corp.com>",
    });
    const id3 = buildDeterministicMessageId({
      idempotencyKey: "send_v1_intent_def",
      fromEmail: "sarah@acme-corp.com",
    });

    assert.equal(id1, id2);
    assert.notEqual(id1, id3);
    assert.match(id1, /^<ss\.[0-9a-f]{32}@[a-z0-9.-]+>$/);
    assert.ok(!id1.includes("secret") && !id1.includes("sarah"));
  });

  test("2. BullMQ jobId builder produces deterministic colon-free non-numeric IDs", () => {
    const j1 = buildOutboxBullMqJobId(
      "SEND_INTENT_DISPATCH_REQUESTED",
      "send_intent:dispatch:intent_123:g1",
      { sendIntentId: "intent_123", attemptGeneration: 1 },
    );
    const j2 = buildOutboxBullMqJobId(
      "SEND_INTENT_DISPATCH_REQUESTED",
      "send_intent:dispatch:intent_123:g1",
      { sendIntentId: "intent_123", attemptGeneration: 1 },
    );
    const jGen2 = buildOutboxBullMqJobId(
      "SEND_INTENT_DISPATCH_REQUESTED",
      "send_intent:dispatch:intent_123:g2",
      { sendIntentId: "intent_123", attemptGeneration: 2 },
    );
    const jTerm = buildOutboxBullMqJobId("SEND_INTENT_SENT", "op_1:SEND_INTENT_SENT");

    assert.equal(j1, j2);
    assert.notEqual(j1, jGen2);
    assert.ok(!j1.includes(":"), "BullMQ custom jobId must never contain ':'");
    assert.ok(!jTerm.includes(":"), "Terminal outbox jobId must never contain ':'");
    assert.ok(Number.isNaN(Number(j1)), "BullMQ jobId must not be a pure number");
    assert.ok(j1.startsWith("dispatch-send-intent_intent_123_g1_"));
  });

  test("3. Ambiguous error classification distinguishes mid-flight drops from definitive rejections", () => {
    // Ambiguous mid-flight failures -> UNKNOWN (preserve quota, never blindly retry SMTP)
    for (const msg of [
      "ETIMEDOUT: read timeout after 30s",
      "ECONNRESET while reading SMTP response",
      "ESOCKET connection dropped",
      "socket hang up",
      "fetch failed",
      "network error during TLS write",
      "504 Gateway Timeout",
    ]) {
      assert.equal(isAmbiguousDeliveryError(msg), true, `Expected ambiguous: ${msg}`);
    }

    // Definitive rejections / pre-handshake blocks -> FAILED (release quota)
    for (const msg of [
      "550 5.1.1 The email account does not exist",
      "451 temporary service unavailable",
      "429 Too Many Requests",
      "535 Authentication failed",
      "ECONNREFUSED 127.0.0.1:2525",
    ]) {
      assert.equal(isAmbiguousDeliveryError(msg), false, `Expected definitive: ${msg}`);
    }
  });

  test("4. SMTP capabilities & deterministic Message-ID forwarding stay honest (non-idempotent)", async () => {
    const smtp = new SmtpProvider({
      type: "SMTP",
      smtpHost: "smtp.example.test",
      smtpPort: 587,
      secure: false,
      username: "u",
      password: "p",
    });

    const caps = smtp.getCapabilities();
    assert.equal(caps.supportsIdempotency, false);
    assert.equal(caps.supportsLookup, false);
    assert.equal(caps.reconciliationStrategy, "MANUAL_REVIEW");

    let capturedOptions: Record<string, unknown> | undefined;
    (smtp as unknown as { transport: unknown }).transport = {
      sendMail: async (opts: Record<string, unknown>) => {
        capturedOptions = opts;
        return { messageId: opts.messageId };
      },
      verify: async () => true,
      close: () => {},
    };

    const deterministicMsgId = "<ss.1234abcd@example.test>";
    const res = await smtp.sendEmail({
      from: "sender@example.test",
      to: "lead@example.test",
      subject: "Hello",
      html: "<p>Hi</p>",
      text: "Hi",
      messageId: deterministicMsgId,
      idempotencyKey: "key_1",
    });

    assert.equal(res.success, true);
    if (res.success) assert.equal(res.externalId, deterministicMsgId);
    assert.equal(capturedOptions?.messageId, deterministicMsgId);
  });

  test("5. GmailProvider emits Message-ID in MIME and supports rfc822msgid lookup", async () => {
    const gmail = new GmailProvider({
      type: "GMAIL",
      clientId: "cid",
      clientSecret: "sec",
      refreshToken: "ref",
      emailAddress: "rep@example.test",
    });

    let sentRawBase64 = "";
    (gmail as unknown as { gmail: unknown }).gmail = {
      users: {
        messages: {
          send: async (args: { requestBody: { raw: string } }) => {
            sentRawBase64 = args.requestBody.raw;
            return { data: { id: "gmail_msg_99" } };
          },
          list: async (args: { q: string }) => {
            assert.equal(args.q, "rfc822msgid:ss.deadbeef@example.test");
            return { data: { messages: [{ id: "gmail_msg_99" }] } };
          },
          get: async () => ({ data: { id: "gmail_msg_99" } }),
        },
      },
    };

    const sendRes = await gmail.sendEmail({
      from: "rep@example.test",
      to: "lead@example.test",
      subject: "Follow up",
      html: "<p>Hi</p>",
      text: "Hi",
      messageId: "<ss.deadbeef@example.test>",
    });
    assert.equal(sendRes.success, true);
    const decodedMime = Buffer.from(
      sentRawBase64.replace(/-/g, "+").replace(/_/g, "/"),
      "base64",
    ).toString("utf8");
    assert.ok(decodedMime.includes("Message-ID: <ss.deadbeef@example.test>"));

    const lookup = await gmail.lookupMessage({
      idempotencyKey: "k1",
      messageId: "<ss.deadbeef@example.test>",
    });
    assert.deepEqual(lookup, { status: "FOUND", externalId: "gmail_msg_99" });
  });

  test("6. OutlookProvider filters non-X internetMessageHeaders & verifies sent vs draft in lookup", async () => {
    const outlook = new OutlookProvider({
      type: "OUTLOOK",
      clientId: "cid",
      clientSecret: "sec",
      tenantId: "tid",
      refreshToken: "ref",
      emailAddress: "rep@outlook.test",
    });

    let capturedHeaders: Array<{ name: string; value: string }> = [];
    (outlook as unknown as { graphFetch: unknown }).graphFetch = async (
      path: string,
      opts?: { method?: string; body?: string },
    ) => {
      if (path === "/me/messages" && opts?.method === "POST") {
        const parsed = JSON.parse(opts.body ?? "{}");
        capturedHeaders = parsed.internetMessageHeaders ?? [];
        return { id: "graph_draft_1" };
      }
      if (path === "/me/messages/graph_draft_1/send") {
        return {};
      }
      if (path.includes("graph_draft_1")) {
        return { id: "graph_draft_1", isDraft: true };
      }
      return { id: "graph_sent_1", isDraft: false };
    };

    const res = await outlook.sendEmail({
      from: "rep@outlook.test",
      to: "lead@example.test",
      subject: "Subject",
      html: "<p>Body</p>",
      text: "Body",
      idempotencyKey: "idem_outlook_1",
      messageId: "<ss.abc@outlook.test>",
      headers: { "Message-ID": "<should-not-pass>", "X-Custom": "ok" },
    });
    assert.equal(res.success, true);
    assert.ok(capturedHeaders.some((h) => h.name === "X-Custom" && h.value === "ok"));
    assert.ok(
      capturedHeaders.some((h) => h.name === "X-ScoutSend-Idempotency-Key" && h.value === "idem_outlook_1"),
    );
    assert.ok(!capturedHeaders.some((h) => h.name.toLowerCase() === "message-id"));

    const draftLookup = await outlook.lookupMessage({
      externalId: "graph_draft_1",
      idempotencyKey: "idem_outlook_1",
    });
    assert.deepEqual(draftLookup, { status: "NOT_FOUND" });
  });

  test("7. Provider evidence rules align for GMAIL / OUTLOOK (eventual) vs RESEND (strong)", () => {
    assert.equal(
      evaluateProviderEvidence({ providerName: "GMAIL", lookupResult: "NOT_FOUND", attemptsCount: 5, maxAttempts: 5 }),
      "MANUAL_REVIEW",
    );
    assert.equal(
      evaluateProviderEvidence({ providerName: "OUTLOOK", lookupResult: "NOT_FOUND", attemptsCount: 1, maxAttempts: 5 }),
      "RETRY_RECONCILIATION",
    );
    assert.equal(
      evaluateProviderEvidence({ providerName: "RESEND", lookupResult: "NOT_FOUND", attemptsCount: 1, maxAttempts: 5 }),
      "FAILED",
    );
  });

  test("8. Relay backoff scales exponentially with cap", () => {
    assert.equal(calculateRelayBackoffMs(1), 5_000);
    assert.equal(calculateRelayBackoffMs(2), 10_000);
    assert.equal(calculateRelayBackoffMs(3), 20_000);
    assert.equal(calculateRelayBackoffMs(20), 600_000);
  });

  test("9. executeDispatchSendIntentJob rejects missing sendIntentId immediately", async () => {
    await assert.rejects(
      () => executeDispatchSendIntentJob({ data: {} }),
      /missing sendIntentId/,
    );
  });
});

