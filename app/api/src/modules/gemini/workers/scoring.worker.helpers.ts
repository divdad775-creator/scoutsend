import { z } from "zod";

export const pipelineStageFilterSchema = z.enum([
  "PROSPECT",
  "ENGAGED",
  "HOT",
  "MEETING_BOOKED",
  "DISQUALIFIED",
]);

export const rescoreAfterIcpRefinementJobSchema = z.object({
  campaignId: z.string().min(1),
  pipelineStageFilter: pipelineStageFilterSchema.default("PROSPECT"),
  retryLeadIds: z
    .array(z.string().min(1))
    .min(1)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: "retryLeadIds must not contain duplicate IDs",
    })
    .optional(),
});

type RescorePipelineStage = z.infer<typeof pipelineStageFilterSchema>;

export function buildRescoreLeadWhere(
  campaignId: string,
  pipelineStageFilter: RescorePipelineStage,
  retryLeadIds?: readonly string[],
) {
  return {
    campaignId,
    deletedAt: null,
    pipelineStage: pipelineStageFilter,
    outreachMessages: { none: {} },
    OR: [
      { recommendedAction: null },
      { recommendedAction: { not: "DISQUALIFY" } },
    ],
    ...(retryLeadIds ? { id: { in: [...retryLeadIds] } } : {}),
  };
}

export function summarizeRescoreBatch(
  leadIds: readonly string[],
  unscoredLeadIds: readonly string[],
) {
  const requestedIds = new Set(leadIds);
  const unscoredIds = new Set(unscoredLeadIds);

  const failedLeadIds = leadIds.filter((id) => unscoredIds.has(id));
  const unexpectedUnscoredLeadIds = [...unscoredIds].filter(
    (id) => !requestedIds.has(id),
  );

  return {
    requested: leadIds.length,
    rescored: leadIds.length - failedLeadIds.length,
    failed: failedLeadIds.length,
    failedLeadIds,
    unexpectedUnscoredLeadIds,
  };
}

export function findMissingRescoreRetryLeadIds(
  retryLeadIds: readonly string[],
  processedLeadIds: readonly string[],
) {
  const processed = new Set(processedLeadIds);

  return [...new Set(retryLeadIds)].filter((id) => !processed.has(id));
}
