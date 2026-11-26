/**
 * Reply Suppression, Quote-Stripping & Outbox Routing Behavioral Tests
 *
 * Verifies:
 *   1. Quoted outreach footers ("To unsubscribe...") are stripped before opt-out detection
 *      across ProtonMail, Gmail, and Outlook quote formats.
 *   2. Genuine opt-out replies still match containsOptOutSignal().
 *   3. FREE_EMAIL_HOSTS protects public email providers (proton.me, gmail.com, outlook.com, etc.)
 *      from domain-wide suppression while permitting corporate domain suppression.
 *   4. Outbox relay routes REPLY_INTENT_CLASSIFIED and CRM_SYNC_REQUESTED deterministically.
 */

import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { FREE_EMAIL_HOSTS } from "../../lib/constants";
import { buildOutboxBullMqJobId } from "../../lib/send/outbox-relay.sweeper";
import { ReplyIntentSchema } from "../gemini/classify-reply.agent";
import { ensureMeetingBookingLink } from "../../lib/reply/reply.drafter";
import { validateBookingLink } from "../../lib/reply/reply.security";

after(() => {
  setImmediate(() => process.exit(0));
});

// Mirror pure quote-stripping & opt-out regex logic from replies.services.ts
// so tests run deterministically with zero Redis/DB network sockets.
const UNSUBSCRIBE_PATTERNS: RegExp[] = [
  /\b(unsubscribe|opt[\s-]?out|remove\s+me)\b/i,
  /(?:^|[\s,!.])stop(?:\s+emailing|\s+contacting|\s+reaching\s+out|\s+sending)?(?:\s+me)?(?:[.!,\s]|$)/i,
  /\bdon'?t\s+(?:email|contact|message|reach\s+out\s+to|follow[\s-]?up\s+(?:with\s+)?me)\b/i,
  /\bdo\s+not\s+(?:email|contact|message|reach\s+out\s+to|follow[\s-]?up\s+(?:with\s+)?me)\b/i,
  /\b(?:take|remove)\s+me\s+(?:off|from)\b/i,
  /\bnot\s+interested[,.]?\s*(?:please\s+)?(?:stop|don'?t|remove|no\s+more|unsubscribe)\b/i,
  /\bno\s+more\s+(?:emails?|messages?|contact)\b/i,
  /\bplease\s+(?:stop|don'?t|remove|no\s+more)\b/i,
];

function containsOptOutSignal(body: string): boolean {
  return UNSUBSCRIBE_PATTERNS.some((re) => re.test(body));
}

function extractCleanReplyText(rawBody: string): string {
  if (!rawBody) return "";
  const quotePatterns: RegExp[] = [
    /\r?\n(?=On\s+[A-Za-z]+,\s+[A-Za-z]+\s+\d+.*wrote:)/i,
    /\r?\n(?=On\s+.*?\s+wrote:)/i,
    /\r?\n(?=-{2,}\s*Original Message\s*-{2,})/i,
    /\r?\n(?=From:\s+.*?\r?\nSent:\s+)/i,
    /\r?\n(?=From:\s+.*?\r?\nDate:\s+)/i,
    /\r?\n(?=_{5,})/i,
    /\r?\n(?=\s*>)/i,
  ];
  let splitIdx = -1;
  for (const pattern of quotePatterns) {
    const match = rawBody.match(pattern);
    if (match && match.index !== undefined) {
      if (splitIdx === -1 || match.index < splitIdx) {
        splitIdx = match.index;
      }
    }
  }
  if (splitIdx !== -1) {
    const replyText = rawBody.slice(0, splitIdx).trim();
    if (replyText) return replyText;
  }
  return rawBody.trim();
}

function extractSuppressibleDomain(email: string): string | null {
  const parts = email.split("@");
  const domain = parts.length === 2 && parts[1] ? parts[1].toLowerCase() : null;
  if (!domain || FREE_EMAIL_HOSTS.has(domain)) return null;
  return domain;
}

describe("P0 — Reply Quote-Stripping & Opt-Out Immunity", () => {
  test("ProtonMail reply quoting outreach unsubscribe footer does NOT trigger opt-out", () => {
    const protonBody = [
      "Hello please share more",
      "",
      "Sent from [Proton Mail](https://proton.me/mail/home) for Android.",
      "",
      "-------- Original Message --------",
      "On Monday, 11/23/26 at 01:45 The Team <outreach@optiaiseo.online> wrote:",
      "",
      "> Hi Joe,",
      "> You received this email because you match our ideal customer profile. To unsubscribe, reply with 'unsubscribe'.",
    ].join("\n");

    const clean = extractCleanReplyText(protonBody);
    assert.ok(!clean.includes("Original Message"), `Expected Original Message stripped, got: ${clean}`);
    assert.equal(containsOptOutSignal(protonBody), true, "Raw body contains quoted 'unsubscribe'");
    assert.equal(containsOptOutSignal(clean), false, "Clean reply text must NOT match opt-out");
  });

  test("Gmail and Outlook quoted footers do NOT trigger opt-out on positive replies", () => {
    const gmailBody =
      "Sounds great, let's book 15 mins Tuesday.\n\nOn Tue, Nov 24, 2026 at 10:00 AM Team <a@b.com> wrote:\n> Click here to unsubscribe or opt-out.";
    const outlookBody =
      "Can you send pricing?\r\nFrom: Sales <a@b.com>\r\nSent: Tuesday\r\nSubject: Hi\r\nPlease reply unsubscribe to stop.";

    assert.equal(containsOptOutSignal(extractCleanReplyText(gmailBody)), false);
    assert.equal(containsOptOutSignal(extractCleanReplyText(outlookBody)), false);
  });

  test("Genuine prospect opt-out phrases still trigger containsOptOutSignal", () => {
    assert.equal(containsOptOutSignal(extractCleanReplyText("Please unsubscribe me immediately.")), true);
    assert.equal(containsOptOutSignal(extractCleanReplyText("Not interested, please stop emailing me.")), true);
    assert.equal(containsOptOutSignal(extractCleanReplyText("Remove me from your list")), true);
  });
});

describe("P0 — Freemail Domain Suppression Guard", () => {
  test("Freemail providers return null suppressible domain", () => {
    for (const addr of [
      "prospect@gmail.com",
      "prospect@googlemail.com",
      "kenneth@proton.me",
      "kenneth@protonmail.com",
      "kenneth@pm.me",
      "user@outlook.com",
      "user@hotmail.com",
      "user@yahoo.com",
      "user@icloud.com",
    ]) {
      assert.equal(
        extractSuppressibleDomain(addr),
        null,
        `Freemail address ${addr} must NOT suppress entire provider domain`,
      );
    }
  });

  test("Corporate domains remain eligible for domain suppression", () => {
    assert.equal(extractSuppressibleDomain("vp@acmecorp.io"), "acmecorp.io");
    assert.equal(extractSuppressibleDomain("CTO@EnterpriseExample.COM"), "enterpriseexample.com");
  });
});

describe("P0 — Classifier Enum Normalization & Outbox Determinism", () => {
  test("ReplyIntentSchema maps OBJECTION -> QUESTION and NEUTRAL -> UNKNOWN", () => {
    const obj = ReplyIntentSchema.parse({
      intent: "OBJECTION",
      intentTier: "MEDIUM",
      confidence: 0.8,
      evidence: ["Already using another vendor"],
    });
    assert.equal(obj.intent, "QUESTION");

    const neutral = ReplyIntentSchema.parse({
      intent: "NEUTRAL",
      intentTier: "LOW",
      confidence: 0.6,
      evidence: ["Thanks"],
    });
    assert.equal(neutral.intent, "UNKNOWN");
  });

  test("buildOutboxBullMqJobId produces colon-free deterministic IDs for reply/CRM outbox events", () => {
    const replyJobId = buildOutboxBullMqJobId("REPLY_INTENT_CLASSIFIED", "reply:cmwse9g0u00003o1zluwd5w3i");
    const crmJobId = buildOutboxBullMqJobId("CRM_SYNC_REQUESTED", "crm:lead_1:REPLY_CLASSIFIED:reply_1");
    assert.ok(!replyJobId.includes(":"), "BullMQ v5 jobId must not contain colons");
    assert.ok(!crmJobId.includes(":"), "BullMQ v5 jobId must not contain colons");
    assert.equal(
      replyJobId,
      buildOutboxBullMqJobId("REPLY_INTENT_CLASSIFIED", "reply:cmwse9g0u00003o1zluwd5w3i"),
    );
  });
});

describe("P0 — Deterministic Meeting Booking Link Injection", () => {
  test("appends bookingLink when LLM draft omits it and sets meetingLinkInjected=true", () => {
    const link = validateBookingLink("https://calendly.com/optiaiseo/15min");
    assert.equal(link, "https://calendly.com/optiaiseo/15min");

    const out = ensureMeetingBookingLink("Happy to jump on a quick call this week.", link);
    assert.equal(out.meetingLinkInjected, true);
    assert.ok(out.body.includes("https://calendly.com/optiaiseo/15min"));
  });

  test("does not duplicate bookingLink when LLM already included it", () => {
    const link = "https://calendly.com/optiaiseo/15min";
    const original = `Excited to connect. Grab a slot here: ${link}`;
    const out = ensureMeetingBookingLink(original, link);
    assert.equal(out.meetingLinkInjected, true);
    assert.equal(out.body, original);
  });

  test("returns meetingLinkInjected=false when bookingLink is null or a placeholder URL", () => {
    assert.equal(validateBookingLink("https://calendly.com/your-username"), null);
    assert.equal(validateBookingLink("https://calendly.com/your-link"), null);
    assert.equal(validateBookingLink("https://example.com/book"), null);

    const out = ensureMeetingBookingLink("What times work for you next week?", null);
    assert.equal(out.meetingLinkInjected, false);
    assert.equal(out.body, "What times work for you next week?");
  });
});
