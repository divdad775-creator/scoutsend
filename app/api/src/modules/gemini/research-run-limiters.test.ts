import test from "node:test";
import assert from "node:assert/strict";

import {
  createResearchRunLimiters,
  shouldPersistResearchLead,
  validateScoringResult,
} from "./gemini.agent";

test("createResearchRunLimiters returns independent limiters per run", () => {
  const first = createResearchRunLimiters();
  const second = createResearchRunLimiters();

  assert.notStrictEqual(first.places, second.places);
  assert.notStrictEqual(first.serper, second.serper);
  assert.notStrictEqual(first.scoring, second.scoring);
  assert.notStrictEqual(first.persist, second.persist);
});

const strongResearchBreakdown = {
  icpMatch: 100,
  intentStrength: 100,
  fundingSignals: 100,
  hiringVelocity: 100,
  techFit: 100,
  recency: 100,
};

function makeResearchScoringPayload(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    qualificationScore: 0.01,
    recommendedAction: "NURTURE",
    qualificationReason: "Strong company and buying-intent evidence",
    breakdownScores: strongResearchBreakdown,
    evidenceTriggers: ["Recent hiring activity"],
    signals: [],
    ...overrides,
  };
}

test("research scoring derives the final score and action from breakdown evidence", () => {
  const result = validateScoringResult(makeResearchScoringPayload(), true);

  // 100 weighted score × 0.95 person-enrichment confidence.
  assert.equal(result.qualificationScore, 0.95);
  assert.equal(result.recommendedAction, "HIGH_PRIORITY");
});

test("an explicit DISQUALIFY recommendation vetoes persistence despite a high score", () => {
  const result = validateScoringResult(
    makeResearchScoringPayload({ recommendedAction: "DISQUALIFY" }),
    true,
  );

  assert.equal(result.qualificationScore, 0.95);
  assert.equal(result.recommendedAction, "DISQUALIFY");
  assert.equal(shouldPersistResearchLead(result, 0.5), false);
});

test("incomplete or malformed breakdown scores fail closed", () => {
  assert.throws(
    () =>
      validateScoringResult(
        { breakdownScores: { icpMatch: 100 } },
        true,
      ),
    /breakdownScores/,
  );

  assert.throws(
    () =>
      validateScoringResult(
        {
          breakdownScores: {
            ...strongResearchBreakdown,
            icpMatch: 101,
          },
        },
        true,
      ),
    /breakdownScores\.icpMatch/,
  );
});

test("research persistence rejects invalid actions and accepts valid threshold matches", () => {
  assert.equal(
    shouldPersistResearchLead(
      { qualificationScore: 0.99, recommendedAction: "UNKNOWN" },
      0.5,
    ),
    false,
  );

  assert.equal(
    shouldPersistResearchLead(
      { qualificationScore: 0.6, recommendedAction: "STANDARD" },
      0.5,
    ),
    true,
  );

  assert.equal(
    shouldPersistResearchLead(
      { qualificationScore: 0.4, recommendedAction: "STANDARD" },
      0.5,
    ),
    false,
  );
});
