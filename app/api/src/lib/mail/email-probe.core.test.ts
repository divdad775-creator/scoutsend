import test from "node:test";
import assert from "node:assert/strict";
import { PROBE_HOP_CAP, type ProbeJobData } from "./email-probe.contract";
import { classifyForBreaker, runProbeJob, type ProbeCoreDeps } from "./email-probe.core";
import type { NativeVerificationResult } from "./native-verifier";
import { ProbeGuard } from "./probe-guard";
import { FakeRedis } from "./probe-test-helpers";

const res = (status: NativeVerificationResult["status"], reason: string, transient = false): NativeVerificationResult => ({
  status, provider: "SMTP_PROBE", reason, transient, mxHosts: ["mx.example.com"],
});
const job = (over: Partial<ProbeJobData> = {}): ProbeJobData => ({
  email: "jane@acme.com", reason: "enrichment", attempt: 0, hops: 0, ...over,
});

function harness(verify: (email: string) => NativeVerificationResult, opts: { provider?: "google" | "other"; cache?: NativeVerificationResult | null } = {}) {
  let t = 1_000_000_000;
  const redis = new FakeRedis(() => t);
  const guard = new ProbeGuard(redis, { now: () => t });
  let calls = 0;
  const deps: ProbeCoreDeps = {
    verifier: { verify: async (e) => { calls++; return verify(e); } },
    guard,
    readCache: async () => opts.cache ?? null,
    egress: "probe-a",
    provider: opts.provider ?? "google",
    random: () => 0.5, // jitter factor exactly 1
  };
  return { deps, guard, redis, calls: () => calls, advance: (ms: number) => { t += ms; } };
}

test("a cached answer is returned without probing", async () => {
  const h = harness(() => { throw new Error("should not probe"); }, { cache: res("VALID", "x") });
  const out = await runProbeJob(job(), h.deps);
  assert.equal(out.action, "done");
  assert.equal(out.action === "done" && out.fromCache, true);
  assert.equal(h.calls(), 0);
});

test("settled results finish immediately", async () => {
  for (const r of [res("VALID", "target_accepted_control_rejected"), res("INVALID", "mailbox_does_not_exist"), res("CATCH_ALL", "control_address_accepted"), res("RISKY", "mailbox_full", true)]) {
    const h = harness(() => r);
    const out = await runProbeJob(job(), h.deps);
    assert.equal(out.action, "done", r.reason);
    assert.equal(out.action === "done" && out.result.status, r.status);
  }
});

test("greylisting requeues on the 5m / 15m / 45m / 2h schedule, then gives up as a final UNKNOWN", async () => {
  const h = harness(() => res("UNKNOWN", "target_retry:450 4.2.0 Greylisted", true));
  const delays: number[] = [];
  let data = job();
  for (let i = 0; i < 4; i++) {
    const out = await runProbeJob(data, h.deps);
    assert.equal(out.action, "requeue");
    if (out.action !== "requeue") return;
    delays.push(out.delayMs);
    assert.equal(out.attempt, i + 1);
    assert.equal(out.hops, i + 1);
    data = { ...data, attempt: out.attempt, hops: out.hops };
  }
  assert.deepEqual(delays, [5 * 60_000, 15 * 60_000, 45 * 60_000, 2 * 3_600_000]);

  const last = await runProbeJob(data, h.deps);
  assert.equal(last.action, "done");
  if (last.action !== "done") return;
  assert.equal(last.result.status, "UNKNOWN");
  assert.equal(last.result.transient, false, "final answer must not leave the lead pending forever");
  assert.match(last.result.reason, /^gave_up:/);
});

test("greylisting alone does not feed the breaker", async () => {
  const h = harness(() => res("UNKNOWN", "target_retry:450 4.2.0 Greylisted", true));
  for (let i = 0; i < 30; i++) await runProbeJob(job(), h.deps);
  assert.equal(await h.guard.openFor("probe-a", "google"), 0);
});

test("policy refusals retry twice, 20 then 40 minutes out, then give up", async () => {
  const h = harness(() => res("UNKNOWN", "rejected_by_policy:550 5.7.1 Client host blocked"));
  const a = await runProbeJob(job(), h.deps);
  const b = await runProbeJob(job({ attempt: 1, hops: 1 }), h.deps);
  const c = await runProbeJob(job({ attempt: 2, hops: 2 }), h.deps);
  assert.deepEqual([a.action, a.action === "requeue" && a.delayMs], ["requeue", 20 * 60_000]);
  assert.deepEqual([b.action, b.action === "requeue" && b.delayMs], ["requeue", 40 * 60_000]);
  assert.equal(c.action, "done");
  assert.equal(c.action === "done" && c.result.reason.startsWith("gave_up:rejected_by_policy"), true);
});

test("a burst of policy refusals opens the breaker; queued jobs then wait instead of probing", async () => {
  const h = harness(() => res("UNKNOWN", "rejected_by_policy:550 5.7.1 blocked"), { provider: "google" });
  for (let i = 0; i < 15; i++) await runProbeJob(job({ email: `u${i}@acme.com` }), h.deps);
  assert.ok((await h.guard.openFor("probe-a", "google")) > 0);

  const before = h.calls();
  const out = await runProbeJob(job({ hops: 3, attempt: 1 }), h.deps);
  assert.equal(h.calls(), before, "no SMTP while the breaker is open");
  assert.equal(out.action, "requeue");
  if (out.action !== "requeue") return;
  assert.equal(out.reason, "circuit_open");
  assert.equal(out.hops, 4);
  assert.equal(out.attempt, 1, "waiting on the breaker must not burn an attempt");
  assert.ok(out.delayMs >= 60_000 && out.delayMs <= 30 * 60_000);

  h.advance(31 * 60_000);
  assert.equal(await h.guard.openFor("probe-a", "google"), 0);
});

test("an open breaker cannot hold a job past the hop cap", async () => {
  const h = harness(() => res("VALID", "x"));
  await h.redis.set("probe:cb:open:probe-a:google", "1", "EX", 1800);
  const out = await runProbeJob(job({ hops: PROBE_HOP_CAP - 1 }), h.deps);
  assert.equal(out.action, "done");
  assert.equal(out.action === "done" && out.result.status, "UNKNOWN");
  assert.equal(out.action === "done" && out.result.transient, false);
});

test("breaker classification", () => {
  const c = (r: NativeVerificationResult, p: "google" | "other" = "google") => classifyForBreaker(r, p);
  assert.equal(c(res("UNKNOWN", "rejected_by_policy:550 5.7.1")), "bad");
  assert.equal(c(res("UNKNOWN", "rejected_by_policy:x"), "other"), "bad");
  assert.equal(c(res("UNKNOWN", "target_retry:421 4.7.0 Try again later", true)), "bad");
  assert.equal(c(res("UNKNOWN", "target_retry:Connection refused", true)), "bad");
  assert.equal(c(res("UNKNOWN", "target_retry:Connection refused", true), "other"), "neutral");
  assert.equal(c(res("UNKNOWN", "target_retry:450 4.2.0 Greylisted", true)), "neutral");
  assert.equal(c(res("UNKNOWN", "control_retry", true)), "neutral");
  assert.equal(c(res("INVALID", "no_mx_records")), "neutral");
  assert.equal(c(res("UNKNOWN", "dns_transient_failure", true)), "neutral");
  assert.equal(c(res("CATCH_ALL", "domain_catch_all_cached")), "neutral");
  assert.equal(c(res("VALID", "target_accepted_control_rejected")), "ok");
  assert.equal(c(res("INVALID", "mailbox_does_not_exist")), "ok");
  assert.equal(c(res("UNKNOWN", "accept_all_gateway")), "ok");
});

test("the 'other' bucket is not tripped by dead recipient servers", async () => {
  const h = harness(() => res("UNKNOWN", "target_retry:Connection refused", true), { provider: "other" });
  for (let i = 0; i < 40; i++) await runProbeJob(job({ email: `u${i}@dead.example` }), h.deps);
  assert.equal(await h.guard.openFor("probe-a", "other"), 0);
});
