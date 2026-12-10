import { logger } from "../logger";
import { redis } from "../ioredis";
import { resolveApolloApiKey, resolveSerperApiKey } from "../prospect-discovery/shared";

const PROBE_TIMEOUT_MS = 10_000;
const CACHE_TTL_S = 600;
const RETRY_DELAY_MS = 2_000;

type Probe = { status: "ok" | "fail" | "inconclusive"; reason?: string };
const OK: Probe = { status: "ok" };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function probeSerper(): Promise<Probe> {
  const key = resolveSerperApiKey();
  if (!key) return { status: "fail", reason: "Serper: no API key configured" };
  try {
    const res = await fetch("https://google.serper.dev/search", {
      method: "POST",
      headers: { "X-API-KEY": key, "Content-Type": "application/json" },
      body: JSON.stringify({ q: "test", num: 1 }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (res.ok) return OK;
    const body = await res.text().catch(() => "");
    if (res.status === 400 && /credit/i.test(body)) return { status: "fail", reason: "Serper: not enough credits" };
    if ([401, 402, 403].includes(res.status)) return { status: "fail", reason: `Serper: key rejected (HTTP ${res.status})` };
    return { status: "inconclusive", reason: `Serper: HTTP ${res.status}` };
  } catch (err) {
    return { status: "inconclusive", reason: `Serper: ${err instanceof Error ? err.message : "network error"}` };
  }
}

async function probeApollo(): Promise<Probe> {
  const key = resolveApolloApiKey();
  if (!key) return { status: "fail", reason: "Apollo: no API key configured" };
  try {
    const res = await fetch("https://api.apollo.io/api/v1/mixed_people/api_search", {
      method: "POST",
      headers: { "X-Api-Key": key, "Content-Type": "application/json" },
      body: JSON.stringify({ person_titles: ["VP Marketing"], per_page: 1 }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (res.ok) return OK;
    if (res.status === 401 || res.status === 403) return { status: "fail", reason: `Apollo: search not available on this key/plan (HTTP ${res.status})` };
    return { status: "inconclusive", reason: `Apollo: HTTP ${res.status}` };
  } catch (err) {
    return { status: "inconclusive", reason: `Apollo: ${err instanceof Error ? err.message : "network error"}` };
  }
}

async function probeGemini(): Promise<Probe> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { status: "fail", reason: "Gemini: no API key configured" };
  try {
    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", {
      headers: { "x-goog-api-key": key },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (res.ok) return OK;
    if ([400, 401, 403].includes(res.status)) return { status: "fail", reason: `Gemini: key rejected (HTTP ${res.status})` };
    return { status: "inconclusive", reason: `Gemini: HTTP ${res.status}` };
  } catch (err) {
    return { status: "inconclusive", reason: `Gemini: ${err instanceof Error ? err.message : "network error"}` };
  }
}

async function cachedProbe(name: string, fn: () => Promise<Probe>): Promise<Probe> {
  const cacheKey = `preflight:ok:${name}`;
  try {
    if ((await redis.get(cacheKey)) === "1") return OK;
  } catch { /* cache is best-effort */ }

  let result = await fn();
  if (result.status === "inconclusive") {
    await sleep(RETRY_DELAY_MS);
    result = await fn();
  }
  if (result.status === "ok") {
    try { await redis.set(cacheKey, "1", "EX", CACHE_TTL_S); } catch { /* ignore */ }
  }
  return result;
}

/**
 * Blocks a launch/resume before any paid pipeline step when a required provider
 * is definitively unusable. PREFLIGHT_DISABLED=1 bypasses; PREFLIGHT_STRICT=1
 * also blocks on inconclusive probes.
 */
export async function assertDiscoveryProvidersReady(campaignId: string): Promise<void> {
  if (process.env.PREFLIGHT_DISABLED === "1") return;
  const strict = process.env.PREFLIGHT_STRICT === "1";

  const [serper, gemini] = await Promise.all([
    cachedProbe("serper", probeSerper),
    cachedProbe("gemini", probeGemini),
  ]);

  let discovery: Probe = serper;
  let apollo: Probe | null = null;
  if (serper.status !== "ok") {
    apollo = await cachedProbe("apollo", probeApollo);
    if (apollo.status === "ok") {
      logger.warn({ campaignId, serper }, "[preflight] Serper unusable, Apollo search available");
      discovery = OK;
    } else if (serper.status === "fail" && apollo.status === "fail") {
      discovery = { status: "fail", reason: `${serper.reason}; ${apollo.reason}` };
    } else {
      discovery = { status: "inconclusive", reason: [serper.reason, apollo.reason].filter(Boolean).join("; ") };
    }
  }

  const failures = [discovery, gemini].filter((p) => p.status === "fail").map((p) => p.reason);
  const unsure = [discovery, gemini].filter((p) => p.status === "inconclusive").map((p) => p.reason);

  if (failures.length > 0) {
    logger.error({ campaignId, failures }, "[preflight] Blocked before any pipeline spend");
    throw new Error(`[preflight] ${failures.join("; ")}. Fix this first; no pipeline calls were spent.`);
  }
  if (unsure.length > 0) {
    if (strict) throw new Error(`[preflight] Could not confirm providers: ${unsure.join("; ")} (strict mode).`);
    logger.warn({ campaignId, unsure }, "[preflight] Inconclusive after retry, proceeding");
    return;
  }
  logger.info({ campaignId }, "[preflight] Providers ready");
}
