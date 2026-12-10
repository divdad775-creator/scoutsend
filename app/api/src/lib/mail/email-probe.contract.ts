import { createHash } from "crypto";
import {
  NATIVE_VERIFY_CACHE_PREFIX,
  cacheTtlSeconds,
  type NativeVerificationResult,
} from "./native-verifier";
import { PROVIDER_KEYS, type ProviderKey } from "./probe-guard";

/**
 * Shared by the app (producer) and the probe fleet (consumer).
 * Keep this file free of Prisma / app-module imports.
 */

/** Must equal QUEUE_POLICY.emailEnrichment.queueName. The apply script checks this. */
export const ENRICHMENT_QUEUE_NAME = process.env.EMAIL_ENRICHMENT_QUEUE_NAME || "email-enrichment";

/** Total re-queues (greylist, breaker, throttle) one probe chain may take. */
export const PROBE_HOP_CAP = 40;

export type ProbeReason = "enrichment" | "send" | "backfill";

export interface ProbeRequest {
  email: string;
  leadId?: string;
  campaignId?: string;
  reason?: ProbeReason;
  delayMs?: number;
  /** Overrides the default 10-minute dedupe bucket. */
  dedupeKey?: string;
}

export interface ProbeJobData {
  email: string;
  leadId?: string;
  campaignId?: string;
  reason: ProbeReason;
  /** Transient / policy attempts used so far. */
  attempt: number;
  /** Re-queues used so far, of any kind; capped at PROBE_HOP_CAP. */
  hops: number;
  /** Job id of the first job in this chain; later ids derive from it. */
  rootId?: string;
}

export interface ProviderLimit {
  /** Jobs per `duration` ms, per egress queue (BullMQ worker limiter). */
  max: number;
  duration: number;
  /** Parallel jobs per fleet process for this provider. */
  concurrency: number;
}

/**
 * Starting points, not measurements. Each job is 1 or 2 SMTP probes. Tune from the
 * breaker/throttle signals in logs; consumer mailbox providers are the strict ones.
 */
export const DEFAULT_LIMITS: Record<ProviderKey, ProviderLimit> = {
  google: { max: 30, duration: 60_000, concurrency: 8 },
  microsoft: { max: 20, duration: 60_000, concurrency: 6 },
  yahoo: { max: 10, duration: 60_000, concurrency: 4 },
  gateway: { max: 20, duration: 60_000, concurrency: 6 },
  other: { max: 120, duration: 60_000, concurrency: 30 },
};

/** EMAIL_PROBE_LIMITS='{"google":{"max":20},"other":{"concurrency":50}}' */
export function resolveLimits(json: string | undefined): Record<ProviderKey, ProviderLimit> {
  const out = { ...DEFAULT_LIMITS };
  if (!json) return out;
  const parsed = JSON.parse(json) as Partial<Record<string, Partial<ProviderLimit>>>;
  for (const key of PROVIDER_KEYS) {
    const o = parsed[key];
    if (!o) continue;
    const merged = { ...out[key], ...o };
    for (const f of ["max", "duration", "concurrency"] as const) {
      if (!Number.isFinite(merged[f]) || merged[f] < 1) {
        throw new Error(`EMAIL_PROBE_LIMITS.${key}.${f} must be a positive number`);
      }
    }
    out[key] = merged;
  }
  return out;
}

const EGRESS_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function sanitizeEgressId(id: string): string {
  const v = id.trim().toLowerCase();
  if (!EGRESS_RE.test(v)) {
    throw new Error(`Invalid egress id "${id}": use lowercase letters, digits and single hyphens`);
  }
  return v;
}

export function parseEgressIds(env: string | undefined): string[] {
  const ids = (env ?? "default").split(",").map((s) => s.trim()).filter(Boolean).map(sanitizeEgressId);
  return [...new Set(ids)];
}

/** BullMQ queue names and job ids use hyphens only (no colons). */
export function probeQueueName(egress: string, provider: ProviderKey): string {
  return `email-probe-${egress}-${provider}`;
}

const sha = (s: string, n: number) => createHash("sha1").update(s).digest("hex").slice(0, n);
const idSafe = (s: string) => s.replace(/[^A-Za-z0-9-]/g, "-");

export function probeJobId(email: string, leadId: string | undefined, bucket: string | number): string {
  return `probe-${sha(email, 20)}-${leadId ? idSafe(leadId) : "x"}-${bucket}`;
}

/** Id for the verify-retry job the fleet hands back to the app; hourly bucket so old retained jobs never block it. */
export function applyJobId(leadId: string, email: string, nowMs: number): string {
  return `verify-retry-${idSafe(leadId)}-probe-${sha(email, 12)}-${Math.floor(nowMs / 3_600_000)}`;
}

export function requeueJobId(rootId: string, hops: number, attempt: number): string {
  return `${rootId}-r${hops}-a${attempt}`;
}

// ─── result cache (shared by producer-side peek and fleet-side write) ──────

export function resultCacheKey(email: string): string {
  return `${NATIVE_VERIFY_CACHE_PREFIX}${email.trim().toLowerCase()}`;
}

/** Stops the send loop and retries from re-probing the same address every few minutes. */
export function resultCacheTtl(r: NativeVerificationResult): number {
  return cacheTtlSeconds(r);
}

