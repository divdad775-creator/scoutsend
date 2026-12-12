import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  getSweepBatchSize,
  getSweepMode,
  hasVerificationState,
  selectSweepLeads,
  type SweepCandidate,
  type SweepGateInput,
} from "./email-verification-sweep";

function env(values: Record<string, string>): NodeJS.ProcessEnv {
  return values as NodeJS.ProcessEnv;
}

function candidate(id: string, overrides: Partial<SweepCandidate> = {}): SweepCandidate {
  return {
    id,
    enrichmentData: null,
    qualificationScore: 80,
    recommendedAction: null,
    campaign: { qualificationThreshold: 0.5, linkedInAccountId: null },
    ...overrides,
  };
}

const scoreGate = (input: SweepGateInput): boolean => (input.qualificationScore ?? 0) >= 50;

describe("getSweepMode", () => {
  it("defaults to dry-run so nothing is enqueued until enabled", () => {
    assert.equal(getSweepMode(env({})), "dry-run");
  });

  it("accepts on and off in any case", () => {
    assert.equal(getSweepMode(env({ EMAIL_VERIFY_SWEEP_MODE: "ON" })), "on");
    assert.equal(getSweepMode(env({ EMAIL_VERIFY_SWEEP_MODE: " off " })), "off");
  });

  it("falls back to dry-run for unknown values", () => {
    assert.equal(getSweepMode(env({ EMAIL_VERIFY_SWEEP_MODE: "enabled" })), "dry-run");
  });
});

describe("getSweepBatchSize", () => {
  it("defaults to 50", () => {
    assert.equal(getSweepBatchSize(env({})), 50);
  });

  it("accepts integers from 1 to 500", () => {
    assert.equal(getSweepBatchSize(env({ EMAIL_VERIFY_SWEEP_BATCH: "10" })), 10);
    assert.equal(getSweepBatchSize(env({ EMAIL_VERIFY_SWEEP_BATCH: "500" })), 500);
  });

  it("rejects out-of-range and non-integer values", () => {
    for (const value of ["0", "501", "abc", "2.5", "-3"]) {
      assert.equal(getSweepBatchSize(env({ EMAIL_VERIFY_SWEEP_BATCH: value })), 50);
    }
  });
});

describe("hasVerificationState", () => {
  it("is false when there is no verification state", () => {
    assert.equal(hasVerificationState(null), false);
    assert.equal(hasVerificationState(undefined), false);
    assert.equal(hasVerificationState([]), false);
    assert.equal(hasVerificationState({}), false);
    assert.equal(hasVerificationState({ emailVerification: null }), false);
  });

  it("is true when retry state exists", () => {
    assert.equal(hasVerificationState({ emailVerification: { retryCount: 1 } }), true);
  });
});

describe("selectSweepLeads", () => {
  it("skips leads that already carry verification state", () => {
    const leads = [
      candidate("a"),
      candidate("b", { enrichmentData: { emailVerification: { retryCount: 2 } } }),
    ];
    assert.deepEqual(selectSweepLeads(leads, scoreGate, 10).map((lead) => lead.id), ["a"]);
  });

  it("skips leads the cost gate rejects", () => {
    const leads = [candidate("a", { qualificationScore: 20 }), candidate("b")];
    assert.deepEqual(selectSweepLeads(leads, scoreGate, 10).map((lead) => lead.id), ["b"]);
  });

  it("stops at the limit and keeps input order", () => {
    const leads = [candidate("a"), candidate("b"), candidate("c")];
    assert.deepEqual(selectSweepLeads(leads, scoreGate, 2).map((lead) => lead.id), ["a", "b"]);
  });

  it("requires verified email only for campaigns without a LinkedIn account", () => {
    const seen: boolean[] = [];
    const gate = (input: SweepGateInput): boolean => {
      seen.push(input.requireVerifiedEmail);
      return true;
    };
    selectSweepLeads(
      [
        candidate("a"),
        candidate("b", { campaign: { qualificationThreshold: 0.5, linkedInAccountId: "li-1" } }),
      ],
      gate,
      10,
    );
    assert.deepEqual(seen, [true, false]);
  });
});
