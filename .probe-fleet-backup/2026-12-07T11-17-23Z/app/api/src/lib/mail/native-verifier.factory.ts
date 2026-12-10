import { redis } from "../ioredis";
import { logger } from "../logger";
import {
  NATIVE_VERIFY_CACHE_PREFIX,
  NativeEmailVerifier,
  cacheTtlSeconds,
  shouldCacheVerificationResult,
  type NativeVerificationResult,
} from "./native-verifier";

export {
  NATIVE_VERIFY_CACHE_PREFIX as CACHE_PREFIX,
  cacheTtlSeconds,
  shouldCacheVerificationResult,
};

/**
 * Enabled only when explicitly switched on AND fully configured, so a half-set
 * environment can never start probing with a bad EHLO identity.
 *
 *   EMAIL_PROBE_ENABLED=true
 *   EMAIL_PROBE_EHLO_DOMAIN=probe.yourdomain.net   (forward + reverse DNS must match the egress IP)
 *   EMAIL_PROBE_MAIL_FROM=check@probe.yourdomain.net
 *   EMAIL_PROBE_PORT=25                            (optional)
 */
export function isNativeVerifierEnabled(): boolean {
  return (
    process.env.EMAIL_PROBE_ENABLED === "true" &&
    Boolean(process.env.EMAIL_PROBE_EHLO_DOMAIN) &&
    Boolean(process.env.EMAIL_PROBE_MAIL_FROM)
  );
}

let verifier: NativeEmailVerifier | null = null;

function getVerifier(): NativeEmailVerifier {
  if (!verifier) {
    verifier = new NativeEmailVerifier({
      ehloDomain: process.env.EMAIL_PROBE_EHLO_DOMAIN!,
      mailFrom: process.env.EMAIL_PROBE_MAIL_FROM!,
      port: process.env.EMAIL_PROBE_PORT
        ? Number(process.env.EMAIL_PROBE_PORT)
        : undefined,
    });
  }
  return verifier;
}

export async function verifyEmailNative(
  email: string,
): Promise<NativeVerificationResult> {
  const key = NATIVE_VERIFY_CACHE_PREFIX + email.trim().toLowerCase();

  try {
    const cached = await redis.get(key);
    if (cached) {
      const parsed = JSON.parse(cached) as NativeVerificationResult;
      if (shouldCacheVerificationResult(parsed)) return parsed;
    }
  } catch (err) {
    logger.warn({ err }, "[native-verifier] cache read failed");
  }

  const result = await getVerifier().verify(email);

  if (shouldCacheVerificationResult(result)) {
    try {
      await redis.set(key, JSON.stringify(result), "EX", cacheTtlSeconds(result));
    } catch (err) {
      logger.warn({ err }, "[native-verifier] cache write failed");
    }
  }

  return result;
}
