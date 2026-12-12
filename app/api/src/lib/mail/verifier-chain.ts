import {
  normalizeEmailCandidate,
  type EmailVerificationProvider,
  type EmailVerificationStatus,
} from "../email-verification";
import {
  isNativeVerifierEnabled,
  verifyEmailNative,
  type NativeVerifyContext,
} from "./native-verifier.factory";
import { isMailsSoConfigured, verifyEmailWithMailsSo } from "./mails-so-verifier";
import { isZeroBounceConfigured, verifyEmailWithZeroBounce } from "./zerobounce-verifier";
import { isNeverBounceConfigured, verifyEmailWithNeverBounce } from "./neverbounce-verifier";
import { isEmailAwesomeConfigured, verifyEmailWithEmailAwesome } from "./emailawesome-verifier";

export type ChainProvider = Extract<
  EmailVerificationProvider,
  "SMTP_PROBE" | "MAILS_SO" | "ZEROBOUNCE" | "NEVERBOUNCE" | "EMAILAWESOME"
>;

export interface AdapterResult {
  status: EmailVerificationStatus;
  transient: boolean;
  reason: string;
  cooldownMs?: number;
}

export interface EmailVerifierAdapter {
  provider: ChainProvider;
  isConfigured(): boolean;
  verify(email: string, ctx?: NativeVerifyContext): Promise<AdapterResult>;
}

export type ChainOutcome =
  | { kind: "result"; status: Exclude<EmailVerificationStatus, "UNKNOWN">; provider: ChainProvider }
  | { kind: "inconclusive"; provider: ChainProvider } // a verifier ran and could not decide
  | { kind: "transient"; reason: string }             // nothing usable answered (outage, no credits, cooldown)
  | { kind: "not_configured" };

// Paid APIs: remember non-transient answers so retries and the send loop don't re-spend credits.
// (The SMTP probe has its own Redis cache.)
const RECENT_TTL_MS = 6 * 60 * 60 * 1000;
const recent = new Map<string, { until: number; result: AdapterResult }>();

function withRecentCache(
  provider: ChainProvider,
  fn: (email: string) => Promise<AdapterResult>,
): (email: string) => Promise<AdapterResult> {
  return async (email) => {
    const key = `${provider}:${normalizeEmailCandidate(email) ?? email}`;
    const hit = recent.get(key);
    if (hit && hit.until > Date.now()) return hit.result;

    const result = await fn(email);
    if (!result.transient && !result.cooldownMs && result.reason !== "not_configured") {
      if (recent.size > 20_000) recent.clear();
      recent.set(key, { until: Date.now() + RECENT_TTL_MS, result });
    }
    return result;
  };
}

const RAW_ADAPTERS: Record<ChainProvider, EmailVerifierAdapter> = {
  SMTP_PROBE: {
    provider: "SMTP_PROBE",
    isConfigured: isNativeVerifierEnabled,
    async verify(email, ctx) {
      const r = await verifyEmailNative(email, ctx);
      return { status: r.status, transient: r.transient, reason: r.reason };
    },
  },
  MAILS_SO: {
    provider: "MAILS_SO",
    isConfigured: isMailsSoConfigured,
    async verify(email) {
      const r = await verifyEmailWithMailsSo(email);
      return { status: r.status, transient: r.transient, reason: r.reason };
    },
  },
  ZEROBOUNCE: {
    provider: "ZEROBOUNCE",
    isConfigured: isZeroBounceConfigured,
    verify: (email) => verifyEmailWithZeroBounce(email),
  },
  NEVERBOUNCE: {
    provider: "NEVERBOUNCE",
    isConfigured: isNeverBounceConfigured,
    verify: (email) => verifyEmailWithNeverBounce(email),
  },
  EMAILAWESOME: {
    provider: "EMAILAWESOME",
    isConfigured: isEmailAwesomeConfigured,
    verify: (email) => verifyEmailWithEmailAwesome(email),
  },
};

const ADAPTERS: Record<ChainProvider, EmailVerifierAdapter> = {
  SMTP_PROBE: RAW_ADAPTERS.SMTP_PROBE,
  MAILS_SO: {
    provider: "MAILS_SO",
    isConfigured: isMailsSoConfigured,
    verify: withRecentCache("MAILS_SO", RAW_ADAPTERS.MAILS_SO.verify),
  },
  ZEROBOUNCE: {
    provider: "ZEROBOUNCE",
    isConfigured: isZeroBounceConfigured,
    verify: withRecentCache("ZEROBOUNCE", RAW_ADAPTERS.ZEROBOUNCE.verify),
  },
  NEVERBOUNCE: {
    provider: "NEVERBOUNCE",
    isConfigured: isNeverBounceConfigured,
    verify: withRecentCache("NEVERBOUNCE", RAW_ADAPTERS.NEVERBOUNCE.verify),
  },
  EMAILAWESOME: {
    provider: "EMAILAWESOME",
    isConfigured: isEmailAwesomeConfigured,
    verify: withRecentCache("EMAILAWESOME", RAW_ADAPTERS.EMAILAWESOME.verify),
  },
};

export const ALL_CHAIN_PROVIDERS: readonly ChainProvider[] = [
  "SMTP_PROBE",
  "MAILS_SO",
  "ZEROBOUNCE",
  "NEVERBOUNCE",
  "EMAILAWESOME",
];

/** Direct uncached adapters for offline comparison / benchmarking scripts. */
export function getDirectVerifierAdapters(): EmailVerifierAdapter[] {
  return ALL_CHAIN_PROVIDERS.map((provider) => RAW_ADAPTERS[provider]);
}

/** EMAIL_VERIFIER_ORDER=ZEROBOUNCE,MAILS_SO,... Unset keeps today's order. */
export function getVerifierOrder(): EmailVerifierAdapter[] {
  const raw = process.env.EMAIL_VERIFIER_ORDER?.trim() || "SMTP_PROBE,MAILS_SO";
  const seen = new Set<string>();
  const out: EmailVerifierAdapter[] = [];
  for (const name of raw.split(",").map((s) => s.trim().toUpperCase())) {
    if (name in ADAPTERS && !seen.has(name)) {
      seen.add(name);
      out.push(ADAPTERS[name as ChainProvider]);
    }
  }
  return out;
}

/** Max verifiers one address may go through (each paid call costs a credit). Default 2. */
export function getMaxVerifierAttempts(): number {
  const n = Number(process.env.EMAIL_VERIFIER_MAX_ATTEMPTS);
  return Number.isInteger(n) && n >= 1 && n <= 4 ? n : 2;
}

export function hasMailboxVerifier(adapters: EmailVerifierAdapter[] = getVerifierOrder()): boolean {
  return adapters.some((a) => a.isConfigured());
}

const cooldownUntil = new Map<ChainProvider, number>();

export function resetVerifierChainState(): void {
  cooldownUntil.clear();
  recent.clear();
}

export async function verifyEmailChain(
  email: string,
  adapters: EmailVerifierAdapter[] = getVerifierOrder(),
  maxAttempts: number = getMaxVerifierAttempts(),
  ctx?: NativeVerifyContext,
): Promise<ChainOutcome> {
  let attempted = 0;
  let skipped = 0;
  let firstInconclusive: ChainProvider | null = null;
  const transientReasons: string[] = [];

  for (const adapter of adapters) {
    if (!adapter.isConfigured()) continue;

    const until = cooldownUntil.get(adapter.provider);
    if (until && until > Date.now()) {
      skipped++;
      transientReasons.push(`${adapter.provider.toLowerCase()}:cooldown`);
      continue;
    }

    if (attempted >= maxAttempts) break;
    attempted++;

    const r = await adapter.verify(email, ctx);
    if (r.cooldownMs) cooldownUntil.set(adapter.provider, Date.now() + r.cooldownMs);

    // Fleet mode: the probe was queued and its answer arrives through verify-retry.
    // Do not fall through to a paid verifier for an address the fleet is already checking.
    if (r.status === "UNKNOWN" && r.transient && r.reason === "awaiting_probe_fleet") {
      return { kind: "transient", reason: `${adapter.provider.toLowerCase()}:${r.reason}` };
    }

    if (r.status !== "UNKNOWN") {
      return { kind: "result", status: r.status, provider: adapter.provider };
    }
    if (r.transient) transientReasons.push(`${adapter.provider.toLowerCase()}:${r.reason}`);
    else if (!firstInconclusive) firstInconclusive = adapter.provider;
  }

  if (firstInconclusive) return { kind: "inconclusive", provider: firstInconclusive };
  if (attempted === 0 && skipped === 0) return { kind: "not_configured" };
  return { kind: "transient", reason: transientReasons.join(",") };
}

