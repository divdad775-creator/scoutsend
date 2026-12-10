import { PROBE_HOP_CAP, type ProbeJobData } from "./email-probe.contract";
import type { NativeVerificationResult } from "./native-verifier";
import { parseEnhancedCode } from "./native-verifier";
import type { ProbeGuard, ProviderKey } from "./probe-guard";

/**
 * One probe job, decided without touching BullMQ or Prisma so it can be unit-tested.
 * The fleet turns the returned action into queue operations.
 */

export interface CoreConfig {
  /** Greylist / timeout retries before giving up with UNKNOWN. */
  maxAttempts: number;
  /** Policy-refusal or throttle retries before giving up with UNKNOWN. */
  maxBadAttempts: number;
  greylistDelaysMs: number[];
  badDelayMs: number;
}

export const DEFAULT_CORE_CONFIG: CoreConfig = {
  maxAttempts: 4,
  maxBadAttempts: 2,
  greylistDelaysMs: [5 * 60_000, 15 * 60_000, 45 * 60_000, 2 * 3_600_000],
  badDelayMs: 20 * 60_000,
};

export type BreakerKind = "ok" | "bad" | "neutral";

const CONNECTION_FAILURE_RE =
  /(timed? ?out|etimedout|econnrefused|connection refused|econnreset|ehostunreach|enetunreach|socket error|connect)/i;

/**
 * Did this probe say anything about the health of OUR egress IP at this provider?
 * Domain-level facts (no MX, bad address, cached answers) say nothing and stay neutral.
 * For the catch-all "other" bucket a dead recipient server is normal, so only
 * explicit refusals count there.
 */
export function classifyForBreaker(r: NativeVerificationResult, provider: ProviderKey): BreakerKind {
  const reason = r.reason;
  if (reason.startsWith("rejected_by_policy")) return "bad";

  if (/^(target|control)_(retry|cancelled)/.test(reason)) {
    const enhanced = parseEnhancedCode(reason);
    if (enhanced?.startsWith("4.7.")) return "bad"; // throttling / reputation deferral
    if (provider !== "other" && CONNECTION_FAILURE_RE.test(reason)) return "bad";
    return "neutral"; // plain greylisting
  }

  if (
    reason === "no_mx_records" ||
    reason === "malformed_or_masked" ||
    reason === "dns_transient_failure" ||
    reason === "domain_catch_all_cached" ||
    reason.startsWith("control_inconclusive")
  ) {
    return "neutral";
  }

  if (r.status === "VALID" || r.status === "CATCH_ALL" || r.status === "INVALID" || r.status === "RISKY") return "ok";
  if (reason === "accept_all_gateway") return "ok";
  return "neutral";
}

export interface ProbeCoreDeps {
  verifier: { verify(email: string): Promise<NativeVerificationResult> };
  guard: Pick<ProbeGuard, "record" | "openFor">;
  readCache(email: string): Promise<NativeVerificationResult | null>;
  egress: string;
  provider: ProviderKey;
  cfg?: Partial<CoreConfig>;
  random?: () => number;
}

export type ProbeOutcome =
  | { action: "done"; result: NativeVerificationResult; fromCache: boolean }
  | { action: "requeue"; delayMs: number; attempt: number; hops: number; reason: string };

function jitter(ms: number, rnd: () => number): number {
  return Math.round(ms * (0.8 + 0.4 * rnd()));
}

function giveUp(r: NativeVerificationResult, why: string): NativeVerificationResult {
  return { ...r, status: "UNKNOWN", transient: false, reason: `gave_up:${why}` };
}

export async function runProbeJob(data: ProbeJobData, deps: ProbeCoreDeps): Promise<ProbeOutcome> {
  const cfg = { ...DEFAULT_CORE_CONFIG, ...deps.cfg };
  const rnd = deps.random ?? Math.random;

  const cached = await deps.readCache(data.email);
  if (cached) return { action: "done", result: cached, fromCache: true };

  const openSeconds = await deps.guard.openFor(deps.egress, deps.provider);
  if (openSeconds > 0) {
    if (data.hops + 1 >= PROBE_HOP_CAP) {
      return {
        action: "done",
        fromCache: false,
        result: giveUp(
          { status: "UNKNOWN", provider: "SMTP_PROBE", reason: "circuit_open", transient: true, mxHosts: [] },
          "circuit_open_too_long",
        ),
      };
    }
    const wait = Math.min(Math.max(openSeconds, 60), 30 * 60) * 1000;
    return { action: "requeue", delayMs: jitter(wait, rnd), attempt: data.attempt, hops: data.hops + 1, reason: "circuit_open" };
  }

  const result = await deps.verifier.verify(data.email);
  const kind = classifyForBreaker(result, deps.provider);
  if (kind !== "neutral") await deps.guard.record(deps.egress, deps.provider, kind);

  const bad = kind === "bad";
  const retryable = bad || (result.status === "UNKNOWN" && result.transient);
  if (!retryable) return { action: "done", result, fromCache: false };

  const attempt = data.attempt + 1;
  const limit = bad ? cfg.maxBadAttempts : cfg.maxAttempts;
  if (attempt > limit || data.hops + 1 >= PROBE_HOP_CAP) {
    return { action: "done", result: giveUp(result, result.reason), fromCache: false };
  }

  const base = bad
    ? cfg.badDelayMs * attempt
    : cfg.greylistDelaysMs[Math.min(attempt - 1, cfg.greylistDelaysMs.length - 1)] ?? DEFAULT_CORE_CONFIG.badDelayMs;
  return {
    action: "requeue",
    delayMs: jitter(base, rnd),
    attempt,
    hops: data.hops + 1,
    reason: bad ? "policy_or_throttle" : "transient",
  };
}
