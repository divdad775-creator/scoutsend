import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import {
  buildClickTrackingUrl,
  buildOpenTrackingPixelUrl,
  generateUnsubscribeToken,
  isPublicEmailUrl,
  verifyUnsubscribeToken,
} from "./emailTracking";
import {
  DEFAULT_BRAND,
  buildListUnsubscribeHeaders,
  renderEmailTemplate,
} from "./emailTemplate";
import { extractDsnBounceEvidence } from "../modules/webhook/deliverypoll";

describe("email deliverability guards & DSN parsing", () => {
  const originalAppUrl = process.env.APP_URL;
  const originalWebhookSecret = process.env.WEBHOOK_SECRET;

  after(() => {
    if (originalAppUrl === undefined) {
      delete process.env.APP_URL;
    } else {
      process.env.APP_URL = originalAppUrl;
    }

    if (originalWebhookSecret === undefined) {
      delete process.env.WEBHOOK_SECRET;
    } else {
      process.env.WEBHOOK_SECRET = originalWebhookSecret;
    }
  });

  it("isPublicEmailUrl rejects loopback, private network, local, and non-HTTP URLs and accepts public HTTP(S) URLs", () => {
    const rejected = [
      "",
      "http://127.0.0.1:8080",
      "http://127.0.0.1/webhooks/unsubscribe/x",
      "http://localhost:3000",
      "http://0.0.0.0:8080",
      "http://[::1]:8080",
      "http://10.0.0.1/track",
      "https://192.168.1.10/track",
      "https://172.16.0.5/track",
      "http://169.254.169.254/latest",
      "https://mailer.local",
      "https://api.internal",
      "https://intranet",
      "javascript:alert(1)",
      "ftp://files.example.com",
    ];

    for (const candidate of rejected) {
      assert.strictEqual(
        isPublicEmailUrl(candidate),
        false,
        `expected isPublicEmailUrl(${JSON.stringify(candidate)}) to be false`,
      );
    }

    const accepted = [
      "https://app.example.com",
      "https://mailer.optiaiseo.online/webhooks",
      "http://track.example.com:8080",
    ];

    for (const candidate of accepted) {
      assert.strictEqual(
        isPublicEmailUrl(candidate),
        true,
        `expected isPublicEmailUrl(${JSON.stringify(candidate)}) to be true`,
      );
    }
  });

  it("suppresses List-Unsubscribe headers and tracking URLs when APP_URL is loopback", () => {
    process.env.APP_URL = "http://127.0.0.1:8080";
    process.env.WEBHOOK_SECRET = "test-secret";

    assert.strictEqual(buildListUnsubscribeHeaders("msg_1"), null);
    assert.strictEqual(buildOpenTrackingPixelUrl("msg_1"), null);
    assert.strictEqual(
      buildClickTrackingUrl("msg_1", "https://example.com/demo"),
      null,
    );
  });

  it("emits RFC 8058 List-Unsubscribe headers when APP_URL is a public HTTPS origin", () => {
    process.env.APP_URL = "https://mailer.example.com";
    process.env.WEBHOOK_SECRET = "test-secret";

    const headers = buildListUnsubscribeHeaders("msg_1");
    assert.ok(headers, "expected List-Unsubscribe headers for public APP_URL");
    assert.match(
      headers["List-Unsubscribe"] ?? "",
      /^<https:\/\/mailer\.example\.com\/webhooks\/unsubscribe\/.+>$/,
    );
    assert.strictEqual(
      headers["List-Unsubscribe-Post"],
      "List-Unsubscribe=One-Click",
    );

    const openUrl = buildOpenTrackingPixelUrl("msg_1");
    assert.ok(openUrl?.startsWith("https://mailer.example.com/"));

    const clickUrl = buildClickTrackingUrl("msg_1", "https://loom.com/pricing");
    assert.ok(clickUrl?.startsWith("https://mailer.example.com/"));
  });

  it("BRANDED render omits loopback links, empty CTA button, and duplicate unsubscribe copy", () => {
    process.env.APP_URL = "http://127.0.0.1:8080";
    process.env.WEBHOOK_SECRET = "test-secret";

    const rendered = renderEmailTemplate(
      DEFAULT_BRAND,
      {
        subject: "Hi",
        greeting: "",
        opening: "",
        body:
          "Body paragraph.\n\nYou received this email because you match our ideal customer profile. To unsubscribe, reply with 'unsubscribe'.",
        ctaText: "",
        ctaUrl: "https://loom.com",
        closing: "",
        messageId: "msg_1",
      },
      { style: "BRANDED" },
    );

    assert.strictEqual(rendered.html.includes("127.0.0.1"), false);
    assert.strictEqual(rendered.text.includes("127.0.0.1"), false);
    assert.strictEqual(rendered.html.includes("https://loom.com"), false);
    assert.strictEqual(rendered.text.includes("https://loom.com"), false);
    assert.strictEqual(rendered.html.includes("&rarr;"), false);
    assert.strictEqual(rendered.html.includes("\u2192"), false);
    assert.strictEqual(
      rendered.html.toLowerCase().includes("click the unsubscribe link below"),
      false,
    );
    assert.strictEqual(
      rendered.text.toLowerCase().includes("click the unsubscribe link below"),
      false,
    );

    const htmlUnsubMatches =
      rendered.html.match(/you received this email/gi) ?? [];
    const textUnsubMatches =
      rendered.text.match(/you received this email/gi) ?? [];
    assert.strictEqual(htmlUnsubMatches.length, 1);
    assert.strictEqual(textUnsubMatches.length, 1);
    assert.match(rendered.html.toLowerCase(), /reply/);
    assert.match(rendered.text.toLowerCase(), /reply/);
  });

  it("extractDsnBounceEvidence extracts Message-IDs and recipient emails from Gmail and MailChannels/Postfix DSNs", () => {
    const gmailDsn = [
      "Message not delivered",
      "Your message couldn't be delivered to nick.feeney@loom.com because the remote server is misconfigured.",
      "Reporting-MTA: dns; googlemail.com",
      "Final-Recipient: rfc822; nick.feeney@loom.com",
      "Action: failed",
      "Status: 5.1.3",
      "Diagnostic-Code: smtp; 550 5.1.1 NoSuchUser",
      "",
      "X-Original-Message-ID: <ss.9f3ba3c86b6aa2323f668a82aca710b4@optiaiseo.online>",
    ].join("\n");

    const gmailEvidence = extractDsnBounceEvidence(gmailDsn);
    assert.ok(
      gmailEvidence.messageIds.includes(
        "<ss.9f3ba3c86b6aa2323f668a82aca710b4@optiaiseo.online>",
      ),
    );
    assert.ok(gmailEvidence.recipientEmails.includes("nick.feeney@loom.com"));

    const postfixDsn = [
      "This is the mail system at host relay.mailchannels.net.",
      "<matt.doong@electric.ai>: host aspmx.l.google.com said: 550-5.2.1 The email account that you tried to reach is disabled. DisabledUser",
      "Original-Recipient: rfc822;matt.doong@electric.ai",
      "Final-Recipient: rfc822; matt.doong@electric.ai",
      "Action: failed",
      "Status: 5.2.1",
      "",
      "Message-ID: <ss.e21d3ced6a88c4282f0028083b343214@optiaiseo.online>",
    ].join("\n");

    const postfixEvidence = extractDsnBounceEvidence(postfixDsn);
    assert.ok(
      postfixEvidence.messageIds.includes(
        "<ss.e21d3ced6a88c4282f0028083b343214@optiaiseo.online>",
      ),
    );
    assert.ok(postfixEvidence.recipientEmails.includes("matt.doong@electric.ai"));
  });

  it("verifyUnsubscribeToken validates HMAC roundtrip and wrapLinks skips /webhooks/unsubscribe URLs", () => {
    process.env.APP_URL = "https://mailer.example.com";
    process.env.WEBHOOK_SECRET = "test-secret";

    const tok = generateUnsubscribeToken("msg_unsub_1");
    assert.strictEqual(verifyUnsubscribeToken("msg_unsub_1", tok), true);
    assert.strictEqual(verifyUnsubscribeToken("msg_unsub_2", tok), false);
    assert.strictEqual(verifyUnsubscribeToken("msg_unsub_1", tok.slice(0, -1) + "0"), false);
    assert.strictEqual(verifyUnsubscribeToken("", tok), false);

    const rendered = renderEmailTemplate(
      DEFAULT_BRAND,
      {
        subject: "Hi",
        greeting: "",
        opening: "",
        body: "Body text.",
        ctaText: "Visit",
        ctaUrl: "https://loom.com/demo",
        closing: "",
        messageId: "msg_unsub_1",
      },
      { style: "BRANDED", enableClickTracking: true },
    );

    assert.ok(rendered.html.includes(`/webhooks/unsubscribe/${tok}?mid=msg_unsub_1`));
    assert.strictEqual(
      /\/webhook\/track\/click\/[^"']*unsubscribe/i.test(rendered.html),
      false,
    );
    assert.ok(rendered.html.includes("/webhook/track/click/"));
  });
});

