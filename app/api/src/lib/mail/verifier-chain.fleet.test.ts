import test from "node:test";
import assert from "node:assert/strict";
import { verifyEmailChain, type AdapterResult, type EmailVerifierAdapter } from "./verifier-chain";

function adapter(provider: EmailVerifierAdapter["provider"], result: AdapterResult) {
  const calls: string[] = [];
  const a: EmailVerifierAdapter = {
    provider,
    isConfigured: () => true,
    async verify(email) {
      calls.push(email);
      return result;
    },
  };
  return { a, calls };
}

test("fleet mode: a queued probe stops the chain instead of spending a paid credit", async () => {
  const probe = adapter("SMTP_PROBE", { status: "UNKNOWN", transient: true, reason: "awaiting_probe_fleet" });
  const paid = adapter("MAILS_SO", { status: "VALID", transient: false, reason: "ok" });

  const out = await verifyEmailChain("a@acme.com", [probe.a, paid.a], 2, { leadId: "l1" });

  assert.deepEqual(out, { kind: "transient", reason: "smtp_probe:awaiting_probe_fleet" });
  assert.equal(probe.calls.length, 1);
  assert.equal(paid.calls.length, 0);
});

test("a settled fleet answer is returned like any provider result", async () => {
  const probe = adapter("SMTP_PROBE", { status: "VALID", transient: false, reason: "target_accepted_control_rejected" });
  const paid = adapter("MAILS_SO", { status: "VALID", transient: false, reason: "ok" });
  const out = await verifyEmailChain("a@acme.com", [probe.a, paid.a], 2);
  assert.deepEqual(out, { kind: "result", status: "VALID", provider: "SMTP_PROBE" });
  assert.equal(paid.calls.length, 0);
});

test("a final inconclusive probe (gateway, policy, gave up) still reaches the fallback", async () => {
  const probe = adapter("SMTP_PROBE", { status: "UNKNOWN", transient: false, reason: "accept_all_gateway" });
  const paid = adapter("MAILS_SO", { status: "VALID", transient: false, reason: "ok" });
  const out = await verifyEmailChain("a@acme.com", [probe.a, paid.a], 2);
  assert.deepEqual(out, { kind: "result", status: "VALID", provider: "MAILS_SO" });
  assert.equal(paid.calls.length, 1);
});

test("an ordinary transient probe error (e.g. enqueue failed) still falls through to the next provider", async () => {
  const probe = adapter("SMTP_PROBE", { status: "UNKNOWN", transient: true, reason: "probe_enqueue_failed" });
  const paid = adapter("MAILS_SO", { status: "VALID", transient: false, reason: "ok" });
  const out = await verifyEmailChain("a@acme.com", [probe.a, paid.a], 2);
  assert.deepEqual(out, { kind: "result", status: "VALID", provider: "MAILS_SO" });
});
