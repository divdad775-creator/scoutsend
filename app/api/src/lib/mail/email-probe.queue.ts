import dns from "dns";
import { Queue } from "bullmq";
import { redis, redisConnectionOptions } from "../ioredis";
import { logger } from "../logger";
import {
  parseEgressIds,
  probeJobId,
  probeQueueName,
  type ProbeJobData,
  type ProbeRequest,
} from "./email-probe.contract";
import { normalizeProbeEmail } from "./native-verifier";
import {
  ProbeGuard,
  normalizeMxRecords,
  providerForKnownDomain,
  providerForMxHosts,
  rendezvousPick,
  type ProviderKey,
  type RedisLike,
} from "./probe-guard";

/**
 * Producer side: runs inside the app / API / workers. It never opens an SMTP
 * connection; it picks an egress + provider queue and enqueues a probe job.
 */

const DNS_TIMEOUT_MS = 2_500;
const DEDUPE_BUCKET_MS = 10 * 60_000;

export const probeGuard = new ProbeGuard(redis as unknown as RedisLike, {
  onError: (err, op) => logger.warn({ err, op }, "[email-probe] redis guard error"),
});

const queues = new Map<string, Queue<ProbeJobData>>();

function queueFor(name: string): Queue<ProbeJobData> {
  let q = queues.get(name);
  if (!q) {
    q = new Queue<ProbeJobData>(name, {
      connection: redisConnectionOptions,
      defaultJobOptions: {
        attempts: 1, // re-queues are explicit (greylisting, breaker); BullMQ retries would bypass the hop cap
        removeOnComplete: { age: 3600, count: 5000 },
        removeOnFail: { age: 24 * 3600, count: 5000 },
      },
    });
    queues.set(name, q);
  }
  return q;
}

export async function closeProbeQueues(): Promise<void> {
  await Promise.allSettled([...queues.values()].map((q) => q.close()));
  queues.clear();
}

async function timeboxedMx(domain: string): Promise<string[] | "NONE" | null> {
  const lookup = dns.promises.resolveMx(domain).then(
    (records) => (records.length > 0 ? normalizeMxRecords(records) : ("NONE" as const)),
    (err: { code?: string }) => (err?.code === "ENOTFOUND" || err?.code === "ENODATA" ? ("NONE" as const) : null),
  );
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), DNS_TIMEOUT_MS).unref());
  return Promise.race([lookup, timeout]);
}

/** Which provider bucket (and therefore which rate limit) a recipient domain belongs to. */
export async function providerForDomain(domain: string): Promise<ProviderKey> {
  const known = providerForKnownDomain(domain);
  if (known) return known;

  let mx = await probeGuard.getMx(domain);
  if (mx === null) {
    mx = await timeboxedMx(domain);
    if (mx !== null) await probeGuard.setMx(domain, mx); // the fleet's verifier reuses this
  }
  return Array.isArray(mx) ? providerForMxHosts(mx) : "other";
}

export interface ProbeRoute {
  egress: string;
  provider: ProviderKey;
  queueName: string;
}

export async function routeFor(domain: string): Promise<ProbeRoute> {
  const ids = parseEgressIds(process.env.EMAIL_PROBE_EGRESS_IDS);
  const alive = await probeGuard.aliveEgress(ids);
  const egress = rendezvousPick(domain, alive) ?? ids[0] ?? "default";
  const provider = await providerForDomain(domain);
  return { egress, provider, queueName: probeQueueName(egress, provider) };
}

export async function enqueueEmailProbe(
  req: ProbeRequest,
): Promise<{ queueName: string; jobId: string; egress: string; provider: ProviderKey }> {
  const email = normalizeProbeEmail(req.email);
  if (!email) throw new Error("enqueueEmailProbe: malformed or masked email");

  const reason = req.reason ?? (req.leadId ? "enrichment" : "send");
  const domain = email.slice(email.lastIndexOf("@") + 1);
  const route = await routeFor(domain);

  const bucket = req.dedupeKey ?? Math.floor(Date.now() / DEDUPE_BUCKET_MS);
  const jobId = probeJobId(email, req.leadId, bucket);
  // Enrichment saves the lead as PENDING_VERIFICATION right after this returns; a short delay
  // makes sure the fleet cannot answer before that row exists.
  const delay = req.delayMs ?? (reason === "enrichment" ? 3_000 : 0);

  await queueFor(route.queueName).add(
    "probe",
    { email, leadId: req.leadId, campaignId: req.campaignId, reason, attempt: 0, hops: 0 },
    { jobId, delay, priority: reason === "send" ? 2 : reason === "backfill" ? 10 : 5 },
  );

  return { queueName: route.queueName, jobId, egress: route.egress, provider: route.provider };
}
