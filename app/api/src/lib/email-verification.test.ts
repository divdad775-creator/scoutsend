import test from "node:test";
import assert from "node:assert/strict";

import {
  EMAIL_VERIFICATION_MAX_AGE_MS,
  hasFreshEmailVerificationProof,
  normalizeEmailCandidate,
  parseNeverBounceResult,
  parseZeroBounceStatus,
} from "./email-verification";

test("normalizes a complete email candidate", () => {
  assert.equal(
    normalizeEmailCandidate("  PERSON@Example.com "),
    "person@example.com",
  );
});

test("rejects masked and redacted email candidates", () => {
  assert.equal(normalizeEmailCandidate("m***@postscript.io"), null);
  assert.equal(normalizeEmailCandidate("***@example.com"), null);
  assert.equal(normalizeEmailCandidate("jo...@example.com"), null);
  assert.equal(normalizeEmailCandidate("jo…@example.com"), null);
  assert.equal(normalizeEmailCandidate("[redacted]@example.com"), null);
});

test("rejects malformed email candidates", () => {
  assert.equal(normalizeEmailCandidate("person.example.com"), null);
  assert.equal(normalizeEmailCandidate("person@@example.com"), null);
  assert.equal(normalizeEmailCandidate("person@example"), null);
  assert.equal(normalizeEmailCandidate(null), null);
});

test("ZeroBounce accepts only its explicit valid status", () => {
  assert.equal(parseZeroBounceStatus("valid"), "VALID");
  assert.equal(parseZeroBounceStatus(" VALID "), "VALID");
});

test("ZeroBounce keeps catch-all, invalid and unknown distinct", () => {
  assert.equal(parseZeroBounceStatus("catch-all"), "CATCH_ALL");
  assert.equal(parseZeroBounceStatus("invalid"), "INVALID");
  assert.equal(parseZeroBounceStatus("spamtrap"), "INVALID");
  assert.equal(parseZeroBounceStatus("abuse"), "INVALID");
  assert.equal(parseZeroBounceStatus("do_not_mail"), "INVALID");
  assert.equal(parseZeroBounceStatus("unknown"), "UNKNOWN");
  assert.equal(parseZeroBounceStatus("new_provider_status"), "UNKNOWN");
  assert.equal(parseZeroBounceStatus(undefined), "UNKNOWN");
});

test("NeverBounce accepts only its explicit valid result", () => {
  assert.equal(parseNeverBounceResult("valid"), "VALID");
  assert.equal(parseNeverBounceResult(" VALID "), "VALID");
});

test("NeverBounce keeps catch-all, invalid and unknown distinct", () => {
  assert.equal(parseNeverBounceResult("catchall"), "CATCH_ALL");
  assert.equal(parseNeverBounceResult("invalid"), "INVALID");
  assert.equal(parseNeverBounceResult("disposable"), "INVALID");
  assert.equal(parseNeverBounceResult("unknown"), "UNKNOWN");
  assert.equal(parseNeverBounceResult("new_provider_result"), "UNKNOWN");
  assert.equal(parseNeverBounceResult(undefined), "UNKNOWN");
});

const now = new Date("2026-11-26T12:00:00.000Z");

function validProof(overrides: Record<string, unknown> = {}) {
  return {
    email: "person@example.com",
    emailVerified: true,
    emailVerifiedAddress: "person@example.com",
    emailVerifiedAt: new Date(now.getTime() - 60_000),
    emailVerificationProvider: "ZEROBOUNCE",
    emailValidationStatus: "VALID",
    ...overrides,
  };
}

test("accepts fresh, address-matched provider verification proof", () => {
  assert.equal(hasFreshEmailVerificationProof(validProof(), now), true);
});

test("rejects proof belonging to a different email address", () => {
  assert.equal(
    hasFreshEmailVerificationProof(
      validProof({ email: "changed@example.com" }),
      now,
    ),
    false,
  );
});

test("rejects legacy Boolean verification without address-bound evidence", () => {
  assert.equal(
    hasFreshEmailVerificationProof(
      validProof({
        emailVerifiedAddress: null,
        emailVerifiedAt: null,
        emailVerificationProvider: null,
      }),
      now,
    ),
    false,
  );
});

test("rejects unknown, catch-all and invalid verification statuses", () => {
  for (const status of ["UNKNOWN", "CATCH_ALL", "INVALID", "RISKY"]) {
    assert.equal(
      hasFreshEmailVerificationProof(
        validProof({ emailValidationStatus: status }),
        now,
      ),
      false,
      `Expected ${status} to be rejected`,
    );
  }
});

test("rejects expired verification proof", () => {
  assert.equal(
    hasFreshEmailVerificationProof(
      validProof({
        emailVerifiedAt: new Date(
          now.getTime() - EMAIL_VERIFICATION_MAX_AGE_MS - 1,
        ),
      }),
      now,
    ),
    false,
  );
});

test("rejects future-dated proof and unknown providers", () => {
  assert.equal(
    hasFreshEmailVerificationProof(
      validProof({
        emailVerifiedAt: new Date(now.getTime() + 60_000),
      }),
      now,
    ),
    false,
  );

  assert.equal(
    hasFreshEmailVerificationProof(
      validProof({ emailVerificationProvider: "UNKNOWN_PROVIDER" }),
      now,
    ),
    false,
  );
});

test("accepts explicit Hunter verification proof", () => {
  assert.equal(
    hasFreshEmailVerificationProof(
      validProof({ emailVerificationProvider: "HUNTER" }),
      now,
    ),
    true,
  );
});
