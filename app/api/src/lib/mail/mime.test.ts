import test from "node:test";
import assert from "node:assert/strict";
import { buildRawMime } from "./mime";

test("buildRawMime strips CR/LF from headers to prevent header injection", async () => {
  const raw = (
    await buildRawMime({
      from: 'Alice <alice@example.com>\r\nBcc: evil@attacker.test',
      to: "bob@example.com\nCc: leak@attacker.test",
      subject: "Hello\r\nBcc: inject@attacker.test\r\n\r\nInjected body",
      text: "Hi Bob",
      html: "<p>Hi Bob</p>",
      messageId: "<msg-1@example.com>",
      inReplyTo: "<parent-1@example.com>\r\nX-Injected: yes",
      references: "<root-1@example.com>\n<parent-1@example.com>",
      headers: {
        "List-Unsubscribe": "<https://app.example.com/webhooks/unsubscribe/tok>\r\nBcc: bad@attacker.test",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
    })
  ).toString("utf8");

  const headerSection = raw.split(/\r?\n\r?\n/, 1)[0] ?? "";
  const headerLines = headerSection.split(/\r?\n/);

  assert.equal(
    headerLines.some((line) => /^bcc:/i.test(line) || /^cc:/i.test(line) || /^x-injected:/i.test(line)),
    false,
    `Unexpected injected header in:\n${headerSection}`,
  );
  assert.ok(headerSection.includes("Message-ID: <msg-1@example.com>"));
  assert.ok(headerSection.includes("List-Unsubscribe-Post: List-Unsubscribe=One-Click"));
});

test("buildRawMime RFC 2047 encodes non-ASCII subjects and preserves quoted-printable bodies", async () => {
  const raw = (
    await buildRawMime({
      from: "sales@example.com",
      to: "lead@example.com",
      subject: "Quick question about Müller & Co — café?",
      text: "Hello — plain body with naïve café",
      html: "<p>Hello &mdash; HTML body with na&iuml;ve caf&eacute;</p>",
      messageId: "<ss.deadbeef@example.test>",
    })
  ).toString("utf8");

  const headerSection = raw.split(/\r?\n\r?\n/, 1)[0] ?? "";
  assert.ok(headerSection.includes("Subject: =?UTF-8?"));
  assert.ok(headerSection.includes("Message-ID: <ss.deadbeef@example.test>"));
  assert.ok(raw.includes("Content-Transfer-Encoding: quoted-printable"));
});

test("buildRawMime ignores reserved headers (except explicit Message-ID) and invalid header names", async () => {
  const raw = (
    await buildRawMime({
      from: "real@example.com",
      to: "rcpt@example.com",
      subject: "Real Subject",
      text: "Plain",
      html: "<p>Html</p>",
      messageId: "<fallback@example.com>",
      headers: {
        Subject: "Spoofed Subject",
        From: "spoof@attacker.test",
        "Message-ID": "<override@example.com>",
        "Bad Header With Spaces": "ignored",
        "X-Custom-Tag": "campaign-42",
      },
    })
  ).toString("utf8");

  const headerSection = raw.split(/\r?\n\r?\n/, 1)[0] ?? "";
  assert.equal(headerSection.includes("Spoofed Subject"), false);
  assert.equal(headerSection.includes("spoof@attacker.test"), false);
  assert.equal(headerSection.includes("Bad Header With Spaces"), false);
  assert.ok(headerSection.includes("Message-ID: <override@example.com>"));
  assert.ok(headerSection.includes("X-Custom-Tag: campaign-42"));
});

