import { normalizeEmailCandidate } from "../email-verification";
import type { VendorResult } from "./zerobounce-verifier";

export function isNeverBounceConfigured(): boolean {
  return Boolean(process.env.NEVERBOUNCE_API_KEY?.trim());
}

export function parseNeverBounceResponse(body: unknown): VendorResult {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== "object") return { status: "UNKNOWN", transient: true, reason: "bad_body" };

  if (b.status !== "success") {
    const apiStatus = String(b.status ?? "");
    const msg = String(b.message ?? "").toLowerCase();
    if (apiStatus === "auth_failure" || msg.includes("credit")) {
      return { status: "UNKNOWN", transient: true, reason: "account", cooldownMs: 10 * 60_000 };
    }
    if (apiStatus === "throttle_triggered") {
      return { status: "UNKNOWN", transient: true, reason: "throttled", cooldownMs: 60_000 };
    }
    return { status: "UNKNOWN", transient: true, reason: apiStatus || "error" };
  }

  const flags = Array.isArray(b.flags) ? b.flags.map(String) : [];
  const result = typeof b.result === "string" ? b.result.trim().toLowerCase() : "";

  switch (result) {
    case "valid":
      return { status: "VALID", transient: false, reason: "valid" };
    case "invalid":
      // A DNS or connection hiccup is not proof the mailbox is dead.
      return flags.includes("temporary_dns_error") || flags.includes("connect_fails")
        ? { status: "UNKNOWN", transient: false, reason: "invalid:unreliable" }
        : { status: "INVALID", transient: false, reason: "invalid" };
    case "catchall":
      return { status: "CATCH_ALL", transient: false, reason: "catch_all" };
    case "disposable":
      return { status: "RISKY", transient: false, reason: "disposable" };
    default:
      return { status: "UNKNOWN", transient: false, reason: "unknown" };
  }
}

export async function verifyEmailWithNeverBounce(
  email: string,
  options: { apiKey?: string; fetcher?: typeof fetch; timeoutMs?: number } = {},
): Promise<VendorResult> {
  const normalized = normalizeEmailCandidate(email);
  if (!normalized) return { status: "INVALID", transient: false, reason: "invalid_email_format" };

  const apiKey = (options.apiKey ?? process.env.NEVERBOUNCE_API_KEY)?.trim();
  if (!apiKey) return { status: "UNKNOWN", transient: true, reason: "not_configured" };

  try {
    const url = new URL("https://api.neverbounce.com/v4/single/check");
    url.searchParams.set("key", apiKey);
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

    return parseNeverBounceResponse(await res.json());
  } catch (error) {
    // Never include the error message: fetch errors can contain the URL, and the URL contains the key.
    return { status: "UNKNOWN", transient: true, reason: error instanceof Error ? error.name : "request_failed" };
  }
}

