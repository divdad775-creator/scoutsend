import assert from "node:assert/strict";
import test from "node:test";
import { getVerifierOrder } from "./verifier-chain";
import { mapEmailAwesomeStatus, verifyEmailWithEmailAwesome } from "./emailawesome-verifier";

const base = {
  apiKey: "test-key",
  webhookUrl: "https://hooks.test/webhooks/email-validation",
  webhookSecret: "test-secret",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const pending = (id = "v1", status = "PENDING") =>
  jsonResponse({ id, status, email_address: "a@b.co", email_address_status: "PENDING" }, 201);

test("unit: EmailAwesome status mapping keeps VALID, INVALID and CATCH_ALL distinct and fails closed otherwise", () => {
  assert.equal(mapEmailAwesomeStatus("VALID").status, "VALID");
  assert.equal(mapEmailAwesomeStatus("invalid").status, "INVALID");
  assert.equal(mapEmailAwesomeStatus("CATCH_ALL").status, "CATCH_ALL");
  assert.equal(mapEmailAwesomeStatus("PENDING").status, "UNKNOWN");
  assert.equal(mapEmailAwesomeStatus(undefined).status, "UNKNOWN");
});

test("unit: EmailAwesome rejects malformed addresses without calling the API", async () => {
  let calls = 0;
  const result = await verifyEmailWithEmailAwesome("not-an-email", {
    ...base,
    fetcher: async () => {
      calls++;
      return jsonResponse({});
    },
  });
  assert.equal(result.status, "INVALID");
  assert.equal(calls, 0);
});

test("unit: EmailAwesome reports transient not_configured when credentials are missing", async () => {
  const result = await verifyEmailWithEmailAwesome("a@b.co", { apiKey: "", webhookUrl: "", webhookSecret: "" });
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.transient, true);
  assert.equal(result.reason, "not_configured");
});

test("unit: EmailAwesome waits through PENDING_BILLING and maps the callback status", async () => {
  let waitedFor = "";
  const result = await verifyEmailWithEmailAwesome("a@b.co", {
    ...base,
    fetcher: async () => pending("v1", "PENDING_BILLING"),
    results: {
      wait: async (id: string) => {
        waitedFor = id;
        return { id, email: "a@b.co", status: "VALID" };
      },
    },
  });
  assert.equal(result.status, "VALID");
  assert.equal(waitedFor, "v1");
});

test("unit: EmailAwesome keeps the billing cooldown when PENDING_BILLING never resolves", async () => {
  const result = await verifyEmailWithEmailAwesome("a@b.co", {
    ...base,
    fetcher: async () => pending("v1", "PENDING_BILLING"),
    results: { wait: async () => null },
  });
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.transient, true);
  assert.equal(result.reason, "pending_billing");
  assert.equal(result.cooldownMs, 600_000);
});

test("unit: EmailAwesome waits for the callback when the submission is pending and maps its status", async () => {
  let waitedFor = "";
  const result = await verifyEmailWithEmailAwesome("a@b.co", {
    ...base,
    fetcher: async () => pending("v1"),
    results: {
      wait: async (id: string) => {
        waitedFor = id;
        return { id, email: "a@b.co", status: "VALID" };
      },
    },
  });
  assert.equal(result.status, "VALID");
  assert.equal(waitedFor, "v1");
});

test("unit: EmailAwesome returns transient callback_timeout when no callback arrives", async () => {
  const result = await verifyEmailWithEmailAwesome("a@b.co", {
    ...base,
    fetcher: async () => pending("v1"),
    results: { wait: async () => null },
  });
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.transient, true);
  assert.equal(result.reason, "callback_timeout");
});

test("unit: EmailAwesome refuses a callback that belongs to a different address", async () => {
  const result = await verifyEmailWithEmailAwesome("a@b.co", {
    ...base,
    fetcher: async () => pending("v1"),
    results: { wait: async (id: string) => ({ id, email: "x@y.co", status: "VALID" }) },
  });
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.reason, "address_mismatch");
});

test("unit: EmailAwesome maps auth, rate limit and server errors to the right transient cooldowns", async () => {
  const run = (status: number) =>
    verifyEmailWithEmailAwesome("a@b.co", { ...base, fetcher: async () => new Response("", { status }) });
  const forbidden = await run(403);
  assert.equal(forbidden.transient, true);
  assert.equal(forbidden.cooldownMs, 600_000);
  const limited = await run(429);
  assert.equal(limited.cooldownMs, 60_000);
  const failed = await run(500);
  assert.equal(failed.transient, true);
  assert.equal(failed.cooldownMs, undefined);
});

test("unit: getVerifierOrder includes EMAILAWESOME when listed in EMAIL_VERIFIER_ORDER", () => {
  const previous = process.env.EMAIL_VERIFIER_ORDER;
  process.env.EMAIL_VERIFIER_ORDER = "smtp_probe,emailawesome";
  try {
    assert.deepEqual(
      getVerifierOrder().map((adapter) => adapter.provider),
      ["SMTP_PROBE", "EMAILAWESOME"],
    );
  } finally {
    if (previous === undefined) delete process.env.EMAIL_VERIFIER_ORDER;
    else process.env.EMAIL_VERIFIER_ORDER = previous;
  }
});
