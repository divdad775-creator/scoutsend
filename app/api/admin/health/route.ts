import { NextRequest } from "next/server";

const FORWARDED_RATE_LIMIT_HEADERS = [
    "retry-after",
    "ratelimit-limit",
    "ratelimit-remaining",
    "ratelimit-reset",
    "ratelimit-policy",
    "x-ratelimit-limit",
    "x-ratelimit-remaining",
    "x-ratelimit-reset",
] as const;

function pickForwardedHeaders(upstreamRes: Response): Record<string, string> {
    const out: Record<string, string> = {};
    for (const key of FORWARDED_RATE_LIMIT_HEADERS) {
        const val = upstreamRes.headers.get(key);
        if (val !== null) out[key] = val;
    }
    return out;
}

export async function GET(req: NextRequest): Promise<Response> {
    const apiBase = process.env.INTERNAL_API_URL ?? "http://127.0.0.1:8080";
    // Preserve cookie authentication only; never trust or forward client-supplied IP headers.
    const res = await fetch(`${apiBase}/admin/health`, {
        headers: { cookie: req.headers.get("cookie") ?? "" },
        cache: "no-store",
    });
    const headers = pickForwardedHeaders(res);
    const ct = res.headers.get("content-type") ?? "";
    if (!ct.includes("application/json")) {
        const text = await res.text();
        return Response.json(
            { error: text || `Upstream ${res.status}` },
            { status: res.status, headers },
        );
    }
    const data = await res.json();
    return Response.json(data, { status: res.status, headers });
}
