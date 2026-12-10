import test from "node:test";
import assert from "node:assert/strict";
import {
  ProbeGuard,
  normalizeMxRecords,
  providerForKnownDomain,
  providerForMxHost,
  providerForMxHosts,
  rendezvousPick,
  type RedisLike,
} from "./probe-guard";
import { FakeRedis } from "./probe-test-helpers";

test("classifies MX hosts into provider buckets", () => {
  assert.equal(providerForMxHost("aspmx.l.google.com."), "google");
  assert.equal(providerForMxHost("alt1.gmail-smtp-in.l.google.com"), "google");
  assert.equal(providerForMxHost("acme-com.mail.protection.outlook.com"), "microsoft");
  assert.equal(providerForMxHost("mta5.am0.yahoodns.net"), "yahoo");
  assert.equal(providerForMxHost("mx0a-001234.pphosted.com"), "gateway");
  assert.equal(providerForMxHost("us-smtp-inbound-1.mimecast.com"), "gateway");
  assert.equal(providerForMxHost("mail.smallbiz.example"), "other");
  assert.equal(providerForMxHost("notgoogle.com"), "other");
});

test("first MX decides the provider; no MX falls back to other", () => {
  assert.equal(providerForMxHosts(["aspmx.l.google.com", "mx.backup.example"]), "google");
  assert.equal(providerForMxHosts(["mx.example", "aspmx.l.google.com"]), "other");
  assert.equal(providerForMxHosts([]), "other");
});

test("known consumer domains skip DNS", () => {
  assert.equal(providerForKnownDomain("Gmail.com"), "google");
  assert.equal(providerForKnownDomain("hotmail.com"), "microsoft");
  assert.equal(providerForKnownDomain("acme.com"), null);
});

test("normalizeMxRecords sorts by priority, strips dots, trims", () => {
  const hosts = normalizeMxRecords([
    { exchange: "B.example.", priority: 20 },
    { exchange: "a.example.", priority: 10 },
    { exchange: ".", priority: 0 },
    { exchange: "c.example", priority: 30 },
    { exchange: "d.example", priority: 40 },
  ]);
  assert.deepEqual(hosts, ["a.example", "b.example", "c.example"]);
});

test("rendezvous: deterministic, balanced, and removing one egress only moves its own domains", () => {
  const all = ["probe-a", "probe-b", "probe-c", "probe-d"];
  const domains = Array.from({ length: 4000 }, (_, i) => `d${i}.example.com`);
  const counts: Record<string, number> = {};
  const before = new Map<string, string>();
  for (const d of domains) {
    const p = rendezvousPick(d, all)!;
    assert.equal(rendezvousPick(d, all), p);
    before.set(d, p);
    counts[p] = (counts[p] ?? 0) + 1;
  }
  for (const id of all) {
    const n = counts[id] ?? 0;
    assert.ok(n > 800 && n < 1200, `${id} got ${n}`);
  }

  const remaining = all.filter((x) => x !== "probe-b");
  let moved = 0;
  for (const d of domains) {
    const now = rendezvousPick(d, remaining)!;
    if (now !== before.get(d)) {
      moved++;
      assert.equal(before.get(d), "probe-b");
    }
  }
  assert.equal(moved, counts["probe-b"]);
  assert.equal(rendezvousPick("x.com", []), null);
});

test("domain facts and MX cache round-trip and expire", async () => {
  let t = 1_000_000;
  const r = new FakeRedis(() => t);
  const g = new ProbeGuard(r, { now: () => t, mxTtlSeconds: 60, factTtlSeconds: 120 });

  assert.equal(await g.getMx("a.com"), null);
  await g.setMx("a.com", ["mx1.a.com"]);
  await g.setMx("none.com", "NONE");
  assert.deepEqual(await g.getMx("a.com"), ["mx1.a.com"]);
  assert.equal(await g.getMx("none.com"), "NONE");

  await g.setFact("a.com", "catch_all");
  assert.equal(await g.getFact("a.com"), "catch_all");

  t += 61_000;
  assert.equal(await g.getMx("a.com"), null);
  assert.equal(await g.getFact("a.com"), "catch_all");
  t += 60_000;
  assert.equal(await g.getFact("a.com"), null);
});

test("breaker opens only after enough samples and a high bad ratio, then closes after cooldown", async () => {
  let t = 5_000_000;
  const r = new FakeRedis(() => t);
  const g = new ProbeGuard(r, { now: () => t, breakerCooldownSeconds: 600 });

  for (let i = 0; i < 14; i++) await g.record("probe-a", "microsoft", "bad");
  assert.equal(await g.openFor("probe-a", "microsoft"), 0, "14 samples is below the minimum");

  await g.record("probe-a", "microsoft", "bad");
  const left = await g.openFor("probe-a", "microsoft");
  assert.ok(left > 0 && left <= 600);
  assert.equal(await g.openFor("probe-a", "google"), 0, "other provider unaffected");
  assert.equal(await g.openFor("probe-b", "microsoft"), 0, "other egress unaffected");

  t += 601_000;
  assert.equal(await g.openFor("probe-a", "microsoft"), 0);
});

test("healthy traffic never trips the breaker", async () => {
  let t = 9_000_000;
  const r = new FakeRedis(() => t);
  const g = new ProbeGuard(r, { now: () => t });
  for (let i = 0; i < 60; i++) await g.record("probe-a", "google", "ok");
  for (let i = 0; i < 10; i++) await g.record("probe-a", "google", "bad"); // 10/70 = 14%
  assert.equal(await g.openFor("probe-a", "google"), 0);
});

test("old samples fall out of the window", async () => {
  let t = 20_000_000;
  const r = new FakeRedis(() => t);
  const g = new ProbeGuard(r, { now: () => t, breakerWindowMinutes: 5 });
  for (let i = 0; i < 14; i++) await g.record("e", "google", "bad");
  t += 6 * 60_000;
  for (let i = 0; i < 14; i++) await g.record("e", "google", "bad");
  assert.equal(await g.openFor("e", "google"), 0, "14 + 14 never share a 5-minute window");
});

test("redis failures degrade instead of throwing", async () => {
  const errors: string[] = [];
  const broken: RedisLike = {
    get: async () => { throw new Error("down"); },
    set: async () => { throw new Error("down"); },
    incr: async () => { throw new Error("down"); },
    expire: async () => { throw new Error("down"); },
    mget: async () => { throw new Error("down"); },
    ttl: async () => { throw new Error("down"); },
  };
  const g = new ProbeGuard(broken, { onError: (_e, op) => errors.push(op) });
  assert.equal(await g.getMx("a.com"), null);
  assert.equal(await g.getFact("a.com"), null);
  assert.equal(await g.openFor("e", "google"), 0);
  await g.record("e", "google", "bad");
  await g.setFact("a.com", "catch_all");
  assert.deepEqual(await g.aliveEgress(["a", "b"]), ["a", "b"]);
  assert.ok(errors.length >= 5);
});

test("aliveEgress filters on heartbeat and falls back to all when none are alive", async () => {
  const r = new FakeRedis();
  const g = new ProbeGuard(r);
  assert.deepEqual(await g.aliveEgress(["probe-a", "probe-b"]), ["probe-a", "probe-b"]);
  await g.heartbeat("probe-b");
  assert.deepEqual(await g.aliveEgress(["probe-a", "probe-b"]), ["probe-b"]);
});
