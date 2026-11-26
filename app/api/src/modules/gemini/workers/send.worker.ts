import { Worker, type Job } from "bullmq";
import { z } from "zod";
import { prisma } from "../../../lib/prisma";
import { redisConnectionOptions } from "../../../lib/ioredis";
import { QUEUE_POLICY } from "../queue-policy";
import { wireWorkerEvents, withHeartbeat } from "../worker-runtime";
import { logger } from "../../../lib/logger";
import { parseJobData } from "../../../lib/job-validation";
import { runSendAgent } from "../send.agent";
import { executeDispatchSendIntentJob } from "../../../lib/send/send-dispatch.worker";
import { hasConfiguredEmailMailbox } from "../../../lib/send/campaign-mailbox-pool";

const policy = QUEUE_POLICY.send;

const sendBatchSchema = z.object({
  campaignId: z.string().min(1),
});

async function hasActivePipeline(campaignId: string): Promise<boolean> {
  const job = await prisma.queueJob.findFirst({
    where: {
      campaignId,
      status: "ACTIVE",
      jobType: { in: ["FULL_PIPELINE", "RESUME_SEND"] },
    },
    select: { id: true },
  });
  return !!job;
}

export async function processSendWorkerJob(job: Job) {
  const log = logger.child({ jobId: job.id, jobName: job.name, correlationId: job.data?.correlationId });

  switch (job.name) {
    case "dispatch-send-intent": {
      log.info("[send.worker] dispatch-send-intent start");
      const runDispatch = () =>
        executeDispatchSendIntentJob({
          jobId: job.id,
          data: job.data,
        });

      return job.token
        ? withHeartbeat(job, runDispatch, policy.lockDuration)
        : runDispatch();
    }

    case "send-batch": {
      const { campaignId } = parseJobData(sendBatchSchema, job);
      log.info({ campaignId }, "[send.worker] send-batch start");

      if (await hasActivePipeline(campaignId)) {
        log.info({ campaignId }, "[send.worker] send-batch skipped: campaign has active pipeline");
        return { campaignId, skipped: true, reason: "active_pipeline" };
      }

      const camp = await prisma.campaign.findUnique({
        where: { id: campaignId },
        select: {
          senderMailboxId: true,
          senderMailboxes: { select: { id: true }, take: 1 },
        },
      });

      if (!camp || !hasConfiguredEmailMailbox(camp)) {
        log.info({ campaignId }, "[send.worker] send-batch skipped: no sender mailbox configured");
        return { campaignId, skipped: true, reason: "no_sender_mailbox" };
      }

      await runSendAgent(campaignId);
      return { campaignId };
    }

    default:
      throw new Error(`[send.worker] Unknown job type: ${job.name}`);
  }
}

export const sendWorker = new Worker(policy.queueName, processSendWorkerJob, {
  connection: redisConnectionOptions,
  concurrency: policy.concurrency,
  lockDuration: policy.lockDuration,
});

wireWorkerEvents(sendWorker, policy.queueName);
