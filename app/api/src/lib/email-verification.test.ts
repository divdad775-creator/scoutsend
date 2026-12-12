import test from "node:test";
import assert from "node:assert/strict";

import {
  EMAIL_VERIFICATION_MAX_AGE_MS,
  EMAIL_VERIFICATION_ATTEMPT_MAX_AGE_MS,
  hasRecentEmailVerificationAttempt,
  evaluateEmailGenerationEligibility,
  evaluateSendTimeEmailEligibility,
  getUnknownEmailBreakerMaxRate,
  getUnknownEmailBreakerMinSample,
  getUnknownEmailMaxShare,
  hasFreshEmailVerificationProof,
  isExplicitCatchAllResult,
  isRoleAddress,
  isUnknownSendAllowed,
  isUnknownSendEnabled,
  normalizeEmailCandidate,
  normalizeQualificationScoreTo100,
  normalizeQualificationThresholdTo100,
  parseHunterVerificationStatus,
  parseNeverBounceResult,
  parseZeroBounceStatus,
  unknownSendWhereClauses,
} from "./email-verification";
import {
  resolveCachedEmailVerification,
  shouldAttemptPaidVerification,
} from "../modules/gemini/email-enrichment.agent";
import { buildFollowUpCandidateLeadWhere } from "../modules/gemini/followup.agent";
import { buildEmailSequencePendingStatusWhere } from "../modules/gemini/email-sequence.agent";
import {
  buildTodaySentOrInFlightMessageWhere,
  buildUnknownBreakerMessageWhere,
  computeUnknownEmailDailyCap,
  evaluateUnknownEmailCircuitBreaker,
  isUnknownCapReached,
} from "../modules/gemini/send.agent";
import { authorizeAndCreateSendIntent } from "./send/outbound-authorization.service";
import { prisma } from "./prisma";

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

function recentAttempt(overrides: Record<string, unknown> = {}) {
  return {
    email: "person@example.com",
    emailVerificationAttemptedAddress: "person@example.com",
    emailVerificationAttemptedAt: new Date(now.getTime() - 60_000),
    emailVerificationProvider: "MAILS_SO",
    emailValidationStatus: "UNKNOWN",
    ...overrides,
  };
}

test("reuses a recent provider-backed UNKNOWN attempt for the same address", () => {
  assert.equal(hasRecentEmailVerificationAttempt(recentAttempt(), now), true);
});

test("normalizes email addresses when comparing attempt evidence", () => {
  assert.equal(
    hasRecentEmailVerificationAttempt(
      recentAttempt({
        email: " PERSON@EXAMPLE.COM ",
        emailVerificationAttemptedAddress: "person@example.com",
      }),
      now,
    ),
    true,
  );
});

test("rejects an attempt for a different email address", () => {
  assert.equal(
    hasRecentEmailVerificationAttempt(
      recentAttempt({ email: "changed@example.com" }),
      now,
    ),
    false,
  );
});

test("rejects attempts older than six hours", () => {
  assert.equal(
    hasRecentEmailVerificationAttempt(
      recentAttempt({
        emailVerificationAttemptedAt: new Date(
          now.getTime() - EMAIL_VERIFICATION_ATTEMPT_MAX_AGE_MS - 1,
        ),
      }),
      now,
    ),
    false,
  );
});

test("rejects future-dated attempts", () => {
  assert.equal(
    hasRecentEmailVerificationAttempt(
      recentAttempt({
        emailVerificationAttemptedAt: new Date(now.getTime() + 60_000),
      }),
      now,
    ),
    false,
  );
});

test("rejects attempt evidence without a known provider", () => {
  assert.equal(
    hasRecentEmailVerificationAttempt(
      recentAttempt({ emailVerificationProvider: null }),
      now,
    ),
    false,
  );
});

test("only UNKNOWN and RISKY statuses can use attempt reuse", () => {
  assert.equal(
    hasRecentEmailVerificationAttempt(
      recentAttempt({ emailValidationStatus: "RISKY" }),
      now,
    ),
    true,
  );

  for (const status of ["VALID", "INVALID", "CATCH_ALL"]) {
    assert.equal(
      hasRecentEmailVerificationAttempt(
        recentAttempt({ emailValidationStatus: status }),
        now,
      ),
      false,
      `Expected ${status} to be rejected`,
    );
  }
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

test("accepts explicit Mails.so verification proof", () => {
  assert.equal(
    hasFreshEmailVerificationProof(
      validProof({ emailVerificationProvider: "MAILS_SO" }),
      now,
    ),
    true,
  );
});

test("Hunter parser distinguishes valid, accept_all catch-all, invalid, and unknown", () => {
  assert.equal(parseHunterVerificationStatus("valid"), "VALID");
  assert.equal(parseHunterVerificationStatus("accept_all"), "CATCH_ALL");
  assert.equal(parseHunterVerificationStatus("accept-all"), "CATCH_ALL");
  assert.equal(parseHunterVerificationStatus("invalid"), "INVALID");
  assert.equal(parseHunterVerificationStatus("disposable"), "INVALID");
  assert.equal(parseHunterVerificationStatus("webmail"), "UNKNOWN");
  assert.equal(parseHunterVerificationStatus("unknown"), "UNKNOWN");
  assert.equal(parseHunterVerificationStatus(undefined), "UNKNOWN");
});

test("MX-only / UNKNOWN state is neither verified nor an explicit catch-all result", () => {
  const mxOnlyLead = {
    email: "nick.feeney@example.com",
    emailStatus: "FOUND",
    emailVerified: false,
    emailVerifiedAddress: null,
    emailVerifiedAt: null,
    emailVerificationProvider: null,
    emailValidationStatus: "UNKNOWN",
    emailCatchAll: false,
  };

  assert.equal(isExplicitCatchAllResult(mxOnlyLead), false);
  assert.equal(hasFreshEmailVerificationProof(mxOnlyLead, now), false);

  // Generation requires verified email by default — MX-only UNKNOWN must fail with EMAIL_UNVERIFIED
  const genDecision = evaluateEmailGenerationEligibility({
    lead: mxOnlyLead,
    isLinkedInCampaign: false,
    catchAllPolicy: "SKIP",
    now,
  });
  assert.equal(genDecision.allowed, false);
  assert.equal(genDecision.reasonCode, "EMAIL_UNVERIFIED");

  // Send-time gate fails closed on MX-only UNKNOWN (not treated as SKIP catch-all or deliverable)
  const sendDecision = evaluateSendTimeEmailEligibility({
    lead: mxOnlyLead,
    catchAllPolicy: "SKIP",
    now,
  });
  assert.equal(sendDecision.allowed, false);
  assert.equal(sendDecision.reasonCode, "LEAD_EMAIL_VERIFICATION_REQUIRED");
});

test("generation requires verified email by default for email campaigns and allows LinkedIn campaigns", () => {
  const verifiedLead = {
    emailStatus: "FOUND",
    ...validProof(),
    emailCatchAll: false,
  };

  assert.equal(
    evaluateEmailGenerationEligibility({
      lead: verifiedLead,
      isLinkedInCampaign: false,
      catchAllPolicy: "SKIP",
      now,
    }).allowed,
    true,
  );

  // Legacy emailVerified=true without provider/timestamp/address proof is rejected
  assert.equal(
    evaluateEmailGenerationEligibility({
      lead: {
        email: "person@example.com",
        emailStatus: "FOUND",
        emailVerified: true,
        emailVerifiedAddress: null,
        emailVerifiedAt: null,
        emailVerificationProvider: null,
        emailValidationStatus: "VALID",
        emailCatchAll: false,
      },
      isLinkedInCampaign: false,
      catchAllPolicy: "SKIP",
      now,
    }).allowed,
    false,
  );

  // Expired (>30d) proof is rejected for generation
  assert.equal(
    evaluateEmailGenerationEligibility({
      lead: {
        ...verifiedLead,
        emailVerifiedAt: new Date(now.getTime() - EMAIL_VERIFICATION_MAX_AGE_MS - 1_000),
      },
      isLinkedInCampaign: false,
      catchAllPolicy: "SKIP",
      now,
    }).allowed,
    false,
  );

  // LinkedIn campaigns do not require an email
  assert.equal(
    evaluateEmailGenerationEligibility({
      lead: { email: null, emailStatus: "NOT_ATTEMPTED" },
      isLinkedInCampaign: true,
      now,
    }).allowed,
    true,
  );
});

test("catch-all SKIP, HOLD, and SEND apply only to explicit catch-all results", () => {
  const catchAllLead = {
    email: "founder@catchall-domain.io",
    emailStatus: "FOUND",
    emailVerified: false,
    emailVerifiedAddress: null,
    emailVerifiedAt: null,
    emailVerificationProvider: "ZEROBOUNCE",
    emailValidationStatus: "CATCH_ALL",
    emailCatchAll: true,
  };

  assert.equal(isExplicitCatchAllResult(catchAllLead), true);

  const genSkip = evaluateEmailGenerationEligibility({
    lead: catchAllLead,
    isLinkedInCampaign: false,
    catchAllPolicy: "SKIP",
    now,
  });
  assert.equal(genSkip.allowed, false);
  assert.equal(genSkip.reasonCode, "EMAIL_CATCH_ALL_SKIPPED");

  const genHold = evaluateEmailGenerationEligibility({
    lead: catchAllLead,
    isLinkedInCampaign: false,
    catchAllPolicy: "HOLD",
    now,
  });
  assert.equal(genHold.allowed, false);
  assert.equal(genHold.reasonCode, "EMAIL_CATCH_ALL_HELD");

  const genSend = evaluateEmailGenerationEligibility({
    lead: catchAllLead,
    isLinkedInCampaign: false,
    catchAllPolicy: "SEND",
    now,
  });
  assert.equal(genSend.allowed, true);
  assert.equal(genSend.reasonCode, "ALLOWED_CATCH_ALL");

  assert.equal(
    evaluateSendTimeEmailEligibility({
      lead: catchAllLead,
      catchAllPolicy: "SKIP",
      now,
    }).reasonCode,
    "LEAD_EMAIL_CATCH_ALL_SKIPPED",
  );
  assert.equal(
    evaluateSendTimeEmailEligibility({
      lead: catchAllLead,
      catchAllPolicy: "HOLD",
      now,
    }).reasonCode,
    "LEAD_EMAIL_CATCH_ALL_HELD",
  );
  assert.equal(
    evaluateSendTimeEmailEligibility({
      lead: catchAllLead,
      catchAllPolicy: "SEND",
      now,
    }).allowed,
    true,
  );
});

test("send-time verification fails closed on UNKNOWN, RISKY, INVALID, and expired proof", () => {
  for (const status of ["UNKNOWN", "RISKY", "REVEALED"] as const) {
    const res = evaluateSendTimeEmailEligibility({
      lead: {
        email: "person@example.com",
        emailVerified: false,
        emailValidationStatus: status,
        emailCatchAll: false,
      },
      catchAllPolicy: "SEND",
      now,
    });
    assert.equal(res.allowed, false);
    assert.equal(res.reasonCode, "LEAD_EMAIL_VERIFICATION_REQUIRED");
  }

  const invalidRes = evaluateSendTimeEmailEligibility({
    lead: {
      email: "person@example.com",
      emailVerified: false,
      emailValidationStatus: "INVALID",
      emailCatchAll: false,
    },
    catchAllPolicy: "SEND",
    now,
  });
  assert.equal(invalidRes.allowed, false);
  assert.equal(invalidRes.reasonCode, "LEAD_EMAIL_INVALID");

  const expiredRes = evaluateSendTimeEmailEligibility({
    lead: {
      ...validProof({
        emailVerifiedAt: new Date(now.getTime() - EMAIL_VERIFICATION_MAX_AGE_MS - 500),
      }),
      emailCatchAll: false,
    },
    catchAllPolicy: "SEND",
    now,
  });
  assert.equal(expiredRes.allowed, false);
  assert.equal(expiredRes.reasonCode, "LEAD_EMAIL_VERIFICATION_REQUIRED");
});

test("normalizes 0-1 and 0-100 qualification scores before applying paid-verification thresholds", () => {
  assert.equal(normalizeQualificationScoreTo100(0.56), 56);
  assert.equal(normalizeQualificationScoreTo100(0.6), 60);
  assert.equal(normalizeQualificationScoreTo100(0.64), 64);
  assert.equal(normalizeQualificationScoreTo100(0.67), 67);
  assert.equal(normalizeQualificationScoreTo100(0.75), 75);
  assert.equal(normalizeQualificationScoreTo100(1.0), 100);
  assert.equal(normalizeQualificationScoreTo100(75), 75);
  assert.equal(normalizeQualificationScoreTo100(null), null);
  assert.equal(normalizeQualificationScoreTo100(-0.5), null);
  assert.equal(normalizeQualificationThresholdTo100(0.5), 50);

  // Historical 0.56, 0.60, 0.64, 0.67 leads on an email campaign (threshold 0.50,
  // requireVerifiedEmail=true) MUST qualify for paid mailbox verification instead of MX-only
  for (const incidentScore of [0.56, 0.6, 0.64, 0.67]) {
    assert.equal(
      shouldAttemptPaidVerification({
        qualificationScore: incidentScore,
        recommendedAction: "STANDARD",
        qualificationThreshold: 0.5,
        requireVerifiedEmail: true,
      }),
      true,
      `Expected qualifying lead score ${incidentScore} to run paid mailbox verification`,
    );
  }

  // Below campaign threshold or DISQUALIFY must not spend paid verification credits
  assert.equal(
    shouldAttemptPaidVerification({
      qualificationScore: 0.42,
      recommendedAction: "NURTURE",
      qualificationThreshold: 0.5,
      requireVerifiedEmail: true,
    }),
    false,
  );
  assert.equal(
    shouldAttemptPaidVerification({
      qualificationScore: 0.92,
      recommendedAction: "DISQUALIFY",
      qualificationThreshold: 0.5,
      requireVerifiedEmail: true,
    }),
    false,
  );

  // Standalone 0-1 vs 0-100 normalization against 75 / 70 policy
  assert.equal(
    shouldAttemptPaidVerification({
      qualificationScore: 0.76,
      recommendedAction: "STANDARD",
      requireVerifiedEmail: false,
    }),
    true,
  );
  assert.equal(
    shouldAttemptPaidVerification({
      qualificationScore: 0.72,
      recommendedAction: "HIGH_PRIORITY",
      requireVerifiedEmail: false,
    }),
    true,
  );
  assert.equal(
    shouldAttemptPaidVerification({
      qualificationScore: 0.67,
      recommendedAction: "STANDARD",
      requireVerifiedEmail: false,
    }),
    false,
  );
});

async function withUnknownPolicyEnv<T>(
  overrides: { policy?: string; maxShare?: string },
  fn: () => Promise<T> | T,
): Promise<T> {
  const prevPolicy = process.env.UNKNOWN_EMAIL_POLICY;
  const prevShare = process.env.UNKNOWN_EMAIL_MAX_SHARE;

  if (overrides.policy === undefined) {
    delete process.env.UNKNOWN_EMAIL_POLICY;
  } else {
    process.env.UNKNOWN_EMAIL_POLICY = overrides.policy;
  }

  if (overrides.maxShare === undefined) {
    delete process.env.UNKNOWN_EMAIL_MAX_SHARE;
  } else {
    process.env.UNKNOWN_EMAIL_MAX_SHARE = overrides.maxShare;
  }

  try {
    return await fn();
  } finally {
    if (prevPolicy === undefined) {
      delete process.env.UNKNOWN_EMAIL_POLICY;
    } else {
      process.env.UNKNOWN_EMAIL_POLICY = prevPolicy;
    }
    if (prevShare === undefined) {
      delete process.env.UNKNOWN_EMAIL_MAX_SHARE;
    } else {
      process.env.UNKNOWN_EMAIL_MAX_SHARE = prevShare;
    }
  }
}

/**
 * Evaluates the subset of Prisma WhereInput operators used in lead selection
 * and send-cap count queries (`equals`, `not`, `in`, `notIn`, `gte`, `lte`,
 * `OR`, `AND`, nested object relations, and `{ not: null }`).
 */
function matchesWhereClause(
  record: Record<string, unknown>,
  where: Record<string, unknown>,
): boolean {
  for (const [key, condition] of Object.entries(where)) {
    if (condition === undefined) continue;

    if (key === "OR") {
      const branches = condition as Array<Record<string, unknown>>;
      if (!branches.some((branch) => matchesWhereClause(record, branch))) {
        return false;
      }
      continue;
    }

    if (key === "AND") {
      const clauses = Array.isArray(condition)
        ? (condition as Array<Record<string, unknown>>)
        : [condition as Record<string, unknown>];
      if (!clauses.every((clause) => matchesWhereClause(record, clause))) {
        return false;
      }
      continue;
    }

    const value = record[key];

    if (
      condition === null ||
      typeof condition !== "object" ||
      condition instanceof Date
    ) {
      if (value !== condition) return false;
      continue;
    }

    const condObj = condition as Record<string, unknown>;

    // Skip array relation filters (`none`, `some`, `every`) when not provided on fixture
    if ("none" in condObj || "some" in condObj || "every" in condObj) {
      continue;
    }

    // Prisma JSON path filter (`{ path: ["sentUnderUnknownPolicy"], equals: true }`)
    if ("path" in condObj && Array.isArray(condObj.path)) {
      let current: unknown = value;
      for (const seg of condObj.path as string[]) {
        if (current && typeof current === "object" && seg in (current as Record<string, unknown>)) {
          current = (current as Record<string, unknown>)[seg];
        } else {
          current = undefined;
          break;
        }
      }
      if ("equals" in condObj && current !== condObj.equals) return false;
      continue;
    }

    const hasScalarFilterOp =
      "not" in condObj ||
      "in" in condObj ||
      "notIn" in condObj ||
      "gte" in condObj ||
      "lte" in condObj ||
      "equals" in condObj;

    if (!hasScalarFilterOp) {
      if (
        !value ||
        typeof value !== "object" ||
        !matchesWhereClause(value as Record<string, unknown>, condObj)
      ) {
        return false;
      }
      continue;
    }

    if ("equals" in condObj && value !== condObj.equals) return false;
    if ("not" in condObj && value === condObj.not) return false;
    if ("in" in condObj && !(condObj.in as unknown[]).includes(value)) return false;
    if ("notIn" in condObj && (condObj.notIn as unknown[]).includes(value)) return false;
    if ("gte" in condObj) {
      if (!(value instanceof Date) || !(condObj.gte instanceof Date)) return false;
      if (value.getTime() < condObj.gte.getTime()) return false;
    }
    if ("lte" in condObj) {
      if (!(value instanceof Date) || !(condObj.lte instanceof Date)) return false;
      if (value.getTime() > condObj.lte.getTime()) return false;
    }
  }
  return true;
}

test("unit: with UNKNOWN_EMAIL_POLICY unset, all eligibility and selection outcomes match default HOLD behavior", async () => {
  await withUnknownPolicyEnv({ policy: undefined, maxShare: undefined }, () => {
    assert.equal(isUnknownSendEnabled(), false);
    assert.equal(getUnknownEmailMaxShare(), 0.2);
    assert.deepEqual(unknownSendWhereClauses(), []);

    const probedUnknownLead = {
      email: "kennethdavid256@proton.me",
      emailStatus: "FOUND",
      emailVerified: false,
      emailVerifiedAddress: null,
      emailVerifiedAt: null,
      emailVerificationProvider: "MAILS_SO",
      emailValidationStatus: "UNKNOWN",
      emailCatchAll: false,
    };

    assert.equal(isUnknownSendAllowed(probedUnknownLead), false);

    const genRes = evaluateEmailGenerationEligibility({
      lead: probedUnknownLead,
      isLinkedInCampaign: false,
      catchAllPolicy: "SEND",
      now,
    });
    assert.equal(genRes.allowed, false);
    assert.equal(genRes.reasonCode, "EMAIL_UNVERIFIED");

    const sendRes = evaluateSendTimeEmailEligibility({
      lead: probedUnknownLead,
      catchAllPolicy: "SEND",
      now,
    });
    assert.equal(sendRes.allowed, false);
    assert.equal(sendRes.reasonCode, "LEAD_EMAIL_VERIFICATION_REQUIRED");

    const followUpWhere = buildFollowUpCandidateLeadWhere({
      campaignId: "camp-1",
      catchAllPolicy: "SKIP",
      crossSystemGuardCutoff: new Date(now.getTime() - 3_600_000),
    }) as Record<string, unknown>;

    const baseLeadRecord = {
      campaignId: "camp-1",
      deletedAt: null,
      recommendedAction: "STANDARD",
      leadState: "WAITING_FOR_REPLY",
      ...probedUnknownLead,
    };
    assert.equal(matchesWhereClause(baseLeadRecord, followUpWhere), false);

    const seqWhere = buildEmailSequencePendingStatusWhere({
      campaignId: "camp-1",
      catchAllPolicy: "SKIP",
      now,
      guardCutoff: new Date(now.getTime() - 3_600_000),
    }) as Record<string, unknown>;
    assert.equal(
      matchesWhereClause(
        {
          status: "SCHEDULED",
          scheduledAt: new Date(now.getTime() - 1_000),
          step: { campaignId: "camp-1", channel: "EMAIL" },
          lead: baseLeadRecord,
        },
        seqWhere,
      ),
      false,
    );
  });
});

test("unit: with UNKNOWN_EMAIL_POLICY=SEND, DISQUALIFY leads stay excluded in followup and sequence queries (no OR collision)", async () => {
  await withUnknownPolicyEnv({ policy: "SEND" }, () => {
    for (const catchAllPolicy of ["SKIP", "SEND"] as const) {
      const followUpWhere = buildFollowUpCandidateLeadWhere({
        campaignId: "camp-1",
        catchAllPolicy,
        crossSystemGuardCutoff: new Date(now.getTime() - 3_600_000),
      }) as Record<string, unknown>;

      // Top-level OR must still protect recommendedAction != DISQUALIFY
      assert.deepEqual(followUpWhere.OR, [
        { recommendedAction: null },
        { recommendedAction: { not: "DISQUALIFY" } },
      ]);

      const disqualifiedUnknownLead = {
        campaignId: "camp-1",
        deletedAt: null,
        recommendedAction: "DISQUALIFY",
        emailStatus: "FOUND",
        emailVerified: false,
        emailValidationStatus: "UNKNOWN",
        emailVerificationProvider: "MAILS_SO",
        emailCatchAll: false,
        leadState: "WAITING_FOR_REPLY",
      };
      const eligibleUnknownLead = {
        ...disqualifiedUnknownLead,
        recommendedAction: "STANDARD",
      };
      const unprobedUnknownLead = {
        ...eligibleUnknownLead,
        emailVerificationProvider: null,
      };

      assert.equal(
        matchesWhereClause(disqualifiedUnknownLead, followUpWhere),
        false,
        `followup query (${catchAllPolicy}) must exclude DISQUALIFY lead`,
      );
      assert.equal(
        matchesWhereClause(eligibleUnknownLead, followUpWhere),
        true,
        `followup query (${catchAllPolicy}) must include probed non-DISQUALIFY UNKNOWN lead`,
      );
      assert.equal(
        matchesWhereClause(unprobedUnknownLead, followUpWhere),
        false,
        `followup query (${catchAllPolicy}) must exclude provider-null UNKNOWN lead`,
      );

      const seqWhere = buildEmailSequencePendingStatusWhere({
        campaignId: "camp-1",
        catchAllPolicy,
        now,
        guardCutoff: new Date(now.getTime() - 3_600_000),
      }) as Record<string, unknown>;

      const seqLeadWhere = seqWhere.lead as Record<string, unknown>;
      assert.deepEqual(seqLeadWhere.OR, [
        { recommendedAction: null },
        { recommendedAction: { not: "DISQUALIFY" } },
      ]);

      const makeStepRow = (lead: Record<string, unknown>) => ({
        status: "SCHEDULED",
        scheduledAt: new Date(now.getTime() - 1_000),
        step: { campaignId: "camp-1", channel: "EMAIL" },
        lead,
      });

      assert.equal(
        matchesWhereClause(makeStepRow(disqualifiedUnknownLead), seqWhere),
        false,
        `sequence query (${catchAllPolicy}) must exclude DISQUALIFY lead`,
      );
      assert.equal(
        matchesWhereClause(makeStepRow(eligibleUnknownLead), seqWhere),
        true,
        `sequence query (${catchAllPolicy}) must include probed non-DISQUALIFY UNKNOWN lead`,
      );
      assert.equal(
        matchesWhereClause(makeStepRow(unprobedUnknownLead), seqWhere),
        false,
        `sequence query (${catchAllPolicy}) must exclude provider-null UNKNOWN lead`,
      );
    }
  });
});

test("unit: provider-null UNKNOWN is denied at generation, send time, and manual send even under UNKNOWN_EMAIL_POLICY=SEND", async () => {
  await withUnknownPolicyEnv({ policy: "SEND" }, async () => {
    const unprobedCsvLead = {
      email: "kennethdavid256@proton.me",
      emailStatus: "FOUND",
      emailVerified: false,
      emailVerifiedAddress: null,
      emailVerifiedAt: null,
      emailVerificationProvider: null,
      emailValidationStatus: "UNKNOWN",
      emailCatchAll: false,
    };

    const genRes = evaluateEmailGenerationEligibility({
      lead: unprobedCsvLead,
      isLinkedInCampaign: false,
      catchAllPolicy: "SEND",
      now,
    });
    assert.equal(genRes.allowed, false);
    assert.equal(genRes.reasonCode, "EMAIL_UNVERIFIED");

    const sendRes = evaluateSendTimeEmailEligibility({
      lead: unprobedCsvLead,
      catchAllPolicy: "SEND",
      now,
    });
    assert.equal(sendRes.allowed, false);
    assert.equal(sendRes.reasonCode, "LEAD_EMAIL_VERIFICATION_REQUIRED");

    // Probed inconclusive UNKNOWN (provider attributed) IS allowed
    const probedUnknownLead = {
      ...unprobedCsvLead,
      emailVerificationProvider: "MAILS_SO",
    };
    const probedGen = evaluateEmailGenerationEligibility({
      lead: probedUnknownLead,
      isLinkedInCampaign: false,
      catchAllPolicy: "SKIP",
      now,
    });
    assert.equal(probedGen.allowed, true);
    assert.equal(probedGen.reasonCode, "ALLOWED_UNVERIFIED_UNKNOWN");

    const probedSend = evaluateSendTimeEmailEligibility({
      lead: probedUnknownLead,
      catchAllPolicy: "SKIP",
      now,
    });
    assert.equal(probedSend.allowed, true);
    assert.equal(probedSend.reasonCode, "ALLOWED_UNVERIFIED_UNKNOWN");

    // Manual "Approve / Send Now" path calls authorizeAndCreateSendIntent directly
    const origSendIntentDesc = Object.getOwnPropertyDescriptor(prisma, "sendIntent");
    const origTxDesc = Object.getOwnPropertyDescriptor(prisma, "$transaction");

    Object.defineProperty(prisma, "sendIntent", {
      configurable: true,
      writable: true,
      value: { findFirst: async () => null },
    });
    Object.defineProperty(prisma, "$transaction", {
      configurable: true,
      writable: true,
      value: async (cb: (tx: unknown) => Promise<unknown>) => {
        const txMock = {
          $queryRaw: async () => [{ id: "msg-manual-1" }],
          outreachMessage: {
            findUnique: async () => ({
              id: "msg-manual-1",
              leadId: "lead-csv-1",
              approvalStatus: "APPROVED",
              deliveryState: "QUEUED",
              complianceStatus: "PASSED",
              isFollowUp: false,
              followUpStep: 1,
              payloadHash: null,
              version: 1,
              lead: {
                id: "lead-csv-1",
                email: "kennethdavid256@proton.me",
                leadState: "SEND_ELIGIBLE",
                emailStatus: "FOUND",
                emailCatchAll: false,
                emailVerified: false,
                emailVerifiedAddress: null,
                emailVerifiedAt: null,
                emailVerificationProvider: null,
                emailValidationStatus: "UNKNOWN",
                recommendedAction: "STANDARD",
                deletedAt: null,
                campaignId: "camp-manual-1",
                campaign: {
                  id: "camp-manual-1",
                  orgId: "org-1",
                  createdById: "user-1",
                  status: "SENDING",
                  deletedAt: null,
                  catchAllPolicy: "SEND",
                  senderDomainId: null,
                  senderMailboxId: "mb-1",
                  senderMailboxes: [{ id: "mb-1" }],
                  inboundEnabled: true,
                },
              },
            }),
          },
        };
        return cb(txMock);
      },
    });

    try {
      const manualAuthResult = await authorizeAndCreateSendIntent({
        operationId: "op:manual:msg-manual-1:g1",
        organizationId: "org-1",
        targetType: "OUTREACH_MESSAGE",
        outreachMessageId: "msg-manual-1",
        leadId: "lead-csv-1",
        campaignId: "camp-manual-1",
        mailboxId: "mb-1",
        idempotencyKey: "idem-manual-1",
        actorType: "OPERATOR",
        actorId: "user-1",
      });

      assert.equal(manualAuthResult.success, false);
      if (!manualAuthResult.success) {
        assert.equal(manualAuthResult.reason, "LEAD_EMAIL_VERIFICATION_REQUIRED");
      }
    } finally {
      if (origSendIntentDesc) {
        Object.defineProperty(prisma, "sendIntent", origSendIntentDesc);
      } else {
        Reflect.deleteProperty(prisma, "sendIntent");
      }
      if (origTxDesc) {
        Object.defineProperty(prisma, "$transaction", origTxDesc);
      } else {
        Reflect.deleteProperty(prisma, "$transaction");
      }
    }
  });
});

test("unit: RISKY, INVALID, and role addresses (including +tag and no.reply) are denied under UNKNOWN_EMAIL_POLICY=SEND", async () => {
  await withUnknownPolicyEnv({ policy: "SEND" }, () => {
    for (const roleAddr of [
      "info@acme.com",
      "info+newsletter@acme.com",
      "sales+2026@acme.com",
      "noreply@acme.com",
      "no-reply@acme.com",
      "no.reply@acme.com",
      "no.reply+bounce@acme.com",
      "support@acme.com",
    ]) {
      assert.equal(isRoleAddress(roleAddr), true, `Expected ${roleAddr} to be a role address`);

      const roleLead = {
        email: roleAddr,
        emailStatus: "FOUND",
        emailVerified: false,
        emailVerificationProvider: "MAILS_SO",
        emailValidationStatus: "UNKNOWN",
        emailCatchAll: false,
      };
      assert.equal(
        evaluateEmailGenerationEligibility({
          lead: roleLead,
          isLinkedInCampaign: false,
          now,
        }).allowed,
        false,
        `Generation must reject role address ${roleAddr}`,
      );
      assert.equal(
        evaluateSendTimeEmailEligibility({
          lead: roleLead,
          now,
        }).allowed,
        false,
        `Send-time check must reject role address ${roleAddr}`,
      );
    }

    // Personal dotted names must NOT be misclassified as role addresses
    assert.equal(isRoleAddress("john.sales@acme.com"), false);
    assert.equal(isRoleAddress("kennethdavid256@proton.me"), false);

    // RISKY and INVALID remain blocked even with provider attribution under SEND
    for (const blockedStatus of ["RISKY", "INVALID"] as const) {
      const lead = {
        email: "kennethdavid256@proton.me",
        emailStatus: "FOUND",
        emailVerified: false,
        emailVerificationProvider: "MAILS_SO",
        emailValidationStatus: blockedStatus,
        emailCatchAll: false,
      };

      const genRes = evaluateEmailGenerationEligibility({
        lead,
        isLinkedInCampaign: false,
        catchAllPolicy: "SEND",
        now,
      });
      assert.equal(genRes.allowed, false);
      assert.equal(
        genRes.reasonCode,
        blockedStatus === "INVALID" ? "EMAIL_INVALID" : "EMAIL_UNVERIFIED",
      );

      const sendRes = evaluateSendTimeEmailEligibility({
        lead,
        catchAllPolicy: "SEND",
        now,
      });
      assert.equal(sendRes.allowed, false);
      assert.equal(
        sendRes.reasonCode,
        blockedStatus === "INVALID"
          ? "LEAD_EMAIL_INVALID"
          : "LEAD_EMAIL_VERIFICATION_REQUIRED",
      );
    }
  });
});

test("unit: UNKNOWN daily cap enforces campaign-effective share and counts today's in-flight AUTHORIZED sends while ignoring stale ones", async () => {
  await withUnknownPolicyEnv({ policy: "SEND", maxShare: "0.1" }, () => {
    assert.equal(getUnknownEmailMaxShare(), 0.1);

    // Campaign remaining = 20 (even if pool remaining = 200), 0 sent/in-flight -> cap = ceil(20 * 0.1) = 2
    const morningCap = computeUnknownEmailDailyCap({
      sentOrInFlightTodayAll: 0,
      effectiveRemainingToday: 20,
    });
    assert.equal(morningCap, 2);

    // Midday: 5 sent + 3 in-flight AUTHORIZED = 8; remaining = 12 -> total 20 -> cap stays 2
    const middayCap = computeUnknownEmailDailyCap({
      sentOrInFlightTodayAll: 8,
      effectiveRemainingToday: 12,
    });
    assert.equal(middayCap, 2);

    // Cap boundary check
    assert.equal(
      isUnknownCapReached({
        unknownSentOrInFlightToday: 1,
        unknownAuthorizedThisRun: 0,
        unknownCap: middayCap,
      }),
      false,
    );
    assert.equal(
      isUnknownCapReached({
        unknownSentOrInFlightToday: 1,
        unknownAuthorizedThisRun: 1,
        unknownCap: middayCap,
      }),
      true,
    );
    assert.equal(
      isUnknownCapReached({
        unknownSentOrInFlightToday: 2,
        unknownAuthorizedThisRun: 0,
        unknownCap: middayCap,
      }),
      true,
    );

    // Clamps to campaignDailyQuota even if sumToday or mailbox pool capacity is larger
    const clampedCap = computeUnknownEmailDailyCap({
      sentOrInFlightTodayAll: 15,
      effectiveRemainingToday: 20,
      campaignDailyQuota: 20,
    });
    assert.equal(clampedCap, 2);

    const dayStart = new Date("2026-12-07T00:00:00.000Z");
    const unknownCountWhere = buildTodaySentOrInFlightMessageWhere({
      campaignId: "camp-1",
      dayStart,
      unknownOnly: true,
    }) as Record<string, unknown>;

    const unknownLead = {
      campaignId: "camp-1",
      emailVerified: false,
      emailValidationStatus: "UNKNOWN",
      emailVerificationProvider: "MAILS_SO",
    };

    // Today's sent UNKNOWN message -> counted
    assert.equal(
      matchesWhereClause(
        {
          sentAt: new Date("2026-12-07T02:00:00.000Z"),
          deliveryState: "SENT",
          updatedAt: new Date("2026-12-07T02:00:00.000Z"),
          lead: unknownLead,
        },
        unknownCountWhere,
      ),
      true,
    );

    // Today's staggered in-flight AUTHORIZED UNKNOWN message (sentAt: null, updatedAt >= dayStart) -> counted
    assert.equal(
      matchesWhereClause(
        {
          sentAt: null,
          deliveryState: "AUTHORIZED",
          updatedAt: new Date("2026-12-07T03:00:00.000Z"),
          lead: unknownLead,
        },
        unknownCountWhere,
      ),
      true,
    );

    // Stale AUTHORIZED message stuck from 2 days ago (updatedAt < dayStart) -> NOT counted
    assert.equal(
      matchesWhereClause(
        {
          sentAt: null,
          deliveryState: "AUTHORIZED",
          updatedAt: new Date("2026-12-05T10:00:00.000Z"),
          lead: unknownLead,
        },
        unknownCountWhere,
      ),
      false,
    );

    // Unscheduled QUEUED message -> NOT counted
    assert.equal(
      matchesWhereClause(
        {
          sentAt: null,
          deliveryState: "QUEUED",
          updatedAt: new Date("2026-12-07T03:00:00.000Z"),
          lead: unknownLead,
        },
        unknownCountWhere,
      ),
      false,
    );
  });
});

test("unit: enrichment cache resolution preserves RISKY across campaigns and strips provider from expired VALID proofs", async () => {
  await withUnknownPolicyEnv({ policy: "SEND" }, () => {
    // 1. RISKY in Campaign A must stay RISKY in Campaign B (never laundered to UNKNOWN)
    const cachedRisky = resolveCachedEmailVerification(
      {
        email: "risky.person@acme.com",
        verified: false,
        catchAll: false,
        validationStatus: "RISKY",
        verificationProvider: "MAILS_SO",
      },
      now,
    );
    assert.equal(cachedRisky.validationStatus, "RISKY");
    assert.equal(cachedRisky.verified, false);

    assert.equal(
      evaluateEmailGenerationEligibility({
        lead: {
          email: "risky.person@acme.com",
          emailStatus: "FOUND",
          emailVerified: cachedRisky.verified,
          emailVerificationProvider: cachedRisky.verificationProvider ?? null,
          emailValidationStatus: cachedRisky.validationStatus,
          emailCatchAll: cachedRisky.catchAll,
        },
        isLinkedInCampaign: false,
        catchAllPolicy: "SEND",
        now,
      }).allowed,
      false,
    );

    // 2. Probed inconclusive UNKNOWN preserves provider + UNKNOWN status
    const cachedProbedUnknown = resolveCachedEmailVerification(
      {
        email: "kennethdavid256@proton.me",
        verified: false,
        catchAll: false,
        validationStatus: "UNKNOWN",
        verificationProvider: "MAILS_SO",
      },
      now,
    );
    assert.equal(cachedProbedUnknown.validationStatus, "UNKNOWN");
    assert.equal(cachedProbedUnknown.verificationProvider, "MAILS_SO");

    // 3. Expired VALID (>30d) must NOT retain provider attribution on downgrade to UNKNOWN
    const expiredValid = resolveCachedEmailVerification(
      {
        email: "stale@acme.com",
        verified: true,
        catchAll: false,
        verificationAddress: "stale@acme.com",
        verificationAt: new Date(now.getTime() - EMAIL_VERIFICATION_MAX_AGE_MS - 1_000),
        verificationProvider: "ZEROBOUNCE",
        validationStatus: "VALID",
      },
      now,
    );
    assert.equal(expiredValid.verified, false);
    assert.equal(expiredValid.validationStatus, "UNKNOWN");
    assert.equal(expiredValid.verificationProvider, undefined);

    assert.equal(
      evaluateSendTimeEmailEligibility({
        lead: {
          email: "stale@acme.com",
          emailVerified: expiredValid.verified,
          emailVerificationProvider: expiredValid.verificationProvider ?? null,
          emailValidationStatus: expiredValid.validationStatus,
        },
        now,
      }).allowed,
      false,
    );
  });
});

test("unit: UNKNOWN circuit breaker respects sample & rate thresholds and still counts bounced leads even if lead status later changes", async () => {
  await withUnknownPolicyEnv({ policy: "SEND" }, () => {
    assert.equal(getUnknownEmailBreakerMinSample(), 30);
    assert.equal(getUnknownEmailBreakerMaxRate(), 0.05);

    // 1. High bounce rate (5/29 = 17.2%) below minSample (29 < 30) -> does NOT trip
    const belowMinSample = evaluateUnknownEmailCircuitBreaker({
      sentCount: 29,
      bouncedCount: 5,
    });
    assert.equal(belowMinSample.tripped, false);

    // 2. At/above minSample, exact 5.0% boundary (2/40 = 0.05 <= 0.05) -> does NOT trip
    const exactRateBoundary = evaluateUnknownEmailCircuitBreaker({
      sentCount: 40,
      bouncedCount: 2,
    });
    assert.equal(exactRateBoundary.tripped, false);

    // 3. At minSample (30), 2 bounces (2/30 = 6.67% > 5%) -> TRIPS
    const trippedAtMinSample = evaluateUnknownEmailCircuitBreaker({
      sentCount: 30,
      bouncedCount: 2,
    });
    assert.equal(trippedAtMinSample.tripped, true);

    // 4. Above minSample (40), 3 bounces (3/40 = 7.5% > 5%) -> TRIPS
    const trippedAboveMinSample = evaluateUnknownEmailCircuitBreaker({
      sentCount: 40,
      bouncedCount: 3,
    });
    assert.equal(trippedAboveMinSample.tripped, true);

    // 5. Breaker query bucket: bounced messages STILL count both when deliverypoll sets
    // lead.emailStatus="BOUNCED" AND even if a later check marks lead INVALID / clears provider
    const windowStart = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
    const sentWhere = buildUnknownBreakerMessageWhere({
      orgId: "org-1",
      windowStart,
      bouncedOnly: false,
    }) as Record<string, unknown>;
    const bouncedWhere = buildUnknownBreakerMessageWhere({
      orgId: "org-1",
      windowStart,
      bouncedOnly: true,
    }) as Record<string, unknown>;

    // Case A: IMAP bounce via deliverypoll.ts (deliveryState="BOUNCED", lead.emailStatus="BOUNCED")
    const imapBouncedUnknownMsg = {
      sentAt: new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000),
      deliveryState: "BOUNCED",
      enrichmentData: { sentUnderUnknownPolicy: true },
      lead: {
        campaign: { orgId: "org-1" },
        emailStatus: "BOUNCED",
        emailVerified: false,
        emailValidationStatus: "UNKNOWN",
        emailVerificationProvider: "MAILS_SO",
      },
    };
    assert.equal(matchesWhereClause(imapBouncedUnknownMsg, sentWhere), true);
    assert.equal(matchesWhereClause(imapBouncedUnknownMsg, bouncedWhere), true);

    // Case B: Lead was later overwritten to INVALID (emailVerificationProvider: null) on a retry,
    // yet message tag `sentUnderUnknownPolicy: true` keeps the bounce in BOTH denominator and numerator!
    const mutatedLeadBouncedMsg = {
      sentAt: new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000),
      deliveryState: "BOUNCED",
      enrichmentData: { sentUnderUnknownPolicy: true },
      lead: {
        campaign: { orgId: "org-1" },
        emailStatus: "INVALID",
        emailVerified: false,
        emailValidationStatus: "INVALID",
        emailVerificationProvider: null,
      },
    };
    assert.equal(matchesWhereClause(mutatedLeadBouncedMsg, sentWhere), true);
    assert.equal(matchesWhereClause(mutatedLeadBouncedMsg, bouncedWhere), true);

    // Case C: Non-bounced verified send -> excluded from both breaker counts
    const verifiedSentMsg = {
      sentAt: new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000),
      deliveryState: "SENT",
      enrichmentData: {},
      lead: {
        campaign: { orgId: "org-1" },
        emailStatus: "FOUND",
        emailVerified: true,
        emailValidationStatus: "VALID",
        emailVerificationProvider: "MAILS_SO",
      },
    };
    assert.equal(matchesWhereClause(verifiedSentMsg, sentWhere), false);
    assert.equal(matchesWhereClause(verifiedSentMsg, bouncedWhere), false);
  });
});
