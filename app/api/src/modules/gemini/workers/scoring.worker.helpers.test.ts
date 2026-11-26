import { describe, it } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert";

import {
  buildRescoreLeadWhere,
  findMissingRescoreRetryLeadIds,
  rescoreAfterIcpRefinementJobSchema,
  summarizeRescoreBatch,
} from "./scoring.worker.helpers";

describe("ICP refinement rescore selection", () => {
  it("defaults older jobs without a stage filter to PROSPECT", () => {
    deepStrictEqual(
      rescoreAfterIcpRefinementJobSchema.parse({
        campaignId: "campaign-1",
      }),
      {
        campaignId: "campaign-1",
        pipelineStageFilter: "PROSPECT",
      },
    );
  });

  it("includes NULL recommendations while excluding DISQUALIFY", () => {
    deepStrictEqual(buildRescoreLeadWhere("campaign-1", "PROSPECT"), {
      campaignId: "campaign-1",
      deletedAt: null,
      pipelineStage: "PROSPECT",
      outreachMessages: { none: {} },
      OR: [
        { recommendedAction: null },
        { recommendedAction: { not: "DISQUALIFY" } },
      ],
    });
  });

  it("honors the requested pipeline stage", () => {
    strictEqual(
      buildRescoreLeadWhere("campaign-1", "PROSPECT").pipelineStage,
      "PROSPECT",
    );
    strictEqual(
      buildRescoreLeadWhere("campaign-1", "ENGAGED").pipelineStage,
      "ENGAGED",
    );
  });

  it("counts only leads successfully scored in a partial batch", () => {
    deepStrictEqual(
      summarizeRescoreBatch(
        ["lead-a", "lead-b", "lead-c"],
        ["lead-b"],
      ),
      {
        requested: 3,
        rescored: 2,
        failed: 1,
        failedLeadIds: ["lead-b"],
        unexpectedUnscoredLeadIds: [],
      },
    );
  });

  it("reports a fully successful batch accurately", () => {
    deepStrictEqual(
      summarizeRescoreBatch(["lead-a", "lead-b"], []),
      {
        requested: 2,
        rescored: 2,
        failed: 0,
        failedLeadIds: [],
        unexpectedUnscoredLeadIds: [],
      },
    );
  });

  it("detects unscored IDs that do not belong to the requested batch", () => {
    deepStrictEqual(
      summarizeRescoreBatch(["lead-a", "lead-b"], ["lead-external"]),
      {
        requested: 2,
        rescored: 2,
        failed: 0,
        failedLeadIds: [],
        unexpectedUnscoredLeadIds: ["lead-external"],
      },
    );
  });

  it("restricts a retry query to previously failed lead IDs", () => {
    const where = buildRescoreLeadWhere(
      "campaign-1",
      "PROSPECT",
      ["lead-b", "lead-c"],
    );

    deepStrictEqual(where.id, { in: ["lead-b", "lead-c"] });
    strictEqual(where.pipelineStage, "PROSPECT");
    strictEqual(where.campaignId, "campaign-1");
  });

  it("accepts persisted retry IDs in the job payload", () => {
    deepStrictEqual(
      rescoreAfterIcpRefinementJobSchema.parse({
        campaignId: "campaign-1",
        retryLeadIds: ["lead-b"],
      }),
      {
        campaignId: "campaign-1",
        pipelineStageFilter: "PROSPECT",
        retryLeadIds: ["lead-b"],
      },
    );
  });

  it("rejects duplicate retry IDs", () => {
    const result = rescoreAfterIcpRefinementJobSchema.safeParse({
      campaignId: "campaign-1",
      retryLeadIds: ["lead-b", "lead-b"],
    });

    strictEqual(result.success, false);
  });

  it("identifies retry IDs that were not returned by the eligible query", () => {
    deepStrictEqual(
      findMissingRescoreRetryLeadIds(
        ["lead-a", "lead-b", "lead-c"],
        ["lead-a", "lead-c"],
      ),
      ["lead-b"],
    );
  });
});
