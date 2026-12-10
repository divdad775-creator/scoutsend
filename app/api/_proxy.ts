import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { getClientIp } from "./users/utils";

export const API_BASE = process.env.INTERNAL_API_URL ?? "http://localhost:8080";

/** Preserve every Set-Cookie header returned by Express instead of comma-joining them via headers.get(). */
export function forwardSetCookies(upstreamRes: Response, response: NextResponse): void {
    const setCookies = upstreamRes.headers.getSetCookie();
    for (const cookie of setCookies) {
        response.headers.append("Set-Cookie", cookie);
    }
}

export function forwardCsrfHeader(req: Request): Record<string, string> {
    const csrfHeader = req.headers.get("x-csrf-protection");
    return csrfHeader ? { "X-CSRF-Protection": csrfHeader } : {};
}

const TIMEOUT_MS = 15_000;
const RETRY_DELAY_MS = 300;

const RATE_LIMIT_HEADERS = [
    "retry-after",
    "x-ratelimit-limit",
    "x-ratelimit-remaining",
    "x-ratelimit-reset",
] as const;

export async function getToken(): Promise<string | undefined> {
    const store = await cookies();
    return store.get("token")?.value;
}

async function doFetch(upstreamUrl: string, init: RequestInit, token?: string): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    const clientIp = await getClientIp();
    try {
        const incomingHeaders = new Headers(init?.headers);
        const incomingAuth = incomingHeaders.get("authorization") || incomingHeaders.get("Authorization");
        const hasValidIncomingAuth =
            typeof incomingAuth === "string" &&
            incomingAuth.trim().length > 7 &&
            incomingAuth.trim() !== "Bearer" &&
            incomingAuth.trim() !== "Bearer undefined" &&
            incomingAuth.trim() !== "Bearer null";

        const effectiveAuth = hasValidIncomingAuth
            ? incomingAuth
            : (token ? `Bearer ${token}` : undefined);

        const mergedHeaders: Record<string, string> = {
            "X-Requested-With": "XMLHttpRequest",
            ...(init?.body != null ? { "Content-Type": "application/json" } : {}),
            ...(clientIp ? { "X-Forwarded-For": clientIp } : {}),
        };

        if (init?.headers) {
            if (init.headers instanceof Headers) {
                init.headers.forEach((v, k) => {
                    if (k.toLowerCase() !== "authorization") mergedHeaders[k] = v;
                });
            } else if (Array.isArray(init.headers)) {
                for (const [k, v] of init.headers) {
                    if (k.toLowerCase() !== "authorization") mergedHeaders[k] = v;
                }
            } else {
                for (const [k, v] of Object.entries(init.headers)) {
                    if (k.toLowerCase() !== "authorization" && typeof v === "string") {
                        mergedHeaders[k] = v;
                    }
                }
            }
        }

        if (effectiveAuth) {
            mergedHeaders["Authorization"] = effectiveAuth;
        }

        return await fetch(upstreamUrl, {
            ...init,
            signal: controller.signal,
            headers: mergedHeaders,
            cache: "no-store",
        });
    } finally {
        clearTimeout(timer);
    }
}

function isRetryable(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    if (error.name === "AbortError") return false;
    const code = (error as NodeJS.ErrnoException).code;
    return (
        code === "ECONNRESET" ||
        code === "ECONNREFUSED" ||
        code === "EPIPE" ||
        error.message.includes("fetch failed") ||
        error.message.includes("ECONNRESET")
    );
}

function pickRateLimitHeaders(upstreamRes: Response): Record<string, string> {
    const out: Record<string, string> = {};
    for (const key of RATE_LIMIT_HEADERS) {
        const val = upstreamRes.headers.get(key);
        if (val !== null) out[key] = val;
    }
    return out;
}

export async function proxyRequest(
    upstreamUrl: string,
    init?: RequestInit
): Promise<NextResponse> {
    const token = await getToken();
    const reqInit: RequestInit = init ?? {};
    const method = (reqInit.method ?? "GET").toUpperCase();
    const isSafeMethod = method === "GET" || method === "HEAD" || method === "OPTIONS";
    const maxAttempts = isSafeMethod ? 2 : 1;

    let lastError: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (attempt > 0) {
            await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
        }
        try {
            const res = await doFetch(upstreamUrl, reqInit, token);
            const rlHeaders = pickRateLimitHeaders(res);

            if (res.status === 204) return new NextResponse(null, { status: 204, headers: rlHeaders });

            const contentType = res.headers.get("content-type") || "";
            if (contentType.includes("application/json")) {
                const data = await res.json();
                return NextResponse.json(data, { status: res.status, headers: rlHeaders });
            }

            // Never leak raw upstream HTML/text error bodies or internal "Upstream" jargon to clients.
            await res.text().catch(() => "");
            const fallbackError =
                res.status === 401
                    ? "Your session has expired. Please sign in again."
                    : res.status === 403
                      ? "You don't have permission to perform this action."
                      : res.status === 404
                        ? "We couldn't find the requested item."
                        : res.status === 429
                          ? "Too many requests right now. Please wait a moment and try again."
                          : "ScoutSend is temporarily unavailable. Please try again in a moment.";
            return NextResponse.json(
                { error: fallbackError, code: res.status >= 500 ? "UPSTREAM_UNAVAILABLE" : undefined },
                { status: res.status, headers: rlHeaders }
            );
        } catch (error) {
            lastError = error;
            const isAbort = error instanceof Error && error.name === "AbortError";
            if (isAbort || !isRetryable(error)) {
                return NextResponse.json(
                    {
                        error: isAbort
                            ? "That took longer than expected. Please try again in a moment."
                            : "ScoutSend is temporarily unavailable. Please try again in a moment.",
                        code: isAbort ? "UPSTREAM_TIMEOUT" : "UPSTREAM_UNAVAILABLE",
                    },
                    { status: isAbort ? 504 : 502 }
                );
            }
        }
    }

    void lastError;
    return NextResponse.json(
        {
            error: "ScoutSend is temporarily unavailable. Please try again in a moment.",
            code: "UPSTREAM_UNAVAILABLE",
        },
        { status: 502 }
    );
}