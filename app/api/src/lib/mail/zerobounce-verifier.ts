import { normalizeEmailCandidate, type EmailVerificationStatus } from "../email-verification";

export interface VendorResult {
  status: EmailVerificationStatus;
  transient: boolean;
  reason: string;
  /** Skip this vendor for a while (bad key, no credits, rate limited). */
  cooldownMs?: number;
}

export function isZeroBounceConfigured(): boolean {
  return Boolean(process.env.ZEROBOUNCE_API_KEY?.trim());
}

// Only these sub-statuses prove a dead mailbox. Anything else under "invalid" stays UNKNOWN.
const INVALID_SUB_STATUSES = new Set(["mailbox_not_found", "no_dns_entries", "failed_syntax_check"]);

export function parseZeroBounceResponse(body: unknown, expectedEmail: string): VendorResult {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== "object") return { status: "UNKNOWN", transient: true, reason: "bad_body" };

  if (b.error != null) {
    const msg = String(b.error).toLowerCase();
    const account = msg.includes("credit") || msg.includes("api key") || msg.includes("api_key");
    return {
      status: "UNKNOWN",
      transient: true,
      reason: account ? "account" : "error",
      ...(account ? { cooldownMs: 10 * 60_000 } : {}),
    };
  }

  const expected = normalizeEmailCandidate(expectedEmail);
  const returned = normalizeEmailCandidate(b.address);
  if (!expected || !returned || expected !== returned) {
    return { status: "UNKNOWN", transient: false, reason: "address_mismatch" };
  }

  const status = typeof b.status === "string" ? b.status.trim().toLowerCase() : "";
  const sub = typeof b.sub_status === "string" ? b.sub_status.trim().toLowerCase() : "";

  switch (status) {
    case "valid":
      return { status: "VALID", transient: false, reason: "valid" };
    case "invalid":
      return INVALID_SUB_STATUSES.has(sub)
        ? { status: "INVALID", transient: false, reason: sub }
        : { status: "UNKNOWN", transient: false, reason: `invalid:${sub || "unspecified"}` };
    case "catch-all":
      return { status: "CATCH_ALL", transient: false, reason: "catch_all" };
    case "spamtrap":
    case "abuse":
    case "do_not_mail":
      return { status: "RISKY", transient: false, reason: status };
    default:
      return { status: "UNKNOWN", transient: false, reason: sub ? `unknown:${sub}` : "unknown" };
  }
}

export async function verifyEmailWithZeroBounce(
  email: string,
  options: { apiKey?: string; fetcher?: typeof fetch; timeoutMs?: number } = {},
): Promise<VendorResult> {
  const normalized = normalizeEmailCandidate(email);
  if (!normalized) return { status: "INVALID", transient: false, reason: "invalid_email_format" };

  const apiKey = (options.apiKey ?? process.env.ZEROBOUNCE_API_KEY)?.trim();
  if (!apiKey) return { status: "UNKNOWN", transient: true, reason: "not_configured" };

  try {
    const url = new URL("https://api.zerobounce.net/v2/validate");
    url.searchParams.set("api_key", apiKey);
    url.searchParams.set("email", normalized);

    const res = await (options.fetcher ?? fetch)(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
    });

    if (res.status === 401 || res.status === 402 || res.status === 403) {
      return { status: "UNKNOWN", transient: true, reason: `http_${res.status}`, cooldownMs: 10 * 60_000 };
    }
    if (res.status === 429) {
      return { status: "UNKNOWN", transient: true, reason: "http_429", cooldownMs: 60_000 };
    }
    if (!res.ok) return { status: "UNKNOWN", transient: true, reason: `http_${res.status}` };

    return parseZeroBounceResponse(await res.json(), normalized);
  } catch (error) {
    // Never include the error message: fetch errors can contain the URL, and the URL contains the key.
    return { status: "UNKNOWN", transient: true, reason: error instanceof Error ? error.name : "request_failed" };
  }
}

