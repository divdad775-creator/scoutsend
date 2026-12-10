import { normalizeEmailCandidate } from "../email-verification";
import { getEmailAwesomeResults, type EmailAwesomeResultStore } from "./emailawesome-results";
import type { VendorResult } from "./zerobounce-verifier";

const DEFAULT_BASE_URL = "https://api.emailawesome.com";
const SUBMIT_PATH = "/api/validations/email_validation";
const DEFAULT_SUBMIT_TIMEOUT_MS = 30_000;
const DEFAULT_RESULT_TIMEOUT_MS = 45_000;
const PENDING_STATUS = "PENDING";
const BILLING_PENDING_STATUS = "PENDING_BILLING";

export interface EmailAwesomeOptions {
  apiKey?: string;
  webhookUrl?: string;
  webhookSecret?: string;
  baseUrl?: string;
  fetcher?: typeof fetch;
  submitTimeoutMs?: number;
  resultTimeoutMs?: number;
  results?: Pick<EmailAwesomeResultStore, "wait">;
}

export function isEmailAwesomeConfigured(): boolean {
  return Boolean(
    process.env.EMAILAWESOME_API_KEY?.trim() &&
      process.env.EMAILAWESOME_WEBHOOK_URL?.trim() &&
      process.env.EMAILAWESOME_WEBHOOK_SECRET?.trim(),
  );
}

export function mapEmailAwesomeStatus(value: unknown): VendorResult {
  const status = typeof value === "string" ? value.trim().toUpperCase() : "";
  switch (status) {
    case "VALID":
      return { status: "VALID", transient: false, reason: "valid" };
    case "INVALID":
      return { status: "INVALID", transient: false, reason: "invalid" };
    case "CATCH_ALL":
      return { status: "CATCH_ALL", transient: false, reason: "catch_all" };
    default:
      return { status: "UNKNOWN", transient: false, reason: "unknown" };
  }
}

interface Submission {
  id: string;
  status: string;
  address: string | null;
  addressStatus: unknown;
}

function parseSubmission(body: unknown): Submission | null {
  if (typeof body !== "object" || body === null) return null;
  const record = body as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.length === 0) return null;
  if (typeof record.status !== "string") return null;
  return {
    id: record.id,
    status: record.status.trim().toUpperCase(),
    address: normalizeEmailCandidate(record.email_address),
    addressStatus: record.email_address_status,
  };
}

export async function verifyEmailWithEmailAwesome(
  email: string,
  options: EmailAwesomeOptions = {},
): Promise<VendorResult> {
  const normalized = normalizeEmailCandidate(email);
  if (!normalized) return { status: "INVALID", transient: false, reason: "invalid_email_format" };

  const apiKey = (options.apiKey ?? process.env.EMAILAWESOME_API_KEY)?.trim();
  const webhookUrl = (options.webhookUrl ?? process.env.EMAILAWESOME_WEBHOOK_URL)?.trim();
  const webhookSecret = (options.webhookSecret ?? process.env.EMAILAWESOME_WEBHOOK_SECRET)?.trim();
  if (!apiKey || !webhookUrl || !webhookSecret) {
    return { status: "UNKNOWN", transient: true, reason: "not_configured" };
  }

  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");

  let res: Response;
  try {
    res = await (options.fetcher ?? fetch)(`${baseUrl}${SUBMIT_PATH}`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "x-api-key": apiKey,
      },
      body: JSON.stringify({
        email: normalized,
        results_callback: {
          url: webhookUrl,
          method: "POST",
          headers: { Authorization: `Bearer ${webhookSecret}` },
        },
      }),
      signal: AbortSignal.timeout(options.submitTimeoutMs ?? DEFAULT_SUBMIT_TIMEOUT_MS),
    });
  } catch (error) {
    return { status: "UNKNOWN", transient: true, reason: error instanceof Error ? error.name : "request_failed" };
  }

  if (res.status === 401 || res.status === 402 || res.status === 403) {
    return { status: "UNKNOWN", transient: true, reason: `http_${res.status}`, cooldownMs: 10 * 60_000 };
  }
  if (res.status === 429) {
    return { status: "UNKNOWN", transient: true, reason: "http_429", cooldownMs: 60_000 };
  }
  if (!res.ok) return { status: "UNKNOWN", transient: true, reason: `http_${res.status}` };

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { status: "UNKNOWN", transient: true, reason: "bad_body" };
  }

  const submission = parseSubmission(body);
  if (!submission) return { status: "UNKNOWN", transient: true, reason: "bad_body" };

  if (submission.address && submission.address !== normalized) {
    return { status: "UNKNOWN", transient: false, reason: "address_mismatch" };
  }

  const addressPending = String(submission.addressStatus ?? "").trim().toUpperCase() === PENDING_STATUS;
  const billingPending = submission.status === BILLING_PENDING_STATUS;
  if (submission.status !== PENDING_STATUS && !billingPending && !addressPending) {
    return mapEmailAwesomeStatus(submission.addressStatus);
  }

  try {
    const callback = await (options.results ?? getEmailAwesomeResults()).wait(
      submission.id,
      options.resultTimeoutMs ?? DEFAULT_RESULT_TIMEOUT_MS,
    );
    if (!callback) {
      if (billingPending) {
        return { status: "UNKNOWN", transient: true, reason: "pending_billing", cooldownMs: 10 * 60_000 };
      }
      return { status: "UNKNOWN", transient: true, reason: "callback_timeout" };
    }
    if (normalizeEmailCandidate(callback.email) !== normalized) {
      return { status: "UNKNOWN", transient: false, reason: "address_mismatch" };
    }
    return mapEmailAwesomeStatus(callback.status);
  } catch {
    return { status: "UNKNOWN", transient: true, reason: "result_channel_unavailable" };
  }
}
