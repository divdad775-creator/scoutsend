import test from "node:test";
import assert from "node:assert/strict";

import {
  parseZeroBounceResponse,
  verifyEmailWithZeroBounce,
} from "./zerobounce-verifier";
import {
  parseNeverBounceResponse,
  verifyEmailWithNeverBounce,
} from "./neverbounce-verifier";
import {
  getMaxVerifierAttempts,
  getVerifierOrder,
  hasMailboxVerifier,
  resetVerifierChainState,
  verifyEmailChain,
  type ChainProvider,
  type EmailVerifierAdapter,
} from "./verifier-chain";

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    previous.set(k, process.env[k]);
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }

  try {
    return await fn();
  } finally {
    for (const [k, v] of previous.entries()) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("unit: ZeroBounce parser maps valid, catch-all, proving vs non-proving invalid, and RISKY statuses", () => {
  assert.deepEqual(
    parseZeroBounceResponse(
      { address: "Alice@Example.com", status: "valid", sub_status: "" },
      "alice@example.com",
    ),
    { status: "VALID", transient: false, reason: "valid" },
  );

  assert.deepEqual(
    parseZeroBounceResponse(
      { address: "alice@example.com", status: "catch-all", sub_status: "" },
      "alice@example.com",
    ),
    { status: "CATCH_ALL", transient: false, reason: "catch_all" },
  );

  for (const provingSub of ["mailbox_not_found", "no_dns_entries", "failed_syntax_check"]) {
    assert.deepEqual(
      parseZeroBounceResponse(
        { address: "dead@example.com", status: "invalid", sub_status: provingSub },
        "dead@example.com",
      ),
      { status: "INVALID", transient: false, reason: provingSub },
    );
  }

  for (const uncertainSub of ["mailbox_quota_exceeded", "does_not_accept_mail", "failed_smtp_connection", ""]) {
    const parsed = parseZeroBounceResponse(
      { address: "kennethdavid256@proton.me", status: "invalid", sub_status: uncertainSub },
      "kennethdavid256@proton.me",
    );
    assert.equal(parsed.status, "UNKNOWN");
    assert.equal(parsed.transient, false);
    assert.equal(parsed.reason, `invalid:${uncertainSub || "unspecified"}`);
  }

  for (const riskyStatus of ["spamtrap", "abuse", "do_not_mail"]) {
    assert.deepEqual(
      parseZeroBounceResponse(
        { address: "trap@example.com", status: riskyStatus, sub_status: "" },
        "trap@example.com",
      ),
      { status: "RISKY", transient: false, reason: riskyStatus },
    );
  }

  assert.deepEqual(
    parseZeroBounceResponse(
      { address: "other@example.com", status: "valid", sub_status: "" },
      "alice@example.com",
    ),
    { status: "UNKNOWN", transient: false, reason: "address_mismatch" },
  );
});

test("unit: ZeroBounce parser and client classify error bodies, HTTP status codes, and redact fetch errors", async () => {
  assert.deepEqual(
    parseZeroBounceResponse(
      { error: "Invalid API key or your account ran out of credits" },
      "alice@example.com",
    ),
    {
      status: "UNKNOWN",
      transient: true,
      reason: "account",
      cooldownMs: 10 * 60_000,
    },
  );

  assert.deepEqual(
    parseZeroBounceResponse({ error: "Temporary upstream issue" }, "alice@example.com"),
    { status: "UNKNOWN", transient: true, reason: "error" },
  );

  assert.deepEqual(parseZeroBounceResponse(null, "alice@example.com"), {
    status: "UNKNOWN",
    transient: true,
    reason: "bad_body",
  });

  const missingKey = await verifyEmailWithZeroBounce("alice@example.com", { apiKey: "   " });
  assert.deepEqual(missingKey, {
    status: "UNKNOWN",
    transient: true,
    reason: "not_configured",
  });

  for (const code of [401, 402, 403]) {
    const r = await verifyEmailWithZeroBounce("alice@example.com", {
      apiKey: "zb_secret_test_key",
      fetcher: async () => jsonResponse({}, code),
    });
    assert.equal(r.status, "UNKNOWN");
    assert.equal(r.transient, true);
    assert.equal(r.reason, `http_${code}`);
    assert.equal(r.cooldownMs, 10 * 60_000);
  }

  const throttled = await verifyEmailWithZeroBounce("alice@example.com", {
    apiKey: "zb_secret_test_key",
    fetcher: async () => jsonResponse({}, 429),
  });
  assert.equal(throttled.cooldownMs, 60_000);
  assert.equal(throttled.transient, true);

  const networkLeakError = await verifyEmailWithZeroBounce("alice@example.com", {
    apiKey: "SUPER_SECRET_ZB_KEY",
    fetcher: async (input) => {
      throw new TypeError(`fetch failed for ${String(input)}`);
    },
  });
  assert.equal(networkLeakError.status, "UNKNOWN");
  assert.equal(networkLeakError.transient, true);
  assert.equal(networkLeakError.reason, "TypeError");
  assert.equal(networkLeakError.reason.includes("SUPER_SECRET_ZB_KEY"), false);
});

test("unit: NeverBounce parser maps valid, reliable vs unreliable invalid, catchall, disposable -> RISKY, and error bodies", async () => {
  assert.deepEqual(
    parseNeverBounceResponse({ status: "success", result: "valid", flags: ["has_dns", "has_dns_mx"] }),
    { status: "VALID", transient: false, reason: "valid" },
  );

  assert.deepEqual(
    parseNeverBounceResponse({ status: "success", result: "invalid", flags: ["has_dns", "has_dns_mx"] }),
    { status: "INVALID", transient: false, reason: "invalid" },
  );

  for (const unreliableFlag of ["temporary_dns_error", "connect_fails"]) {
    assert.deepEqual(
      parseNeverBounceResponse({
        status: "success",
        result: "invalid",
        flags: ["has_dns", unreliableFlag],
      }),
      { status: "UNKNOWN", transient: false, reason: "invalid:unreliable" },
    );
  }

  assert.deepEqual(
    parseNeverBounceResponse({ status: "success", result: "catchall", flags: [] }),
    { status: "CATCH_ALL", transient: false, reason: "catch_all" },
  );

  assert.deepEqual(
    parseNeverBounceResponse({ status: "success", result: "disposable", flags: ["disposable_email"] }),
    { status: "RISKY", transient: false, reason: "disposable" },
  );

  assert.deepEqual(
    parseNeverBounceResponse({ status: "auth_failure", message: "Invalid API key" }),
    { status: "UNKNOWN", transient: true, reason: "account", cooldownMs: 10 * 60_000 },
  );

  assert.deepEqual(
    parseNeverBounceResponse({ status: "general_failure", message: "Insufficient credit balance" }),
    { status: "UNKNOWN", transient: true, reason: "account", cooldownMs: 10 * 60_000 },
  );

  assert.deepEqual(
    parseNeverBounceResponse({ status: "throttle_triggered", message: "Rate limit" }),
    { status: "UNKNOWN", transient: true, reason: "throttled", cooldownMs: 60_000 },
  );

  const networkLeakError = await verifyEmailWithNeverBounce("alice@example.com", {
    apiKey: "SUPER_SECRET_NB_KEY",
    fetcher: async (input) => {
      throw new TypeError(`fetch failed for ${String(input)}`);
    },
  });
  assert.equal(networkLeakError.status, "UNKNOWN");
  assert.equal(networkLeakError.transient, true);
  assert.equal(networkLeakError.reason, "TypeError");
  assert.equal(networkLeakError.reason.includes("SUPER_SECRET_NB_KEY"), false);
});

test("unit: verifier chain honors first definitive result, UNKNOWN fallthrough, maxAttempts, cooldown skip, transient, and not_configured", async () => {
  resetVerifierChainState();

  const calls: ChainProvider[] = [];
  const makeAdapter = (
    provider: ChainProvider,
    configured: boolean,
    fn: (email: string) => Promise<{
      status: "VALID" | "INVALID" | "CATCH_ALL" | "RISKY" | "UNKNOWN";
      transient: boolean;
      reason: string;
      cooldownMs?: number;
    }>,
  ): EmailVerifierAdapter => ({
    provider,
    isConfigured: () => configured,
    verify: async (email) => {
      calls.push(provider);
      return fn(email);
    },
  });

  // 1. None configured -> not_configured
  const noneAdapters = [
    makeAdapter("SMTP_PROBE", false, async () => ({ status: "VALID", transient: false, reason: "ok" })),
    makeAdapter("MAILS_SO", false, async () => ({ status: "VALID", transient: false, reason: "ok" })),
  ];
  assert.equal(hasMailboxVerifier(noneAdapters), false);
  assert.deepEqual(await verifyEmailChain("a@b.com", noneAdapters, 2), {
    kind: "not_configured",
  });
  assert.deepEqual(calls, []);

  // 2. First definitive result wins without calling second adapter
  calls.length = 0;
  const firstWins = [
    makeAdapter("SMTP_PROBE", true, async () => ({ status: "VALID", transient: false, reason: "ok" })),
    makeAdapter("MAILS_SO", true, async () => ({ status: "INVALID", transient: false, reason: "rejected" })),
  ];
  assert.deepEqual(await verifyEmailChain("a@b.com", firstWins, 2), {
    kind: "result",
    status: "VALID",
    provider: "SMTP_PROBE",
  });
  assert.deepEqual(calls, ["SMTP_PROBE"]);

  // 3. UNKNOWN falls through to next adapter; definitive fallback wins
  calls.length = 0;
  const fallthroughWins = [
    makeAdapter("SMTP_PROBE", true, async () => ({ status: "UNKNOWN", transient: false, reason: "policy" })),
    makeAdapter("MAILS_SO", true, async () => ({ status: "CATCH_ALL", transient: false, reason: "accept_all" })),
  ];
  assert.deepEqual(await verifyEmailChain("a@b.com", fallthroughWins, 2), {
    kind: "result",
    status: "CATCH_ALL",
    provider: "MAILS_SO",
  });
  assert.deepEqual(calls, ["SMTP_PROBE", "MAILS_SO"]);

  // 4. maxAttempts caps calls when every adapter returns UNKNOWN; firstInconclusive is preserved
  calls.length = 0;
  const fourUnknowns = [
    makeAdapter("SMTP_PROBE", true, async () => ({ status: "UNKNOWN", transient: false, reason: "policy" })),
    makeAdapter("MAILS_SO", true, async () => ({ status: "UNKNOWN", transient: false, reason: "unknown" })),
    makeAdapter("ZEROBOUNCE", true, async () => ({ status: "VALID", transient: false, reason: "valid" })),
    makeAdapter("NEVERBOUNCE", true, async () => ({ status: "VALID", transient: false, reason: "valid" })),
  ];
  assert.deepEqual(await verifyEmailChain("kennethdavid256@proton.me", fourUnknowns, 2), {
    kind: "inconclusive",
    provider: "SMTP_PROBE",
  });
  assert.deepEqual(calls, ["SMTP_PROBE", "MAILS_SO"]);

  // 5. Cooldown skip: 0-credit vendor triggers cooldown, then subsequent lead skips it immediately
  resetVerifierChainState();
  calls.length = 0;
  const cooldownChain = [
    makeAdapter("NEVERBOUNCE", true, async () => ({
      status: "UNKNOWN",
      transient: true,
      reason: "account",
      cooldownMs: 10 * 60_000,
    })),
    makeAdapter("MAILS_SO", true, async () => ({
      status: "VALID",
      transient: false,
      reason: "deliverable",
    })),
  ];
  // Lead 1: NEVERBOUNCE fails & enters cooldown; MAILS_SO answers VALID
  assert.deepEqual(await verifyEmailChain("lead1@acme.com", cooldownChain, 2), {
    kind: "result",
    status: "VALID",
    provider: "MAILS_SO",
  });
  assert.deepEqual(calls, ["NEVERBOUNCE", "MAILS_SO"]);

  // Lead 2: NEVERBOUNCE is in cooldown so it is skipped without calling verify (even with maxAttempts=1!)
  calls.length = 0;
  assert.deepEqual(await verifyEmailChain("lead2@acme.com", cooldownChain, 1), {
    kind: "result",
    status: "VALID",
    provider: "MAILS_SO",
  });
  assert.deepEqual(calls, ["MAILS_SO"]);

  // If ONLY the cooled-down adapter is configured, outcome is transient (not not_configured)
  calls.length = 0;
  assert.deepEqual(await verifyEmailChain("lead3@acme.com", [cooldownChain[0]!], 2), {
    kind: "transient",
    reason: "neverbounce:cooldown",
  });
  assert.deepEqual(calls, []);

  // 6. All configured adapters fail transiently -> transient with joined reasons
  resetVerifierChainState();
  const allTransient = [
    makeAdapter("SMTP_PROBE", true, async () => ({ status: "UNKNOWN", transient: true, reason: "timeout" })),
    makeAdapter("MAILS_SO", true, async () => ({ status: "UNKNOWN", transient: true, reason: "http_503" })),
  ];
  assert.deepEqual(await verifyEmailChain("a@b.com", allTransient, 2), {
    kind: "transient",
    reason: "smtp_probe:timeout,mails_so:http_503",
  });

  resetVerifierChainState();
});

test("unit: getVerifierOrder and getMaxVerifierAttempts parse env settings and keep today's defaults when unset", async () => {
  await withEnv(
    {
      EMAIL_VERIFIER_ORDER: undefined,
      EMAIL_VERIFIER_MAX_ATTEMPTS: undefined,
    },
    () => {
      assert.deepEqual(
        getVerifierOrder().map((a) => a.provider),
        ["SMTP_PROBE", "MAILS_SO"],
      );
      assert.equal(getMaxVerifierAttempts(), 2);
    },
  );

  await withEnv(
    {
      EMAIL_VERIFIER_ORDER: " neverbounce , zerobounce , BOGUS , neverbounce , mails_so ",
      EMAIL_VERIFIER_MAX_ATTEMPTS: "3",
    },
    () => {
      assert.deepEqual(
        getVerifierOrder().map((a) => a.provider),
        ["NEVERBOUNCE", "ZEROBOUNCE", "MAILS_SO"],
      );
      assert.equal(getMaxVerifierAttempts(), 3);
    },
  );

  await withEnv({ EMAIL_VERIFIER_MAX_ATTEMPTS: "99" }, () => {
    assert.equal(getMaxVerifierAttempts(), 2);
  });
});

