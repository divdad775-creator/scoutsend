import { redis } from "../ioredis";
import { logger } from "../logger";
import { resultCacheKey, resultCacheTtl } from "./email-probe.contract";
import { enqueueEmailProbe, probeGuard } from "./email-probe.queue";
import {
  NATIVE_VERIFY_CACHE_PREFIX,
  NativeEmailVerifier,
  cacheTtlSeconds,
  normalizeProbeEmail,
  shouldCacheVerificationResult,
  type NativeVerificationResult,
} from "./native-verifier";

export {
  NATIVE_VERIFY_CACHE_PREFIX as CACHE_PREFIX,
  cacheTtlSeconds,
  shouldCacheVerificationResult,
};

/**
 * Two modes:
 *
 *   inline (default)  this process runs the SMTP probe itself. Needs outbound port 25.
 *       EMAIL_PROBE_ENABLED=true
 *       EMAIL_PROBE_EHLO_DOMAIN=probe.yourdomain.net   (forward + reverse DNS must match the egress IP)
 *       EMAIL_PROBE_MAIL_FROM=check@probe.yourdomain.net
 *       EMAIL_PROBE_PORT=25                            (optional)
 *
 *   queue (high scale) this process only enqueues; the probe fleet (probe-fleet.ts) does the SMTP.
 *       EMAIL_PROBE_ENABLED=true
 *       EMAIL_PROBE_MODE=queue
 *       EMAIL_PROBE_EGRESS_IDS=probe-a,probe-b         (must match each fleet host's EMAIL_PROBE_EGRESS_ID)
 */
export function isNativeQueueMode(): boolean {
  return process.env.EMAIL_PROBE_MODE === "queue";
}

export function isNativeVerifierEnabled(): boolean {
  if (process.env.EMAIL_PROBE_ENABLED !== "true") return false;
  if (isNativeQueueMode()) return true;
  return Boolean(process.env.EMAIL_PROBE_EHLO_DOMAIN) && Boolean(process.env.EMAIL_PROBE_MAIL_FROM);
}

let verifier: NativeEmailVerifier | null = null;

function getVerifier(): NativeEmailVerifier {
  if (!verifier) {
    verifier = new NativeEmailVerifier(
      {
        ehloDomain: process.env.EMAIL_PROBE_EHLO_DOMAIN!,
        mailFrom: process.env.EMAIL_PROBE_MAIL_FROM!,
        port: process.env.EMAIL_PROBE_PORT ? Number(process.env.EMAIL_PROBE_PORT) : undefined,
      },
      { facts: probeGuard },
    );
  }
  return verifier;
}

/** A settled answer from the cache, or null. Transient or uncacheable answers are treated as a miss. */
export async function peekNativeVerification(email: string): Promise<NativeVerificationResult | null> {
  try {
    const raw = await redis.get(resultCacheKey(email));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as NativeVerificationResult;
    if (parsed.transient || !shouldCacheVerificationResult(parsed)) return null;
    return parsed;
  } catch (err) {
    logger.warn({ err }, "[native-verifier] cache read failed");
    return null;
  }
}

export interface NativeVerifyContext {
  /** Lets the fleet hand the result back to the lead (queue mode). */
  leadId?: string;
  campaignId?: string;
}

const AWAITING: NativeVerificationResult = {
  status: "UNKNOWN",
  provider: "SMTP_PROBE",
  reason: "awaiting_probe_fleet",
  transient: true,
  mxHosts: [],
};

export async function verifyEmailNative(
  email: string,
  ctx: NativeVerifyContext = {},
): Promise<NativeVerificationResult> {
  const normalized = normalizeProbeEmail(email);
  if (!normalized) {
    return { status: "INVALID", provider: "SMTP_PROBE", reason: "malformed_or_masked", transient: false, mxHosts: [] };
  }

  const cached = await peekNativeVerification(normalized);
  if (cached) return cached;

  if (isNativeQueueMode()) {
    try {
      await enqueueEmailProbe({ email: normalized, leadId: ctx.leadId, campaignId: ctx.campaignId });
      return AWAITING;
    } catch (err) {
      logger.warn({ err }, "[native-verifier] could not enqueue probe");
      return { ...AWAITING, reason: "probe_enqueue_failed" };
    }
  }

  const result = await getVerifier().verify(normalized);
  if (shouldCacheVerificationResult(result)) {
    try {
      await redis.set(resultCacheKey(normalized), JSON.stringify(result), "EX", resultCacheTtl(result));
    } catch (err) {
      logger.warn({ err }, "[native-verifier] cache write failed");
    }
  }
  return result;
}
