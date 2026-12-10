import { createHash } from "crypto";

/**
 * Pure routing helpers plus a small Redis-backed guard (domain facts, MX cache,
 * per-egress circuit breaker, egress heartbeat). No Prisma, no BullMQ: this file
 * is imported by the probe fleet, which must stay light.
 */

export type ProviderKey = "google" | "microsoft" | "yahoo" | "gateway" | "other";
export const PROVIDER_KEYS: readonly ProviderKey[] = ["google", "microsoft", "yahoo", "gateway", "other"];

export type DomainFact = "catch_all" | "rejects_unknown";

export interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "EX", seconds: number): Promise<unknown>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
  mget(...keys: string[]): Promise<(string | null)[]>;
  ttl(key: string): Promise<number>;
}

/** What the verifier needs to skip repeat work for a domain. */
export interface DomainFacts {
  getMx(domain: string): Promise<string[] | "NONE" | null>;
  setMx(domain: string, value: string[] | "NONE"): Promise<void>;
  getFact(domain: string): Promise<DomainFact | null>;
  setFact(domain: string, fact: DomainFact): Promise<void>;
}

// ─── provider classification ────────────────────────────────────────────────

const KNOWN_DOMAINS: Record<string, ProviderKey> = {
  "gmail.com": "google",
  "googlemail.com": "google",
  "outlook.com": "microsoft",
  "hotmail.com": "microsoft",
  "live.com": "microsoft",
  "msn.com": "microsoft",
  "yahoo.com": "yahoo",
  "ymail.com": "yahoo",
  "aol.com": "yahoo",
};

export function providerForKnownDomain(domain: string): ProviderKey | null {
  return KNOWN_DOMAINS[domain.toLowerCase()] ?? null;
}

const MX_PATTERNS: Array<[RegExp, ProviderKey]> = [
  [/(^|\.)(pphosted\.com|ppe-hosted\.com|mimecast\.com|mimecast-offshore\.com)$/, "gateway"],
  [/(^|\.)(google\.com|googlemail\.com)$/, "google"],
  [/(^|\.)(outlook\.com|hotmail\.com)$/, "microsoft"],
  [/(^|\.)(yahoodns\.net|yahoo\.com|aol\.com)$/, "yahoo"],
];

export function providerForMxHost(host: string): ProviderKey {
  const h = host.trim().toLowerCase().replace(/\.$/, "");
  for (const [re, key] of MX_PATTERNS) if (re.test(h)) return key;
  return "other";
}

/** The most-preferred MX decides; backup MXes are often a different vendor. */
export function providerForMxHosts(hosts: readonly string[]): ProviderKey {
  const first = hosts[0];
  return first ? providerForMxHost(first) : "other";
}

export function normalizeMxRecords(
  records: ReadonlyArray<{ exchange: string; priority: number }>,
  max = 3,
): string[] {
  return [...records]
    .sort((a, b) => a.priority - b.priority)
    .map((r) => r.exchange.replace(/\.$/, "").toLowerCase())
    .filter((h) => h && h !== ".")
    .slice(0, max);
}

// ─── egress selection ───────────────────────────────────────────────────────

/**
 * Rendezvous (highest-random-weight) hashing: the same domain maps to the same
 * egress IP as long as that egress is in the candidate list, and removing one
 * egress only moves the domains that were on it.
 */
export function rendezvousPick(key: string, candidates: readonly string[]): string | null {
  let best: string | null = null;
  let bestScore = -1;
  for (const c of candidates) {
    const score = createHash("sha1").update(`${c}\u0000${key}`).digest().readUInt32BE(0);
    if (score > bestScore || (score === bestScore && best !== null && c < best)) {
      best = c;
      bestScore = score;
    }
  }
  return best;
}

// ─── guard ──────────────────────────────────────────────────────────────────

export interface ProbeGuardOptions {
  now?: () => number;
  onError?: (err: unknown, op: string) => void;
  mxTtlSeconds?: number;
  factTtlSeconds?: number;
  breakerWindowMinutes?: number;
  breakerMinSamples?: number;
  breakerBadRatio?: number;
  breakerCooldownSeconds?: number;
}

export class ProbeGuard implements DomainFacts {
  private readonly now: () => number;
  private readonly o: Required<Omit<ProbeGuardOptions, "now" | "onError">>;
  private readonly onError: (err: unknown, op: string) => void;

  constructor(private readonly redis: RedisLike, opts: ProbeGuardOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.onError = opts.onError ?? (() => undefined);
    this.o = {
      mxTtlSeconds: opts.mxTtlSeconds ?? 6 * 3600,
      factTtlSeconds: opts.factTtlSeconds ?? 7 * 24 * 3600,
      breakerWindowMinutes: opts.breakerWindowMinutes ?? 5,
      breakerMinSamples: opts.breakerMinSamples ?? 15,
      breakerBadRatio: opts.breakerBadRatio ?? 0.6,
      breakerCooldownSeconds: opts.breakerCooldownSeconds ?? 30 * 60,
    };
  }

  // Redis trouble must degrade to "cache miss / breaker closed", never throw into a job.
  private async safe<T>(op: string, fallback: T, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      this.onError(err, op);
      return fallback;
    }
  }

  // domain facts ------------------------------------------------------------

  getMx(domain: string): Promise<string[] | "NONE" | null> {
    return this.safe("getMx", null, async () => {
      const raw = await this.redis.get(`probe:mx:v2:${domain}`);
      if (!raw) return null;
      if (raw === "NONE") return "NONE";
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) && parsed.every((h) => typeof h === "string") ? parsed : null;
    });
  }

  setMx(domain: string, value: string[] | "NONE"): Promise<void> {
    return this.safe("setMx", undefined, async () => {
      await this.redis.set(
        `probe:mx:v2:${domain}`,
        value === "NONE" ? "NONE" : JSON.stringify(value),
        "EX",
        this.o.mxTtlSeconds,
      );
    });
  }

  getFact(domain: string): Promise<DomainFact | null> {
    return this.safe("getFact", null, async () => {
      const raw = await this.redis.get(`probe:dom:v2:${domain}`);
      return raw === "catch_all" || raw === "rejects_unknown" ? raw : null;
    });
  }

  setFact(domain: string, fact: DomainFact): Promise<void> {
    return this.safe("setFact", undefined, async () => {
      await this.redis.set(`probe:dom:v2:${domain}`, fact, "EX", this.o.factTtlSeconds);
    });
  }

  // circuit breaker ---------------------------------------------------------

  private bucket(): number {
    return Math.floor(this.now() / 60_000);
  }

  private cbKey(egress: string, provider: string, bucket: number, kind: "t" | "b"): string {
    return `probe:cb:v1:${egress}:${provider}:${bucket}:${kind}`;
  }

  /**
   * Count one probe outcome for (egress, provider). Opens the breaker when, inside the
   * sliding window, enough probes were made and most of them were refused or failed.
   */
  record(egress: string, provider: string, kind: "ok" | "bad"): Promise<void> {
    return this.safe("record", undefined, async () => {
      const b = this.bucket();
      const total = await this.redis.incr(this.cbKey(egress, provider, b, "t"));
      if (total === 1) await this.redis.expire(this.cbKey(egress, provider, b, "t"), 15 * 60);
      if (kind !== "bad") return;

      const bad = await this.redis.incr(this.cbKey(egress, provider, b, "b"));
      if (bad === 1) await this.redis.expire(this.cbKey(egress, provider, b, "b"), 15 * 60);

      const keys: string[] = [];
      for (let i = 0; i < this.o.breakerWindowMinutes; i++) {
        keys.push(this.cbKey(egress, provider, b - i, "t"), this.cbKey(egress, provider, b - i, "b"));
      }
      const vals = await this.redis.mget(...keys);
      let t = 0;
      let bd = 0;
      for (let i = 0; i < vals.length; i += 2) {
        t += Number(vals[i] ?? 0);
        bd += Number(vals[i + 1] ?? 0);
      }
      if (t >= this.o.breakerMinSamples && bd / t >= this.o.breakerBadRatio) {
        await this.redis.set(`probe:cb:open:${egress}:${provider}`, String(this.now()), "EX", this.o.breakerCooldownSeconds);
      }
    });
  }

  /** Seconds left before the breaker closes; 0 when it is closed. */
  openFor(egress: string, provider: string): Promise<number> {
    return this.safe("openFor", 0, async () => {
      const ttl = await this.redis.ttl(`probe:cb:open:${egress}:${provider}`);
      return ttl > 0 ? ttl : 0;
    });
  }

  // egress liveness ---------------------------------------------------------

  heartbeat(egress: string, ttlSeconds = 30): Promise<void> {
    return this.safe("heartbeat", undefined, async () => {
      await this.redis.set(`probe:egress:alive:${egress}`, String(this.now()), "EX", ttlSeconds);
    });
  }

  /** Egress ids that sent a heartbeat recently; falls back to all of them when none did. */
  async aliveEgress(ids: readonly string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const vals = await this.safe<(string | null)[]>("aliveEgress", ids.map(() => "x"), () =>
      this.redis.mget(...ids.map((id) => `probe:egress:alive:${id}`)),
    );
    const alive = ids.filter((_, i) => vals[i] !== null);
    return alive.length > 0 ? alive : [...ids];
  }
}
