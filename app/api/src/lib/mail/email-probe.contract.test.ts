import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_LIMITS,
  applyJobId,
  parseEgressIds,
  probeJobId,
  probeQueueName,
  requeueJobId,
  resolveLimits,
  resultCacheTtl,
  sanitizeEgressId,
} from "./email-probe.contract";

test("queue names and job ids never contain a colon", () => {
  const ids = [
    probeQueueName("probe-a", "google"),
    probeJobId("jane@acme.com", "clx9abc", 123),
    probeJobId("jane@acme.com", undefined, "backfill"),
    probeJobId("jane@acme.com", "weird:id/with spaces", 1),
    applyJobId("lead:1", "jane@acme.com", Date.now()),
    requeueJobId("probe-abc-x-1", 3, 1),
  ];
  for (const id of ids) {
    assert.ok(!id.includes(":"), id);
    assert.ok(!/^\d+$/.test(id), "custom ids cannot be integers");
    assert.ok(/^[A-Za-z0-9-]+$/.test(id), id);
  }
});

test("same email + lead + bucket dedupes; a new bucket does not", () => {
  assert.equal(probeJobId("a@b.com", "l1", 5), probeJobId("a@b.com", "l1", 5));
  assert.notEqual(probeJobId("a@b.com", "l1", 5), probeJobId("a@b.com", "l1", 6));
  assert.notEqual(probeJobId("a@b.com", "l1", 5), probeJobId("a@b.com", "l2", 5));
});

test("apply job id changes hourly so retained jobs cannot block it", () => {
  const t = 1_700_000_000_000;
  assert.equal(applyJobId("l1", "a@b.com", t), applyJobId("l1", "a@b.com", t + 1000));
  assert.notEqual(applyJobId("l1", "a@b.com", t), applyJobId("l1", "a@b.com", t + 3_700_000));
});

test("egress ids are validated", () => {
  assert.equal(sanitizeEgressId(" Probe-A "), "probe-a");
  assert.throws(() => sanitizeEgressId("probe:a"));
  assert.throws(() => sanitizeEgressId("probe_a"));
  assert.throws(() => sanitizeEgressId("-a"));
  assert.deepEqual(parseEgressIds(undefined), ["default"]);
  assert.deepEqual(parseEgressIds("probe-a, probe-b,probe-a"), ["probe-a", "probe-b"]);
});

test("limit overrides merge over defaults and reject nonsense", () => {
  const l = resolveLimits('{"google":{"max":5},"other":{"concurrency":50}}');
  assert.equal(l.google.max, 5);
  assert.equal(l.google.duration, DEFAULT_LIMITS.google.duration);
  assert.equal(l.other.concurrency, 50);
  assert.equal(l.microsoft.max, DEFAULT_LIMITS.microsoft.max);
  assert.throws(() => resolveLimits('{"google":{"max":0}}'));
  assert.deepEqual(resolveLimits(undefined), DEFAULT_LIMITS);
});

test("cache TTLs follow how long an answer stays true", () => {
  const base = { provider: "SMTP_PROBE" as const, reason: "", mxHosts: [] };
  assert.equal(resultCacheTtl({ ...base, status: "VALID", transient: false }), 7 * 86400);
  assert.equal(resultCacheTtl({ ...base, status: "INVALID", transient: false }), 3 * 86400);
  assert.equal(resultCacheTtl({ ...base, status: "UNKNOWN", transient: true }), 600);
  assert.equal(
    resultCacheTtl({ ...base, status: "UNKNOWN", reason: "rejected_by_policy:550 5.7.1", transient: false }),
    15 * 60,
  );
  assert.equal(resultCacheTtl({ ...base, status: "UNKNOWN", transient: false }), 6 * 3600);
});

