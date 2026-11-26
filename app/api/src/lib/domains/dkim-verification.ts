import dns from "node:dns/promises";
import { getDomain } from "tldts";
import { logger } from "../logger";

export const DNS_LOOKUP_TIMEOUT_MS = 5000;
export const MAX_DKIM_CNAME_HOPS = 5;

export const TRANSIENT_DNS_CODES = new Set([
  "ETIMEOUT",
  "ESERVFAIL",
  "ECONNREFUSED",
  "EREFUSED",
  "ECANCELLED",
  "EAI_AGAIN",
]);

/**
 * Common DKIM selectors probed when no explicit selector passes, ordered by priority.
 * Includes Hostinger's three CNAME-delegated selectors (`hostingermail-a/b/c`),
 * Google Workspace (`google`), Microsoft 365 (`selector1`, `selector2`), and common SMTP providers.
 */
export const COMMON_DKIM_SELECTORS = [
  "default",
  "hostingermail-a",
  "hostingermail-b",
  "hostingermail-c",
  "google",
  "selector1",
  "selector2",
  "k1",
  "k2",
  "s1",
  "s2",
  "dkim",
  "mail",
] as const;

export interface DnsResolver {
  resolveTxt(hostname: string): Promise<string[][]>;
  resolveCname?(hostname: string): Promise<string[]>;
}

export const defaultDnsResolver: DnsResolver = {
  resolveTxt: (hostname) => dns.resolveTxt(hostname),
  resolveCname: (hostname) => dns.resolveCname(hostname),
};

export type DnsFieldResult = {
  value: boolean | null;
  checked: boolean;
};

export type DkimVerificationResult = DnsFieldResult & {
  selector: string | null;
  publicKey?: string | null;
  cnameTarget?: string | null;
};

export function isTransientDnsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code !== undefined && TRANSIENT_DNS_CODES.has(code);
}

export async function withDnsTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string
): Promise<T> {
  let timer: NodeJS.Timeout;

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        Object.assign(
          new Error(`${label} timed out after ${ms}ms`),
          { code: "ETIMEOUT" }
        )
      );
    }, ms);
  });

  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.+$/, "");
}

/**
 * Parses a DKIM TXT record string (RFC 6376 tag=value list) and validates that:
 *  - `v=DKIM1` is present (case-insensitive)
 *  - `p=` is present and contains a non-empty public key (empty `p=` indicates revoked/standby key)
 */
export function parseDkimRecord(rawRecord: string): {
  valid: boolean;
  publicKey: string | null;
} {
  const trimmed = rawRecord.trim();
  if (!trimmed) return { valid: false, publicKey: null };

  const tags = new Map<string, string>();
  for (const part of trimmed.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex === -1) continue;
    const key = part.slice(0, eqIndex).trim().toLowerCase();
    const val = part.slice(eqIndex + 1).trim();
    if (key) {
      tags.set(key, val);
    }
  }

  const version = tags.get("v")?.toLowerCase();
  if (version !== "dkim1") {
    return { valid: false, publicKey: null };
  }

  const rawKey = tags.get("p");
  if (rawKey === undefined) {
    return { valid: false, publicKey: null };
  }

  const publicKey = rawKey.replace(/\s+/g, "");
  if (publicKey.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(publicKey)) {
    return { valid: false, publicKey: null };
  }

  return { valid: true, publicKey };
}

function findValidDkimRecord(records: string[][]): {
  valid: boolean;
  publicKey: string | null;
} {
  for (const chunks of records) {
    const parsed = parseDkimRecord(chunks.join(""));
    if (parsed.valid) {
      return parsed;
    }
  }
  return { valid: false, publicKey: null };
}

/**
 * Resolves DKIM TXT records for a hostname, explicitly following CNAME delegations
 * when the underlying resolver does not follow CNAMEs on TXT lookups directly.
 */
async function resolveDkimTxtFollowingCnames(
  hostname: string,
  resolver: DnsResolver,
  timeoutMs: number
): Promise<{
  txtRecords: string[][];
  cnameTarget: string | null;
  transientError: boolean;
}> {
  const visited = new Set<string>();
  let current = normalizeHostname(hostname);
  let cnameTarget: string | null = null;

  for (let hop = 0; hop <= MAX_DKIM_CNAME_HOPS; hop++) {
    if (!current || visited.has(current)) {
      break;
    }
    visited.add(current);

    let txtLookupEmpty = false;
    try {
      const records = await withDnsTimeout(
        resolver.resolveTxt(current),
        timeoutMs,
        "DKIM lookup"
      );
      if (records.length > 0) {
        return { txtRecords: records, cnameTarget, transientError: false };
      }
      txtLookupEmpty = true;
    } catch (err) {
      if (isTransientDnsError(err)) {
        return { txtRecords: [], cnameTarget, transientError: true };
      }
      txtLookupEmpty = true;
    }

    if (!txtLookupEmpty || !resolver.resolveCname) {
      break;
    }

    try {
      const cnames = await withDnsTimeout(
        resolver.resolveCname(current),
        timeoutMs,
        "DKIM CNAME lookup"
      );
      const next = cnames[0] ? normalizeHostname(cnames[0]) : "";
      if (!next || visited.has(next)) {
        break;
      }
      cnameTarget = next;
      current = next;
    } catch (cnameErr) {
      if (isTransientDnsError(cnameErr)) {
        return { txtRecords: [], cnameTarget, transientError: true };
      }
      break;
    }
  }

  return { txtRecords: [], cnameTarget, transientError: false };
}

/**
 * Verifies a single DKIM selector for a domain, following CNAME delegations and
 * requiring `v=DKIM1` with a non-empty `p=` public key.
 */
export async function checkDkim(
  domain: string,
  selector: string,
  resolver: DnsResolver = defaultDnsResolver,
  timeoutMs: number = DNS_LOOKUP_TIMEOUT_MS
): Promise<DkimVerificationResult> {
  const normalizedDomain = normalizeHostname(domain);
  const normalizedSelector = selector.trim();

  if (!normalizedDomain || !normalizedSelector) {
    return { value: false, checked: true, selector: null };
  }

  const qname = `${normalizedSelector}._domainkey.${normalizedDomain}`;
  const { txtRecords, cnameTarget, transientError } =
    await resolveDkimTxtFollowingCnames(qname, resolver, timeoutMs);

  if (transientError) {
    logger.warn(
      { domain: normalizedDomain, record: "DKIM", selector: normalizedSelector },
      "[dns] transient lookup failure, keeping prior value"
    );
    return { value: null, checked: false, selector: null };
  }

  const matched = findValidDkimRecord(txtRecords);
  if (matched.valid) {
    return {
      value: true,
      checked: true,
      selector: normalizedSelector,
      publicKey: matched.publicKey,
      cnameTarget,
    };
  }

  logger.debug(
    { domain: normalizedDomain, record: "DKIM", selector: normalizedSelector },
    "[dns] no valid DKIM record with non-empty public key found"
  );
  return { value: false, checked: true, selector: null };
}

/**
 * Verifies DKIM for a domain by probing an explicit selector first (if provided
 * and not just the generic "default" placeholder), and falling back across common
 * provider selectors including Hostinger `hostingermail-a/b/c`.
 */
export async function verifyDkimForDomain(
  domain: string,
  configuredSelector?: string | null,
  resolver: DnsResolver = defaultDnsResolver,
  timeoutMs: number = DNS_LOOKUP_TIMEOUT_MS
): Promise<DkimVerificationResult> {
  const explicit = configuredSelector?.trim() || null;

  if (explicit && explicit !== "default") {
    const primary = await checkDkim(domain, explicit, resolver, timeoutMs);
    if (primary.value === true) {
      return primary;
    }

    const fallbackSelectors = COMMON_DKIM_SELECTORS.filter((s) => s !== explicit);
    const fallbackResults = await Promise.all(
      fallbackSelectors.map((sel) => checkDkim(domain, sel, resolver, timeoutMs))
    );

    const validFallback = fallbackResults.find((r) => r.value === true);
    if (validFallback) {
      return validFallback;
    }

    const anyTransient =
      !primary.checked || fallbackResults.some((r) => !r.checked);
    if (anyTransient) {
      return { value: null, checked: false, selector: null };
    }

    return { value: false, checked: true, selector: null };
  }

  const results = await Promise.all(
    COMMON_DKIM_SELECTORS.map((sel) => checkDkim(domain, sel, resolver, timeoutMs))
  );

  const valid = results.find((r) => r.value === true);
  if (valid) {
    return valid;
  }

  if (results.some((r) => !r.checked)) {
    return { value: null, checked: false, selector: null };
  }

  return { value: false, checked: true, selector: null };
}

export function getParentDomain(domain: string): string | null {
  const orgDomain = getDomain(domain);
  if (!orgDomain || domain === orgDomain) return null;
  const labels = domain.split(".");
  if (labels.length <= 2) return null;
  const parent = labels.slice(1).join(".");
  const parentOrgDomain = getDomain(parent);
  if (!parentOrgDomain || parentOrgDomain !== orgDomain) return null;
  return parent;
}

export async function checkSpf(
  domain: string,
  resolver: DnsResolver = defaultDnsResolver
): Promise<DnsFieldResult> {
  try {
    const records = await withDnsTimeout(
      resolver.resolveTxt(domain),
      DNS_LOOKUP_TIMEOUT_MS,
      "SPF lookup"
    );

    const spfRecords = records.filter((chunks) =>
      chunks.join("").toLowerCase().startsWith("v=spf1")
    );

    return { value: spfRecords.length > 0, checked: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;

    if (isTransientDnsError(err)) {
      logger.warn({ err, domain, record: "SPF", code }, "[dns] transient lookup failure, keeping prior value");
      return { value: null, checked: false };
    }

    logger.debug({ err, domain, record: "SPF", code }, "[dns] no valid record found");
    return { value: false, checked: true };
  }
}

export async function checkDmarc(
  domain: string,
  resolver: DnsResolver = defaultDnsResolver
): Promise<DnsFieldResult> {
  try {
    const records = await withDnsTimeout(
      resolver.resolveTxt(`_dmarc.${domain}`),
      DNS_LOOKUP_TIMEOUT_MS,
      "DMARC lookup"
    );

    const value = records.some((chunks) =>
      chunks.join("").toLowerCase().startsWith("v=dmarc1")
    );

    return { value, checked: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;

    if (isTransientDnsError(err)) {
      logger.warn({ err, domain, record: "DMARC", code }, "[dns] transient lookup failure, keeping prior value");
      return { value: null, checked: false };
    }

    const parent = getParentDomain(domain);

    if (!parent) {
      logger.debug({ err, domain, record: "DMARC", code }, "[dns] no valid record found");
      return { value: false, checked: true };
    }

    return checkDmarc(parent, resolver);
  }
}

