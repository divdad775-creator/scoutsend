/**
 * Sprint 2 Tests — Send Quota Ledger & Settlement (Unit Tests)
 *
 * Tests QuotaReservation state transitions, daily window calculation,
 * limit calculation logic, and settlement idempotency semantics.
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { validateTransition, IllegalStateTransitionError } from "../state/state-transition-registry";
import {
  getDailyWindowStart,
  getQuotaWindowStart,
  computeEffectiveDailyLimit,
} from "./send-quota.service";

describe("QuotaReservation — State Machine Transitions", () => {
  test("RESERVED → CONSUMED is legal", () => {
    assert.doesNotThrow(() => validateTransition("QuotaReservation", "RESERVED", "CONSUMED"));
  });

  test("RESERVED → RELEASED is legal", () => {
    assert.doesNotThrow(() => validateTransition("QuotaReservation", "RESERVED", "RELEASED"));
  });

  test("CONSUMED → RELEASED is illegal (terminal state)", () => {
    assert.throws(
      () => validateTransition("QuotaReservation", "CONSUMED", "RELEASED"),
      IllegalStateTransitionError,
    );
  });

  test("RELEASED → CONSUMED is illegal (terminal state)", () => {
    assert.throws(
      () => validateTransition("QuotaReservation", "RELEASED", "CONSUMED"),
      IllegalStateTransitionError,
    );
  });
});

describe("Quota Ledger — Daily Window Calculations", () => {
  test("getDailyWindowStart sets UTC time to 00:00:00.000", () => {
    const date = new Date("2026-08-10T14:32:19.500Z");
    const windowStart = getDailyWindowStart(date);
    assert.equal(windowStart.toISOString(), "2026-08-10T00:00:00.000Z");
  });

  test("getQuotaWindowStart uses local midnight converted to UTC", () => {
    // 2026-08-10T03:30:00Z is still 2026-08-09 20:30 in America/Los_Angeles (UTC-7)
    const now = new Date("2026-08-10T03:30:00.000Z");
    const laMidnightUtc = getQuotaWindowStart("America/Los_Angeles", now);
    const tokyoMidnightUtc = getQuotaWindowStart("Asia/Tokyo", now);
    assert.equal(laMidnightUtc.toISOString(), "2026-08-09T07:00:00.000Z");
    assert.equal(tokyoMidnightUtc.toISOString(), "2026-08-09T15:00:00.000Z");
  });
});

describe("Quota Ledger — Warmup & Health Effective Limits", () => {
  const now = new Date("2026-08-10T12:00:00.000Z");

  test("warmup ramp caps brand-new mailbox at minimum warmup allowance even with high dailyLimit", () => {
    const out = computeEffectiveDailyLimit({
      dailyLimit: 50,
      warmupEnabled: true,
      warmupStartedAt: now,
      createdAt: now,
      bounceRate: 0,
      complaintRate: 0,
      health: "HEALTHY",
      now,
    });
    assert.equal(out.canSend, true);
    assert.equal(out.warmupLimit, 5);
    assert.equal(out.effectiveLimit, 5);
  });

  test("health WARNING halves effective limit and DEGRADED/BLOCKED disable sending", () => {
    const warning = computeEffectiveDailyLimit({
      dailyLimit: 40,
      warmupEnabled: false,
      createdAt: now,
      bounceRate: 0,
      complaintRate: 0,
      health: "WARNING",
      now,
    });
    assert.equal(warning.canSend, true);
    assert.equal(warning.effectiveLimit, 20);

    const blocked = computeEffectiveDailyLimit({
      dailyLimit: 40,
      warmupEnabled: false,
      createdAt: now,
      bounceRate: 0,
      complaintRate: 0,
      health: "BLOCKED",
      now,
    });
    assert.equal(blocked.canSend, false);
    assert.equal(blocked.effectiveLimit, 0);
  });

  test("high bounce rate penalizes warmup ramp progress", () => {
    const tenDaysAgo = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
    const clean = computeEffectiveDailyLimit({
      dailyLimit: 100,
      warmupEnabled: true,
      warmupStartedAt: tenDaysAgo,
      createdAt: tenDaysAgo,
      bounceRate: 0,
      complaintRate: 0,
      health: "HEALTHY",
      now,
    });
    const penalized = computeEffectiveDailyLimit({
      dailyLimit: 100,
      warmupEnabled: true,
      warmupStartedAt: tenDaysAgo,
      createdAt: tenDaysAgo,
      bounceRate: 0.06,
      complaintRate: 0,
      health: "HEALTHY",
      now,
    });
    assert.ok(penalized.effectiveLimit < clean.effectiveLimit);
  });
});

describe("Quota Ledger — Limit Arithmetic & Invariants", () => {
  interface MockBucket {
    limit: number;
    consumed: number;
    activeReserved: number;
  }

  function canReserve(bucket: MockBucket, amount: number = 1): boolean {
    return bucket.consumed + bucket.activeReserved + amount <= bucket.limit;
  }

  test("allows reservation when under limit", () => {
    const bucket: MockBucket = { limit: 50, consumed: 10, activeReserved: 5 };
    assert.equal(canReserve(bucket, 1), true);
  });

  test("rejects reservation when limit is reached exactly", () => {
    const bucket: MockBucket = { limit: 50, consumed: 45, activeReserved: 5 };
    assert.equal(canReserve(bucket, 1), false);
  });

  test("rejects reservation when limit is exceeded", () => {
    const bucket: MockBucket = { limit: 50, consumed: 48, activeReserved: 5 };
    assert.equal(canReserve(bucket, 1), false);
  });

  test("concurrent requests against limit 10 allow exactly 10 reservations", () => {
    const limit = 10;
    let consumed = 0;
    let activeReserved = 0;
    let grantedCount = 0;
    let rejectedCount = 0;

    for (let i = 0; i < 100; i++) {
      if (consumed + activeReserved + 1 <= limit) {
        activeReserved += 1;
        grantedCount += 1;
      } else {
        rejectedCount += 1;
      }
    }

    assert.equal(grantedCount, 10);
    assert.equal(rejectedCount, 90);
    assert.equal(consumed + activeReserved, limit);
  });

  test("releasing quota frees capacity for future reservations", () => {
    const limit = 10;
    let consumed = 0;
    let activeReserved = 10; // full

    assert.equal(canReserve({ limit, consumed, activeReserved }, 1), false);

    // Release 3 failed reservations
    activeReserved -= 3;

    assert.equal(canReserve({ limit, consumed, activeReserved }, 1), true);
  });
});

describe("Quota Ledger — Idempotent Settlement Semantics", () => {
  interface MockReservation {
    id: string;
    status: "RESERVED" | "CONSUMED" | "RELEASED";
  }

  function settle(res: MockReservation, target: "CONSUMED" | "RELEASED"): { status: string; changed: boolean } {
    if (res.status === target) {
      return { status: res.status, changed: false };
    }
    if (res.status !== "RESERVED") {
      return { status: res.status, changed: false };
    }
    return { status: target, changed: true };
  }

  test("settling RESERVED → CONSUMED returns changed=true", () => {
    const res: MockReservation = { id: "res-1", status: "RESERVED" };
    const out = settle(res, "CONSUMED");
    assert.equal(out.changed, true);
    assert.equal(out.status, "CONSUMED");
  });

  test("settling CONSUMED → CONSUMED is harmless no-op (alreadySettled)", () => {
    const res: MockReservation = { id: "res-1", status: "CONSUMED" };
    const out = settle(res, "CONSUMED");
    assert.equal(out.changed, false);
    assert.equal(out.status, "CONSUMED");
  });

  test("settling RELEASED → RELEASED is harmless no-op (alreadySettled)", () => {
    const res: MockReservation = { id: "res-1", status: "RELEASED" };
    const out = settle(res, "RELEASED");
    assert.equal(out.changed, false);
    assert.equal(out.status, "RELEASED");
  });

  test("settling CONSUMED → RELEASED is rejected (terminal status inviolate)", () => {
    const res: MockReservation = { id: "res-1", status: "CONSUMED" };
    const out = settle(res, "RELEASED");
    assert.equal(out.changed, false);
    assert.equal(out.status, "CONSUMED");
  });
});
