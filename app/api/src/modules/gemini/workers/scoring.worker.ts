import { Worker } from "bullmq";
import { z } from "zod";
import { prisma } from "../../../lib/prisma";
import { redisConnectionOptions } from "../../../lib/ioredis";
import { QUEUE_POLICY } from "../queue-policy";
import { wireWorkerEvents } from "../worker-runtime";
import { logger } from "../../../lib/logger";
import { parseJobData } from "../../../lib/job-validation";
import { runLeadScoringAgent, runBulkLeadScoringAgent, runBatchLeadScoringAgent } from "../lead-scoring.agent";
import { enqueueEnrichmentBatches } from "../email-enrichment.queue";
import { warmHarvestApiCache } from "../../../lib/providers/apify-linkedin.provider";
import { buildRescoreLeadWhere, findMissingRescoreRetryLeadIds, rescoreAfterIcpRefinementJobSchema, summarizeRescoreBatch } from "./scoring.worker.helpers";

const policy = QUEUE_POLICY.leadScoring;

const scoreLeadSchema = z.object({
  leadId: z.string().min(1),
  campaignId: z.string().min(1),
  icpDescription: z.string(),
});
const scoreLeadBatchSchema = z.object({
  leadIds: z.array(z.string().min(1)).min(1),
  campaignId: z.string().min(1),
  icpDescription: z.string(),
});
const campaignIdOnlySchema = z.object({
  campaignId: z.string().min(1),
});

async function processJob(job: import("bullmq").Job) {
  const log = logger.child({ jobId: job.id, jobName: job.name, correlationId: job.data?.correlationId });

  switch (job.name) {
    case "score-lead": {
      const { leadId, campaignId, icpDescription } = parseJobData(scoreLeadSchema, job);
      log.info({ leadId, campaignId }, "[scoring.worker] score-lead start");
      await runLeadScoringAgent(leadId, icpDescription);
      const scored = await prisma.lead.findUnique({
        where: { id: leadId },
        select: { recommendedAction: true, qualificationScore: true },
      });
      if (!scored || scored.recommendedAction === "DISQUALIFY" || (scored.qualificationScore !== null && scored.qualificationScore < 0.40)) {
        return { leadId, disqualified: true };
      }
      // Warm the HarvestAPI LinkedIn cache before the enrich-lead-batch job
      // runs. Non-blocking so scoring latency is not affected. No-op if
      // APIFY_API_KEY is absent or the URL is already cached.
      if (scored) {
        const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { linkedinUrl: true } });
        if (lead?.linkedinUrl) {
          warmHarvestApiCache([lead.linkedinUrl]).catch(() => {});
        }
      }
      await enqueueEnrichmentBatches([leadId], campaignId);
      return { leadId };
    }

    case "score-lead-batch": {
      const { leadIds, campaignId, icpDescription } = parseJobData(scoreLeadBatchSchema, job);
      log.info({ campaignId, leadCount: leadIds.length }, "[scoring.worker] score-lead-batch start");
      const qualifiedLeadIds: string[] = [];
      for (const leadId of leadIds) {
        try {
          await runLeadScoringAgent(leadId, icpDescription);
          const scored = await prisma.lead.findUnique({
            where: { id: leadId },
            select: { recommendedAction: true, qualificationScore: true },
          });
          if (scored && scored.recommendedAction !== "DISQUALIFY" && (scored.qualificationScore === null || scored.qualificationScore >= 0.40)) {
            qualifiedLeadIds.push(leadId);
          }
        } catch (err) {
          log.warn({ err, leadId }, "[scoring.worker] score-lead-batch: scoring failed for lead");
        }
      }
      if (qualifiedLeadIds.length > 0) {
        // Warm LinkedIn cache fire-and-forget before enrichment batch
        prisma.lead.findMany({
          where: { id: { in: qualifiedLeadIds }, linkedinUrl: { not: null } },
          select: { linkedinUrl: true },
        }).then((rows) => {
          const urls = rows.map(r => r.linkedinUrl!).filter(Boolean);
          if (urls.length > 0) warmHarvestApiCache(urls).catch(() => {});
        }).catch(() => {});
        await enqueueEnrichmentBatches(qualifiedLeadIds, campaignId);
      }
      return { campaignId, total: leadIds.length, qualified: qualifiedLeadIds.length };
    }

    case "run-bulk-scoring": {
      const { campaignId } = parseJobData(campaignIdOnlySchema, job);
      log.info({ campaignId }, "[scoring.worker] run-bulk-scoring start");
      const result = await runBulkLeadScoringAgent(campaignId);
      return { campaignId, ...result };
    }

    case "rescore-after-icp-refinement": {
      const { campaignId, pipelineStageFilter, retryLeadIds } =
        parseJobData(rescoreAfterIcpRefinementJobSchema, job);

      const uniqueRetryLeadIds = retryLeadIds
        ? [...new Set(retryLeadIds)]
        : undefined;

      log.info(
        {
          campaignId,
          retryLeadCount: uniqueRetryLeadIds?.length ?? 0,
        },
        "[scoring.worker] rescore-after-icp-refinement start",
      );

      const campaign = await prisma.campaign.findUnique({
        where: { id: campaignId },
        select: { icpDescription: true },
      });

      if (!campaign) {
        log.error(
          { campaignId },
          "[scoring.worker] Campaign not found; refusing to complete rescore",
        );

        throw new Error(
          `Campaign ${campaignId} not found; ICP rescore cannot be completed`,
        );
      }

      let rescored = 0;
      let failed = 0;
      let requested = uniqueRetryLeadIds?.length ?? 0;
      let cursor: string | undefined;

      const failedLeadIds = new Set<string>();
      const processedLeadIds = new Set<string>();
      const BATCH = 50;

      while (true) {
        const leads = await prisma.lead.findMany({
          where: buildRescoreLeadWhere(
            campaignId,
            pipelineStageFilter,
            uniqueRetryLeadIds,
          ),
          select: { id: true },
          orderBy: { id: "asc" },
          take: BATCH,
          ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        });

        if (leads.length === 0) break;

        const ids = leads.map((lead) => lead.id);
        cursor = ids[ids.length - 1];

        if (!uniqueRetryLeadIds) {
          requested += ids.length;
        }

        ids.forEach((id) => processedLeadIds.add(id));

        try {
          const scoringResult = await runBatchLeadScoringAgent(
            ids,
            campaign.icpDescription,
            true,
          );

          if (!Array.isArray(scoringResult.unscoredLeadIds)) {
            throw new Error(
              "Scoring batch returned no valid unscoredLeadIds metadata",
            );
          }

          const batchSummary = summarizeRescoreBatch(
            ids,
            scoringResult.unscoredLeadIds,
          );

          if (batchSummary.unexpectedUnscoredLeadIds.length > 0) {
            failed += ids.length;
            ids.forEach((id) => failedLeadIds.add(id));

            log.error(
              {
                campaignId,
                batch: ids.length,
                unexpectedUnscoredLeadIds:
                  batchSummary.unexpectedUnscoredLeadIds,
              },
              "[scoring.worker] Invalid scoring metadata; entire batch marked failed",
            );
          } else {
            rescored += batchSummary.rescored;
            failed += batchSummary.failed;
            batchSummary.failedLeadIds.forEach((id) =>
              failedLeadIds.add(id),
            );

            if (batchSummary.failed > 0) {
              log.warn(
                {
                  campaignId,
                  batch: ids.length,
                  rescored: batchSummary.rescored,
                  failed: batchSummary.failed,
                  failedLeadIds: batchSummary.failedLeadIds,
                  diagnostics: scoringResult.diagnostics,
                },
                "[scoring.worker] Batch rescore partially failed",
              );
            }
          }
        } catch (err) {
          failed += ids.length;
          ids.forEach((id) => failedLeadIds.add(id));

          log.warn(
            { err, campaignId, batch: ids.length },
            "[scoring.worker] Batch rescore failed",
          );
        }

        if (leads.length < BATCH) break;
      }

      // A retry must account for every ID from the previous attempt.
      // IDs that no longer satisfy the selection safeguards remain failures;
      // they must not silently disappear and produce a false success.
      if (uniqueRetryLeadIds) {
        const missingRetryIds = findMissingRescoreRetryLeadIds(
          uniqueRetryLeadIds,
          [...processedLeadIds],
        );

        missingRetryIds.forEach((id) => failedLeadIds.add(id));
        failed += missingRetryIds.length;

        if (missingRetryIds.length > 0) {
          log.warn(
            { campaignId, missingRetryIds },
            "[scoring.worker] Retry IDs no longer satisfy the rescore selection",
          );
        }
      }

      const complete = failed === 0 && rescored === requested;

      log.info(
        {
          campaignId,
          requested,
          rescored,
          failed,
          complete,
          retryLeadCount: failedLeadIds.size,
        },
        "[scoring.worker] Rescore finished",
      );

      if (!complete) {
        const nextRetryIds = [...failedLeadIds];

        if (nextRetryIds.length === 0) {
          throw new Error(
            `ICP rescore incomplete without retryable IDs: ` +
            `requested=${requested}, rescored=${rescored}, failed=${failed}`,
          );
        }

        try {
          await job.updateData({
            ...job.data,
            retryLeadIds: nextRetryIds,
          });
        } catch (updateErr) {
          log.error(
            {
              err: updateErr,
              campaignId,
              retryLeadCount: nextRetryIds.length,
            },
            "[scoring.worker] Could not persist failed IDs for retry",
          );

          throw new Error(
            "ICP rescore could not persist its retry list",
            { cause: updateErr },
          );
        }

        throw new Error(
          `ICP refinement rescore incomplete: requested=${requested}, ` +
          `rescored=${rescored}, failed=${failed}, ` +
          `retryLeadCount=${nextRetryIds.length}`,
        );
      }

      return { campaignId, requested, rescored, failed, complete: true };
    }
    default:
      throw new Error(`[scoring.worker] Unknown job type: ${job.name}`);
  }
}

export const scoringWorker = new Worker(policy.queueName, processJob, {
  connection: redisConnectionOptions,
  concurrency: policy.concurrency,
  lockDuration: policy.lockDuration,
});

wireWorkerEvents(scoringWorker, policy.queueName);