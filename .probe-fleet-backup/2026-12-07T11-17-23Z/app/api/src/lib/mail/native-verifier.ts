import dns from "dns";
import { randomBytes } from "crypto";
import pLimit from "p-limit";
import { normalizeEmailCandidate } from "../email-verification";
import { probeRcptWithFailover, type SmtpProbeResult, type SmtpStage } from "./smtp.probe";

export type NativeVerificationStatus =
  | "VALID"
  | "INVALID"
  | "CATCH_ALL"
  | "RISKY"
  | "UNKNOWN";

export interface NativeVerificationResult {
  status: NativeVerificationStatus;
  provider: "SMTP_PROBE";
  reason: string;
  /** True when a later retry may give a different answer (timeouts, 4xx, DNS hiccups). */
  transient: boolean;
  mxHosts: string[];
  providerHint?: string;
  stage?: SmtpStage;
  enhancedCode?: string | null;
}

export const NATIVE_VERIFY_CACHE_PREFIX = "native-verify:v2:";

/** Stops the send loop and retries from re-probing the same address every few minutes. */
export function cacheTtlSeconds(r: NativeVerificationResult): number {
  if (r.transient) return 10 * 60;
  switch (r.status) {
    case "VALID":
    case "CATCH_ALL":
      return 7 * 24 * 3600;
    case "INVALID":
      return 3 * 24 * 3600;
    case "RISKY":
      return 24 * 3600;
    default:
      if (
        r.reason.startsWith("rejected_by_policy:") ||
        (r.stage !== undefined && r.stage !== "complete")
      ) {
        return 15 * 60;
      }
      return 6 * 3600;
  }
}

/**
 * Cache `INVALID` only when we reached `RCPT TO` (`complete`) and received an
 * explicit user-unknown enhanced code (`5.1.1`, or Exchange Online's `5.1.10`
 * `RecipientNotFound`, which is already gated in `isUserUnknownRejection`).
 */
export function shouldCacheVerificationResult(r: NativeVerificationResult): boolean {
  if (r.status === "INVALID") {
    return (
      r.stage === "complete" &&
      (r.enhancedCode === "5.1.1" || r.enhancedCode === "5.1.10")
    );
  }
  return true;
}

export interface NativeVerifierConfig {
  /** Must have forward-confirmed rDNS matching the egress IP. */
  ehloDomain: string;
  /** Envelope sender on a dedicated probe domain (never your campaign domain). */
  mailFrom: string;
  port?: number;
  maxMxHosts?: number;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
  perDomainConcurrency?: number;
}

export interface NativeVerifierDeps {
  resolveMx?: (domain: string) => Promise<{ exchange: string; priority: number }[]>;
  probe?: typeof probeRcptWithFailover;
  randomLocalPart?: () => string;
}

/** Gateways that accept every RCPT and bounce later; a 250 from them proves nothing. */
const ACCEPT_ALL_GATEWAYS = new Set(["proofpoint", "mimecast"]);

const ENHANCED_CODE_RE = /\b([245])\.(\d{1,3})\.(\d{1,3})\b/;

const USER_UNKNOWN_ENHANCED = new Set(["5.1.1"]);

const RECIPIENT_NOT_FOUND_RE = /recipientnotfound|recipient not found/i;

const USER_UNKNOWN_TEXT_RE =
  /(user unknown|unknown user|no such user|does not exist|doesn't exist|recipient not found|unknown recipient|invalid recipient|mailbox not found|no such mailbox|no mailbox)/i;

const POLICY_TEXT_RE =
  /(block|spam|reputation|policy|denied|blacklist|blocklist|\brbl\b|spamhaus|not permitted|relay|authentication|\bptr\b|reverse dns|\brdns\b|rate limit|too many|greylist|\bspf\b|\bdkim\b|\bdmarc\b|sender address rejected|helo command rejected|client host|\bfqdn\b|domain not found)/i;

const TRANSIENT_POLICY_TEXT_RE = /(rate limit|too many|greylist|temporar)/i;

export function parseEnhancedCode(message: string): string | null {
  const m = ENHANCED_CODE_RE.exec(message);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

/**
 * True only when the server clearly says the mailbox does not exist.
 * Policy/sender/HELO wording and non-recipient 5.x.y enhanced codes mean
 * "we refuse YOU or your envelope", not "no such mailbox".
 */
export function isUserUnknownRejection(result: SmtpProbeResult): boolean {
  if (result.stage !== "complete" || result.status !== "invalid") return false;

  if (POLICY_TEXT_RE.test(result.message)) return false;

  const enhanced = parseEnhancedCode(result.message);
  if (enhanced) {
    if (enhanced === "5.1.10") return RECIPIENT_NOT_FOUND_RE.test(result.message);
    return USER_UNKNOWN_ENHANCED.has(enhanced);
  }

  return (
    (result.code === 550 || result.code === 551 || result.code === 553) &&
    USER_UNKNOWN_TEXT_RE.test(result.message)
  );
}

function defaultRandomLocalPart(): string {
  return `zz-${randomBytes(8).toString("hex")}`;
}

export class NativeEmailVerifier {
  private readonly limiters = new Map<string, ReturnType<typeof pLimit>>();

  constructor(
    private readonly config: NativeVerifierConfig,
    private readonly deps: NativeVerifierDeps = {},
  ) {}

  private limiterFor(domain: string) {
    let l = this.limiters.get(domain);
    if (!l) {
      l = pLimit(this.config.perDomainConcurrency ?? 2);
      this.limiters.set(domain, l);
    }
    return l;
  }

  async verify(rawEmail: string): Promise<NativeVerificationResult> {
    const email = normalizeEmailCandidate(rawEmail);
    if (!email) {
      return this.result("INVALID", "malformed_or_masked", false, []);
    }
    const domain = email.split("@")[1];
    return this.limiterFor(domain)(() => this.verifyInner(email, domain));
  }

  private result(
    status: NativeVerificationStatus,
    reason: string,
    transient: boolean,
    mxHosts: string[],
    providerHint?: string,
    stage?: SmtpStage,
    enhancedCode?: string | null,
  ): NativeVerificationResult {
    return {
      status,
      provider: "SMTP_PROBE",
      reason,
      transient,
      mxHosts,
      providerHint,
      ...(stage !== undefined ? { stage } : {}),
      ...(enhancedCode !== undefined ? { enhancedCode } : {}),
    };
  }

  private async lookupMx(domain: string): Promise<string[] | "NO_MX" | "TRANSIENT"> {
    const resolve = this.deps.resolveMx ?? ((d: string) => dns.promises.resolveMx(d));
    try {
      const records = await resolve(domain);
      if (!records || records.length === 0) return "NO_MX";
      return [...records]
        .sort((a, b) => a.priority - b.priority)
        .map((r) => r.exchange.replace(/\.$/, ""))
        .filter((h) => h && h !== ".")
        .slice(0, this.config.maxMxHosts ?? 3);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "ENOTFOUND" || code === "ENODATA") return "NO_MX";
      return "TRANSIENT";
    }
  }

  private async verifyInner(email: string, domain: string): Promise<NativeVerificationResult> {
    const mx = await this.lookupMx(domain);
    if (mx === "NO_MX") return this.result("INVALID", "no_mx_records", false, []);
    if (mx === "TRANSIENT" || mx.length === 0) {
      return this.result("UNKNOWN", "dns_transient_failure", true, []);
    }

    const probe = this.deps.probe ?? probeRcptWithFailover;
    const baseOpts = {
      hosts: mx,
      port: this.config.port,
      connectTimeoutMs: this.config.connectTimeoutMs,
      commandTimeoutMs: this.config.commandTimeoutMs,
      ehloDomain: this.config.ehloDomain,
      mailFrom: this.config.mailFrom,
      useStartTls: true,
      allowPlaintextFallback: true,
      rejectUnauthorizedTls: false,
    };

    const target = await probe({ ...baseOpts, rcptTo: email });
    const hint = target.providerHint;

    if (target.status === "cancelled" || target.status === "retry") {
      return this.result("UNKNOWN", `target_${target.status}:${target.message}`, true, mx, hint);
    }

    if (target.status === "full") {
      // Mailbox exists but is over quota.
      return this.result("RISKY", "mailbox_full", true, mx, hint);
    }

    if (target.status === "invalid") {
      const enhanced = parseEnhancedCode(target.message);
      if (isUserUnknownRejection(target)) {
        return this.result("INVALID", "mailbox_does_not_exist", false, mx, hint, target.stage, enhanced);
      }
      const transient = TRANSIENT_POLICY_TEXT_RE.test(target.message);
      return this.result("UNKNOWN", `rejected_by_policy:${target.message}`, transient, mx, hint, target.stage, enhanced);
    }

    if (target.status !== "valid") {
      const enhanced = parseEnhancedCode(target.message);
      const transient = TRANSIENT_POLICY_TEXT_RE.test(target.message);
      return this.result("UNKNOWN", `target_${target.status}:${target.message}`, transient, mx, hint, target.stage, enhanced);
    }

    // 250 on the target. It only means something if a nonsense address is refused.
    if (hint && ACCEPT_ALL_GATEWAYS.has(hint)) {
      return this.result("UNKNOWN", "accept_all_gateway", false, mx, hint);
    }

    const control = await probe({
      ...baseOpts,
      hosts: [target.mxHost, ...mx.filter((h) => h !== target.mxHost)],
      rcptTo: `${(this.deps.randomLocalPart ?? defaultRandomLocalPart)()}@${domain}`,
    });

    if (control.status === "valid") {
      return this.result("CATCH_ALL", "control_address_accepted", false, mx, hint);
    }
    if (control.status === "invalid" && isUserUnknownRejection(control)) {
      return this.result("VALID", "target_accepted_control_rejected", false, mx, hint);
    }
    if (control.status === "retry" || control.status === "cancelled") {
      return this.result("UNKNOWN", `control_${control.status}`, true, mx, hint);
    }
    return this.result("UNKNOWN", `control_inconclusive:${control.message}`, false, mx, hint);
  }
}
