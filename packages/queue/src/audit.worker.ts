import { redisConnectionOptions } from "@/app/api/src/lib/ioredis";
import { logger } from "@/app/api/src/lib/logger";
import { prisma } from "@/app/api/src/lib/prisma";
import { registerForShutdown } from "@/app/api/src/modules/gemini/worker-runtime";
import { Worker } from "bullmq";

const QUEUE_NAME = "audit-logs";

function isForeignKeyViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2003"
  );
}

const auditWorker = new Worker(
  QUEUE_NAME,
  async (job) => {
    const { userId, action, entityType, entityId, metadata, ipAddress, userAgent } = job.data;

    if (!userId || !action) {
      return;
    }

    try {
      await prisma.auditLog.create({
        data: {
          userId,
          action,
          entityType: entityType ?? "unknown",
          entityId: entityId ?? "unknown",
          metadata: metadata ?? undefined,
          ipAddress: ipAddress ?? undefined,
          userAgent: userAgent ?? undefined,
        },
      });
    } catch (error) {
      if (isForeignKeyViolation(error)) {
        logger.warn(
          { jobId: job.id, userId, action, entityType, entityId },
          "[audit.worker] Skipping audit entry for unknown user",
        );
        return;
      }
      throw error;
    }
  },
  { connection: redisConnectionOptions },
);

auditWorker.on("error", (error) => {
  logger.error({ error, queueName: QUEUE_NAME }, "[audit.worker] Worker error");
});

registerForShutdown(auditWorker);
