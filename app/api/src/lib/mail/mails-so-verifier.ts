import {
  normalizeEmailCandidate,
  type EmailVerificationStatus,
} from "../email-verification";

export interface MailsSoVerificationResult {
  status: EmailVerificationStatus;
  provider: "MAILS_SO" | null;
  transient: boolean;
  reason: string;
}

interface MailsSoResponse {
  data?: {
    email?: unknown;
    result?: unknown;
    reason?: unknown;
    isv_format?: unknown;
    isv_domain?: unknown;
    isv_mx?: unknown;
    isv_nocatchall?: unknown;
  } | null;
  error?: unknown;
}

/**
 * Parse a Mails.so response conservatively.
 *
 * A VALID result requires:
 * - a matching normalized email address;
 * - an explicit "deliverable" result;
 * - successful format, domain, and MX checks.
 *
 * Uncertain responses never become INVALID.
 */
export function parseMailsSoResponse(
  response: unknown,
  expectedEmail: string,
): EmailVerificationStatus {
  const expected = normalizeEmailCandidate(expectedEmail);
  if (!expected || !response || typeof response !== "object") {
    return "UNKNOWN";
  }

  const body = response as MailsSoResponse;
  if (body.error != null || !body.data || typeof body.data !== "object") {
    return "UNKNOWN";
  }

  const data = body.data;
  const returnedEmail = normalizeEmailCandidate(data.email);

  if (!returnedEmail || returnedEmail !== expected) {
    return "UNKNOWN";
  }

  const result =
    typeof data.result === "string"
      ? data.result.trim().toLowerCase()
      : "";

  const reason =
    typeof data.reason === "string"
      ? data.reason.trim().toLowerCase()
      : "";

  switch (result) {
    case "deliverable":
      return data.isv_format === true &&
        data.isv_domain === true &&
        data.isv_mx === true
        ? "VALID"
        : "UNKNOWN";

    case "undeliverable":
      // Format and domain failures are evident from the address itself.
      if (reason === "invalid_format" || reason === "invalid_domain") {
        return "INVALID";
      }

      // Mailbox-level rejections only count when Mails.so's own domain and MX
      // checks passed. isv_mx:false means its lookup failed, not that the
      // mailbox is dead.
      if (
        (reason === "invalid_smtp" || reason === "rejected_email") &&
        data.isv_domain === true &&
        data.isv_mx === true
      ) {
        return "INVALID";
      }

      return "UNKNOWN";

    case "risky":
      if (reason === "catch_all" || data.isv_nocatchall === false) {
        return "CATCH_ALL";
      }

      return "RISKY";

    case "unknown":
    default:
      return "UNKNOWN";
  }
}

export function isMailsSoConfigured(): boolean {
  return Boolean(process.env.MAILS_SO_API_KEY?.trim());
}

/**
 * Calls the Mails.so single-email validation endpoint.
 *
 * The API key is read only on the server. Network failures, timeouts,
 * non-success HTTP responses, and malformed responses remain UNKNOWN.
 */
export async function verifyEmailWithMailsSo(
  email: string,
  options: {
    apiKey?: string;
    fetcher?: typeof fetch;
    timeoutMs?: number;
  } = {},
): Promise<MailsSoVerificationResult> {
  const normalizedEmail = normalizeEmailCandidate(email);

  if (!normalizedEmail) {
    return {
      status: "INVALID",
      provider: null,
      transient: false,
      reason: "invalid_email_format",
    };
  }

  const apiKey = (options.apiKey ?? process.env.MAILS_SO_API_KEY)?.trim();

  if (!apiKey) {
    return {
      status: "UNKNOWN",
      provider: null,
      transient: false,
      reason: "not_configured",
    };
  }

  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  try {
    const url = new URL("https://api.mails.so/v1/validate");
    url.searchParams.set("email", normalizedEmail);

    const response = await fetcher(url, {
      method: "GET",
      headers: {
        "x-mails-api-key": apiKey,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      return {
        status: "UNKNOWN",
        provider: "MAILS_SO",
        transient: true,
        reason: `http_${response.status}`,
      };
    }

    const body: unknown = await response.json();
    const status = parseMailsSoResponse(body, normalizedEmail);

    return {
      status,
      provider: "MAILS_SO",
      transient: false,
      reason: status.toLowerCase(),
    };
  } catch (error) {
    return {
      status: "UNKNOWN",
      provider: "MAILS_SO",
      transient: true,
      reason: error instanceof Error ? error.name : "request_failed",
    };
  }
}
