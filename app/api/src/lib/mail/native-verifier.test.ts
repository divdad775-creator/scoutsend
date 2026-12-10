import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";

import {
  KeyedLimiter,
  NATIVE_VERIFY_CACHE_PREFIX,
  NativeEmailVerifier,
  cacheTtlSeconds,
  isUserUnknownRejection,
  normalizeProbeEmail,
  parseEnhancedCode,
  shouldCacheVerificationResult,
} from "./native-verifier";
import { ProbeGuard } from "./probe-guard";
import { FakeRedis } from "./probe-test-helpers";
import { probeRcpt, type SmtpProbeResult, type SmtpResultStatus } from "./smtp.probe";

function fakeResult(
  status: SmtpResultStatus,
  code: number | null,
  message: string,
  extra: Partial<SmtpProbeResult> = {},
): SmtpProbeResult {
  return {
    code,
    message,
    stage: "complete",
    status,
    transient: status === "retry",
    usedHeloFallback: false,
    tlsUsed: false,
    mxHost: "mx1.example.com",
    timings: {
      connectMs: 1, bannerMs: 1, ehloMs: 1, starttlsMs: null,
      tlsMs: null, mailFromMs: 1, rcptToMs: 1, totalMs: 5,
    },
    ...extra,
  };
}

const config = { ehloDomain: "probe.example.net", mailFrom: "check@probe.example.net" };
const mx = async () => [{ exchange: "mx1.example.com.", priority: 10 }];

function verifierWith(responder: (rcpt: string) => SmtpProbeResult) {
  return new NativeEmailVerifier(config, {
    resolveMx: mx,
    randomLocalPart: () => "zz-control",
    probe: async (opts) => responder(opts.rcptTo),
  });
}

test("parses enhanced status codes", () => {
  assert.equal(parseEnhancedCode("550 5.1.1 User unknown"), "5.1.1");
  assert.equal(parseEnhancedCode("550 no enhanced code"), null);
});

test("5.1.1 and M365 5.1.10 RecipientNotFound are user-unknown; 5.1.6, null-MX 5.1.10, and 5.7.x are not", () => {
  assert.equal(isUserUnknownRejection(fakeResult("invalid", 550, "550 5.1.1 No such user")), true);
  assert.equal(isUserUnknownRejection(fakeResult("invalid", 550, "550 5.1.6 Recipient has moved")), false);
  assert.equal(
    isUserUnknownRejection(
      fakeResult(
        "invalid",
        550,
        "550 5.1.10 RESOLVER.ADR.RecipientNotFound; Recipient not found by SMTP address lookup",
      ),
    ),
    true,
  );
  assert.equal(isUserUnknownRejection(fakeResult("invalid", 550, "550 5.1.10 Resolver.ADR.RecipientNotFound")), true);
  assert.equal(isUserUnknownRejection(fakeResult("invalid", 550, "550 5.1.10 Recipient address has null MX")), false);
  assert.equal(isUserUnknownRejection(fakeResult("invalid", 550, "550 5.7.1 Blocked by reputation")), false);
  assert.equal(isUserUnknownRejection(fakeResult("invalid", 550, "550 Blocked, user unknown spamhaus")), false);
  assert.equal(isUserUnknownRejection(fakeResult("invalid", 550, "550 user unknown")), true);
  // Word-anchored \bptr\b / \brbl\b must not match substrings inside recipient domains or words
  assert.equal(
    isUserUnknownRejection(
      fakeResult("invalid", 550, "550 5.1.1 <nobody@marble.com>: User unknown in sptr table"),
    ),
    true,
  );
  assert.equal(
    isUserUnknownRejection(fakeResult("invalid", 550, "550 5.1.1 Client host rejected: cannot find your PTR record")),
    false,
  );
});

test("VALID when target accepted and random control rejected (including Microsoft 365 5.1.10)", async () => {
  const v = verifierWith((rcpt) =>
    rcpt.startsWith("zz-control")
      ? fakeResult("invalid", 550, "550 5.1.1 No such user")
      : fakeResult("valid", 250, "250 2.1.5 OK"),
  );
  const r = await v.verify("jane@example.com");
  assert.equal(r.status, "VALID");
  assert.equal(r.provider, "SMTP_PROBE");

  const vM365 = verifierWith((rcpt) =>
    rcpt.startsWith("zz-control")
      ? fakeResult("invalid", 550, "550 5.1.10 RESOLVER.ADR.RecipientNotFound; Recipient not found by SMTP address lookup")
      : fakeResult("valid", 250, "250 2.1.5 Recipient OK"),
  );
  assert.equal((await vM365.verify("jane@contoso.com")).status, "VALID");
});

test("CATCH_ALL when the control address is also accepted", async () => {
  const v = verifierWith(() => fakeResult("valid", 250, "250 OK"));
  assert.equal((await v.verify("jane@example.com")).status, "CATCH_ALL");
});

test("INVALID only on a clear user-unknown rejection", async () => {
  const v = verifierWith(() => fakeResult("invalid", 550, "550 5.1.1 No such user"));
  assert.equal((await v.verify("nobody@example.com")).status, "INVALID");
});

test("policy rejection stays UNKNOWN, never INVALID", async () => {
  const v = verifierWith(() => fakeResult("invalid", 550, "550 5.7.1 Client host blocked"));
  assert.equal((await v.verify("jane@example.com")).status, "UNKNOWN");
});

test("Postfix / Proton delayed sender, HELO, SPF, and generic RFC 550 rejections stay UNKNOWN", async () => {
  const nonUserUnknownMessages = [
    "550 5.1.8 <check@probe.example.net>: Sender address rejected: Domain not found",
    "550 5.1.7 <check@probe.example.net>: Sender address rejected: undeliverable address",
    "550 5.5.2 <probe>: Helo command rejected: need fully-qualified hostname",
    "550 <kennethdavid256@proton.me>: Recipient address rejected: SPF validation failed",
    "550 Requested action not taken: mailbox unavailable",
    "550 <kennethdavid256@proton.me>: Recipient address rejected: temporarily rejected",
    "550 5.1.1 Service unavailable; Client host [203.0.113.10] blocked using zen.spamhaus.org",
  ];

  for (const msg of nonUserUnknownMessages) {
    assert.equal(isUserUnknownRejection(fakeResult("invalid", 550, msg)), false, `should not mark INVALID: ${msg}`);
    const v = verifierWith(() => fakeResult("invalid", 550, msg));
    assert.equal((await v.verify("kennethdavid256@proton.me")).status, "UNKNOWN", `verifier should return UNKNOWN: ${msg}`);
  }

  // Genuine Proton / Postfix unknown recipient still resolves to INVALID
  const genuineMissing = "550 5.1.1 <nonexistent@proton.me>: Recipient address rejected: User unknown in virtual mailbox table";
  assert.equal(isUserUnknownRejection(fakeResult("invalid", 550, genuineMissing)), true);
  const vMissing = verifierWith(() => fakeResult("invalid", 550, genuineMissing));
  assert.equal((await vMissing.verify("nonexistent@proton.me")).status, "INVALID");
});

test("greylisting / timeouts are UNKNOWN and transient", async () => {
  const v = verifierWith(() => fakeResult("retry", 450, "450 4.2.0 Greylisted"));
  const r = await v.verify("jane@example.com");
  assert.equal(r.status, "UNKNOWN");
  assert.equal(r.transient, true);
});

test("accept-all gateways never produce VALID", async () => {
  const v = verifierWith(() => fakeResult("valid", 250, "250 OK", { providerHint: "proofpoint" }));
  assert.equal((await v.verify("jane@example.com")).status, "UNKNOWN");
});

test("no MX is INVALID; DNS failure is transient UNKNOWN", async () => {
  const noMx = new NativeEmailVerifier(config, {
    resolveMx: async () => { throw Object.assign(new Error("x"), { code: "ENOTFOUND" }); },
  });
  assert.equal((await noMx.verify("a@nodomain.invalid")).status, "INVALID");

  const flaky = new NativeEmailVerifier(config, {
    resolveMx: async () => { throw Object.assign(new Error("x"), { code: "ETIMEOUT" }); },
  });
  const r = await flaky.verify("a@example.com");
  assert.equal(r.status, "UNKNOWN");
  assert.equal(r.transient, true);
});

test("masked addresses are rejected before any network call", async () => {
  const v = verifierWith(() => { throw new Error("should not probe"); });
  assert.equal((await v.verify("m***@example.com")).status, "INVALID");
});

test("v2 cache policy: 3-day INVALID TTL and caches INVALID only for complete + 5.1.1 / 5.1.10", async () => {
  assert.equal(NATIVE_VERIFY_CACHE_PREFIX, "native-verify:v2:");

  const v511 = verifierWith(() => fakeResult("invalid", 550, "550 5.1.1 No such user"));
  const r511 = await v511.verify("nobody@example.com");
  assert.equal(r511.status, "INVALID");
  assert.equal(r511.stage, "complete");
  assert.equal(r511.enhancedCode, "5.1.1");
  assert.equal(shouldCacheVerificationResult(r511), true);
  assert.equal(cacheTtlSeconds(r511), 3 * 24 * 3600);

  // Exchange Online 5.1.10 RecipientNotFound is INVALID and cached
  const v5110 = verifierWith(() =>
    fakeResult(
      "invalid",
      550,
      "550 5.1.10 RESOLVER.ADR.RecipientNotFound; Recipient not found by SMTP address lookup",
    ),
  );
  const r5110 = await v5110.verify("nobody@contoso.com");
  assert.equal(r5110.status, "INVALID");
  assert.equal(r5110.enhancedCode, "5.1.10");
  assert.equal(shouldCacheVerificationResult(r5110), true);

  // RFC 7505 5.1.10 null-MX stays UNKNOWN (never INVALID)
  const vNullMx = verifierWith(() =>
    fakeResult("invalid", 550, "550 5.1.10 Recipient address has null MX"),
  );
  const rNullMx = await vNullMx.verify("nobody@example.com");
  assert.equal(rNullMx.status, "UNKNOWN");

  // Policy UNKNOWN uses short 15m TTL; explicit rate-limit 5xx is transient (10m TTL); gateway UNKNOWN stays 6h
  const vBlocked = verifierWith(() => fakeResult("invalid", 550, "550 5.7.1 Client host blocked"));
  const rBlocked = await vBlocked.verify("jane@example.com");
  assert.equal(rBlocked.status, "UNKNOWN");
  assert.equal(rBlocked.transient, false);
  assert.equal(cacheTtlSeconds(rBlocked), 15 * 60);

  const vRate = verifierWith(() => fakeResult("invalid", 550, "550 Too many connections, rate limit exceeded"));
  const rRate = await vRate.verify("jane@example.com");
  assert.equal(rRate.status, "UNKNOWN");
  assert.equal(rRate.transient, true);
  assert.equal(cacheTtlSeconds(rRate), 10 * 60);

  const vGateway = verifierWith(() => fakeResult("valid", 250, "250 OK", { providerHint: "mimecast" }));
  const rGateway = await vGateway.verify("jane@example.com");
  assert.equal(cacheTtlSeconds(rGateway), 6 * 3600);

  // Un-enhanced 550 user unknown is INVALID, but NOT cached
  const vNoEnh = verifierWith(() => fakeResult("invalid", 550, "550 user unknown"));
  const rNoEnh = await vNoEnh.verify("nobody@example.com");
  assert.equal(rNoEnh.status, "INVALID");
  assert.equal(rNoEnh.enhancedCode, null);
  assert.equal(shouldCacheVerificationResult(rNoEnh), false);

  // No-MX INVALID has no complete RCPT stage + 5.1.1/5.1.10, so NOT cached
  const noMx = new NativeEmailVerifier(config, {
    resolveMx: async () => [],
  });
  const rNoMx = await noMx.verify("nobody@nodomain.invalid");
  assert.equal(rNoMx.status, "INVALID");
  assert.equal(shouldCacheVerificationResult(rNoMx), false);
});

test("smtp.probe joins multi-line replies so earlier-line text is preserved", async () => {
  const server = net.createServer((sock) => {
    sock.write("220-mx.google.com ESMTP\r\n220 Ready\r\n");
    sock.on("data", (buf) => {
      const cmd = buf.toString("utf8").trim().toUpperCase();
      if (cmd.startsWith("EHLO")) {
        sock.write("250 mx.google.com\r\n");
      } else if (cmd.startsWith("MAIL FROM:")) {
        sock.write("250 OK\r\n");
      } else if (cmd.startsWith("RCPT TO:")) {
        sock.write(
          "550-The email account you tried to reach does not exist.\r\n550 Please contact postmaster@example.com\r\n",
        );
      } else if (cmd.startsWith("QUIT")) {
        sock.write("221 Bye\r\n");
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;

  try {
    const res = await probeRcpt({
      host: "127.0.0.1",
      port,
      ehloDomain: "probe.example.net",
      mailFrom: "check@probe.example.net",
      rcptTo: "nobody@example.com",
      useStartTls: false,
    });
    assert.equal(res.providerHint, "google");
    assert.equal(res.stage, "complete");
    assert.equal(res.status, "invalid");
    assert.equal(isUserUnknownRejection(res), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("smtp.probe maps 5xx before rcpt_to to unknown, never invalid", async () => {
  const server = net.createServer((sock) => {
    sock.write("220 mail.protonmail.ch ESMTP Postfix\r\n");
    sock.on("data", (buf) => {
      const cmd = buf.toString("utf8").trim().toUpperCase();
      if (cmd.startsWith("EHLO")) {
        sock.write("250 mail.protonmail.ch\r\n");
      } else if (cmd.startsWith("MAIL FROM:")) {
        sock.write("550 5.1.8 <check@probe.example.net>: Sender address rejected: Domain not found\r\n");
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;

  try {
    const res = await probeRcpt({
      host: "127.0.0.1",
      port,
      ehloDomain: "probe.example.net",
      mailFrom: "check@probe.example.net",
      rcptTo: "kennethdavid256@proton.me",
      useStartTls: false,
    });
    assert.equal(res.stage, "mail_from");
    assert.equal(res.code, 550);
    assert.equal(res.status, "unknown");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ─── v2: domain facts, MX cache, bounded limiter, local normalization ───────

function countingVerifier(responder: (rcpt: string) => SmtpProbeResult) {
  const guard = new ProbeGuard(new FakeRedis());
  const probed: string[] = [];
  let mxLookups = 0;
  const v = new NativeEmailVerifier(config, {
    resolveMx: async () => { mxLookups++; return [{ exchange: "mx1.example.com.", priority: 10 }]; },
    randomLocalPart: () => "zz-control",
    facts: guard,
    probe: async (opts) => { probed.push(opts.rcptTo); return responder(opts.rcptTo); },
  });
  return { v, guard, probed, mxLookups: () => mxLookups };
}

const strict = (rcpt: string) =>
  rcpt.startsWith("zz-control") || rcpt.startsWith("ghost")
    ? fakeResult("invalid", 550, "550 5.1.1 No such user")
    : fakeResult("valid", 250, "250 2.1.5 OK");

test("after one control rejection, later addresses at the domain cost a single probe", async () => {
  const { v, probed } = countingVerifier(strict);
  assert.equal((await v.verify("a@example.com")).status, "VALID");
  assert.deepEqual(probed, ["a@example.com", "zz-control@example.com"]);

  probed.length = 0;
  const second = await v.verify("b@example.com");
  assert.equal(second.status, "VALID");
  assert.equal(second.reason, "target_accepted_domain_rejects_unknown");
  assert.deepEqual(probed, ["b@example.com"]);

  probed.length = 0;
  assert.equal((await v.verify("ghost@example.com")).status, "INVALID");
  assert.deepEqual(probed, ["ghost@example.com"]);
});

test("a catch-all domain is learned once and then answered with zero probes", async () => {
  const { v, probed } = countingVerifier(() => fakeResult("valid", 250, "250 OK"));
  assert.equal((await v.verify("a@example.com")).status, "CATCH_ALL");
  assert.equal(probed.length, 2);

  probed.length = 0;
  const again = await v.verify("b@example.com");
  assert.equal(again.status, "CATCH_ALL");
  assert.equal(again.reason, "domain_catch_all_cached");
  assert.equal(probed.length, 0);
});

test("MX records are looked up once per domain, including 'no MX'", async () => {
  const { v, mxLookups } = countingVerifier(strict);
  await v.verify("a@example.com");
  await v.verify("b@example.com");
  await v.verify("c@example.com");
  assert.equal(mxLookups(), 1);

  let lookups = 0;
  const guard = new ProbeGuard(new FakeRedis());
  const noMx = new NativeEmailVerifier(config, {
    facts: guard,
    resolveMx: async () => { lookups++; throw Object.assign(new Error("x"), { code: "ENOTFOUND" }); },
  });
  assert.equal((await noMx.verify("a@gone.invalid")).status, "INVALID");
  assert.equal((await noMx.verify("b@gone.invalid")).status, "INVALID");
  assert.equal(lookups, 1);
});

test("transient DNS failures are not cached", async () => {
  let lookups = 0;
  const v = new NativeEmailVerifier(config, {
    facts: new ProbeGuard(new FakeRedis()),
    resolveMx: async () => { lookups++; throw Object.assign(new Error("x"), { code: "ETIMEOUT" }); },
  });
  await v.verify("a@flaky.example");
  await v.verify("a@flaky.example");
  assert.equal(lookups, 2);
});

test("a policy block never teaches the cache anything", async () => {
  const { v, guard } = countingVerifier(() => fakeResult("invalid", 550, "550 5.7.1 Client host blocked"));
  assert.equal((await v.verify("a@example.com")).status, "UNKNOWN");
  assert.equal(await guard.getFact("example.com"), null);
});

test("KeyedLimiter caps concurrency per key and forgets idle keys", async () => {
  const lim = new KeyedLimiter(2);
  let active = 0;
  let peak = 0;
  const task = async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
  };
  await Promise.all(Array.from({ length: 10 }, () => lim.run("same.com", task)));
  assert.equal(peak, 2);
  assert.equal(lim.size, 0);

  let other = 0;
  await Promise.all([
    lim.run("a.com", async () => { other++; await new Promise((r) => setTimeout(r, 5)); }),
    lim.run("b.com", async () => { other++; await new Promise((r) => setTimeout(r, 5)); }),
  ]);
  assert.equal(other, 2);
  assert.equal(lim.size, 0);
});

test("KeyedLimiter releases the slot when a task throws", async () => {
  const lim = new KeyedLimiter(1);
  await assert.rejects(lim.run("k", async () => { throw new Error("boom"); }));
  assert.equal(await lim.run("k", async () => "ok"), "ok");
  assert.equal(lim.size, 0);
});

test("normalizeProbeEmail", () => {
  assert.equal(normalizeProbeEmail("  Jane.Doe@Example.COM "), "jane.doe@example.com");
  assert.equal(normalizeProbeEmail("j***@example.com"), null);
  assert.equal(normalizeProbeEmail("nobody"), null);
  assert.equal(normalizeProbeEmail("a@b"), null);
  assert.equal(normalizeProbeEmail("a b@example.com"), null);
  assert.equal(normalizeProbeEmail("a@exa mple.com"), null);
  assert.equal(normalizeProbeEmail(`${"x".repeat(65)}@example.com`), null);
  assert.equal(normalizeProbeEmail("jane@bücher.example"), "jane@xn--bcher-kva.example");
});
