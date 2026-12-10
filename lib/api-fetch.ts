/**
 * apiFetch — authenticated fetch wrapper with structured, sanitized error parsing.
 */

import { extractUserErrorFromBody, statusToHumanFallback } from "./user-error";

const CSRF_HEADER = { "X-CSRF-Protection": "1" } as const;

/** Structured error thrown by apiFetch on any non-2xx response. */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly correlationId?: string;
  readonly retryAfterSeconds?: number;

  constructor(
    status: number,
    message: string,
    code?: string,
    correlationId?: string,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.correlationId = correlationId;
    this.retryAfterSeconds = retryAfterSeconds;

    Object.setPrototypeOf(this, new.target.prototype);
  }

  /** True for transient errors where a retry may succeed. */
  get isRetryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }

  /** True when the user is not authenticated — redirect to login. */
  get isAuthError(): boolean {
    return this.status === 401;
  }
}

/**
 * Low-level fetch wrapper. Returns the raw Response (may be non-2xx).
 * Throws ApiError only on network-level failure, not on HTTP error status.
 */
export async function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? "GET").toUpperCase();
  const headers =
    method === "GET" || method === "HEAD" || method === "OPTIONS"
      ? init?.headers
      : { ...CSRF_HEADER, ...(init?.headers ?? {}) };

  let res: Response;
  try {
    res = await fetch(url, { ...init, credentials: "include", headers });
  } catch {
    throw new ApiError(
      0,
      "Couldn't connect right now. Check your internet connection and try again.",
      "NETWORK_ERROR",
    );
  }

  return res;
}

/**
 * Fetch + automatic error parsing & sanitization.
 * Resolves to the parsed JSON body on 2xx.
 * Throws ApiError on any non-2xx with a guaranteed human-readable message.
 */
export async function apiFetchJson<T = unknown>(
  url: string,
  init?: RequestInit,
): Promise<T> {
  const res = await apiFetch(url, init);

  if (!res.ok) {
    let body: {
      error?: string;
      message?: string;
      userMessage?: string;
      code?: string;
      details?: unknown;
      correlationId?: string;
    } = {};
    try {
      body = await res.json();
    } catch {
      // body isn't JSON — fall through to status-based human fallback
    }

    const message = extractUserErrorFromBody(body, res.status, statusToHumanFallback(res.status));
    const retryAfterSeconds = parseRetryAfterHeader(res.headers.get("retry-after"));

    throw new ApiError(res.status, message, body.code, body.correlationId, retryAfterSeconds);
  }

  return res.json() as Promise<T>;
}

/** Parses an HTTP Retry-After header (delay-seconds or HTTP-date) into non-negative seconds. */
export function parseRetryAfterHeader(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    return Number.isFinite(secs) && secs >= 0 ? secs : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1_000));
  }
  return undefined;
}
