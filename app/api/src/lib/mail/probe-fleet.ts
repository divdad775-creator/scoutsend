import { Queue, Worker, type Job } from "bullmq";
import { redis, redisConnectionOptions } from "../ioredis";
import { logger } from "../logger";
import { runProbeJob, type ProbeCoreDeps } from "./email-probe.core";
import {
  ENRICHMENT_QUEUE_NAME,
  applyJobId,
  probeQueueName,
  requeueJobId,
  resolveLimits,
  resultCacheKey,
  resultCacheTtl,
  sanitizeEgressId,
  type ProbeJobData,
} from "./email-probe.contract";
import {
  NativeEmailVerifier,
  shouldCacheVerificationResult,
  type NativeVerificationResult,
} from "./native-verifier";
import { runPreflight } from "./probe-preflight";
import { PROVIDER_KEYS, ProbeGuard, type ProviderKey, type RedisLike } from "./probe-guard";

/**
 * Probe fleet worker. Run one process per egress IP host. Deliberately Prisma-free:
 * it only talks to Redis (BullMQ) and to recipient mail servers on port 25.
 *
 *   EMAIL_PROBE_EGRESS_ID=probe-a             this host's id, listed in the app's EMAIL_PROBE_EGRESS_IDS
 *   EMAIL_PROBE_EHLO_DOMAIN=probe-a.example.net   must have matching A + PTR records for this host's IP
 *   EMAIL_PROBE_MAIL_FROM=check@example.net
 *   EMAIL_PROBE_LIMITS='{"google":{"max":20}}'    optional overrides, see DEFAULT_LIMITS
 *
 * `--check` runs the port-25 / PTR / blocklist preflight and exits.
 */

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

async function main(): Promise<void> {
  const ehloDomain = requireEnv("EMAIL_PROBE_EHLO_DOMAIN");

  if (process.argv.includes("--check")) {
    const ok = await runPreflight(ehloDomain);
    process.exit(ok ? 0 : 1);
  }

  const egress = sanitizeEgressId(requireEnv("EMAIL_PROBE_EGRESS_ID"));
  const mailFrom = requireEnv("EMAIL_PROBE_MAIL_FROM");
  const limits = resolveLimits(process.env.EMAIL_PROBE_LIMITS);

  const guard = new ProbeGuard(redis as unknown as RedisLike, {
    onError: (err, op) => logger.warn({ err, op }, "[probe-fleet] redis guard error"),
  });
  const verifier = new NativeEmailVerifier(
    {
      ehloDomain,
      mailFrom,
      port: process.env.EMAIL_PROBE_PORT ? Number(process.env.EMAIL_PROBE_PORT) : undefined,
    },
    { facts: guard },
  );

  const probeQueues = new Map<ProviderKey, Queue<ProbeJobData>>();
  const enrichmentQueue = new Queue(ENRICHMENT_QUEUE_NAME, { connection: redisConnectionOptions });

  const readCache: ProbeCoreDeps["readCache"] = async (email) => {
    try {
      const raw = await redis.get(resultCacheKey(email));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as NativeVerificationResult;
      return parsed.transient || !shouldCacheVerificationResult(parsed) ? null : parsed;
    } catch {
      return null;
    }
  };

  async function publish(data: ProbeJobData, result: NativeVerificationResult, fromCache: boolean): Promise<void> {
    if (!fromCache && shouldCacheVerificationResult(result)) {
      await redis.set(resultCacheKey(data.email), JSON.stringify(result), "EX", resultCacheTtl(result));
    }
    if (data.leadId) {
      // The existing "verify-retry" handler reads the cache we just wrote and finishes the lead.
      await enrichmentQueue.add(
        "verify-retry",
        { type: "single", leadId: data.leadId },
        {
          jobId: applyJobId(data.leadId, data.email, Date.now()),
          attempts: 1,
          removeOnComplete: { age: 3600 },
          removeOnFail: { age: 7 * 24 * 3600 },
        },
      );
    }
  }

  const workers: Worker[] = [];

  for (const provider of PROVIDER_KEYS) {
    const name = probeQueueName(egress, provider);
    const limit = limits[provider];
    const queue = new Queue<ProbeJobData>(name, {
      connection: redisConnectionOptions,
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: { age: 3600, count: 5000 },
        removeOnFail: { age: 24 * 3600, count: 5000 },
      },
    });
    probeQueues.set(provider, queue);

    const worker = new Worker<ProbeJobData>(
      name,
      async (job: Job<ProbeJobData>) => {
        const data: ProbeJobData = {
          ...job.data,
          attempt: job.data.attempt ?? 0,
          hops: job.data.hops ?? 0,
          reason: job.data.reason ?? "send",
        };
        const out = await runProbeJob(data, { verifier, guard, readCache, egress, provider });

        if (out.action === "requeue") {
          const rootId = data.rootId ?? String(job.id);
          await queue.add(
            "probe",
            { ...data, rootId, attempt: out.attempt, hops: out.hops },
            { jobId: requeueJobId(rootId, out.hops, out.attempt), delay: out.delayMs, priority: job.opts.priority },
          );
          logger.info({ egress, provider, reason: out.reason, delayMs: out.delayMs, hops: out.hops }, "[probe-fleet] requeued");
          return { requeued: out.reason };
        }

        await publish(data, out.result, out.fromCache);
        logger.debug({ egress, provider, status: out.result.status, reason: out.result.reason }, "[probe-fleet] done");
        return { status: out.result.status };
      },
      {
        connection: redisConnectionOptions,
        concurrency: limit.concurrency,
        limiter: { max: limit.max, duration: limit.duration },
        lockDuration: 120_000,
      },
    );

    worker.on("failed", (job, err) => {
      logger.warn({ err, egress, provider, jobId: job?.id }, "[probe-fleet] job failed");
    });
    worker.on("error", (err) => logger.warn({ err, egress, provider }, "[probe-fleet] worker error"));
    workers.push(worker);
  }

  void guard.heartbeat(egress);
  const beat = setInterval(() => void guard.heartbeat(egress), 10_000);

  logger.info(
    { egress, ehloDomain, queues: PROVIDER_KEYS.map((p) => probeQueueName(egress, p)), limits },
    "[probe-fleet] started",
  );

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, "[probe-fleet] shutting down");
    clearInterval(beat);
    await Promise.allSettled(workers.map((w) => w.close()));
    await Promise.allSettled([...probeQueues.values()].map((q) => q.close()));
    await enrichmentQueue.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("[probe-fleet] fatal:", err);
  process.exit(1);
});

