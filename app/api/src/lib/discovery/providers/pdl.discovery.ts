import { logger } from "../../logger";
import {
  buildCanonicalExternalId,
  type CostTier,
  type DiscoveryProvider,
  type DiscoveryProviderResult,
  type DiscoveryProspect,
  type DiscoveryQuery,
  type SourceCapability,
} from "../types";

const PDL_BASE = "https://api.peopledatalabs.com/v5";
const PDL_TIMEOUT_MS = 30_000;
const PDL_MAX_SIZE = 100;
const PDL_COST_PER_RECORD_CENTS = 10;

/**
 * PDL (People Data Labs) discovery provider (Stage 2 / Tier 3 gap-fill).
 *
 * Uses the PDL Person Search API (`POST /v5/person/search`).
 * Strictly capped to the requested shortfall `query.limit` so credits
 * are never over-fetched.
 */
export class PDLDiscoveryProvider implements DiscoveryProvider {
  readonly name = "pdl";
  readonly tier: CostTier = 3;
  readonly capabilities: readonly SourceCapability[] = ["PERSON_DISCOVERY"];
  readonly estimatedCostPerProspectCents = PDL_COST_PER_RECORD_CENTS;

  isAvailable(): boolean {
    return Boolean(process.env.PDL_API_KEY);
  }

  async search(query: DiscoveryQuery): Promise<DiscoveryProviderResult> {
    const apiKey = process.env.PDL_API_KEY;
    if (!apiKey) {
      throw new Error(
        "[pdl.discovery] PDL_API_KEY is not configured. Cannot perform PDL Person Search.",
      );
    }

    const sql = buildPDLQuery(query);

    logger.info(
      { sql, limit: query.limit },
      "[pdl.discovery] Executing PDL Person Search",
    );

    const allProspects: DiscoveryProspect[] = [];
    let scrollToken: string | undefined;
    let totalAvailable: number | undefined;

    while (allProspects.length < query.limit) {
      const remaining = query.limit - allProspects.length;
      const size = Math.min(PDL_MAX_SIZE, remaining);

      const body: Record<string, unknown> = {
        sql,
        size,
        ...(scrollToken ? { scroll_token: scrollToken } : {}),
      };

      const response = await this.fetchPDL(apiKey, body);

      if (totalAvailable === undefined) {
        totalAvailable = response.total ?? 0;
      }

      const records = response.data ?? [];
      if (records.length === 0) break;

      for (const record of records) {
        if (allProspects.length >= query.limit) break;
        allProspects.push(normalisePDLPerson(record));
      }

      scrollToken = response.scroll_token ?? undefined;
      if (!scrollToken) break;
    }

    const creditsUsed = allProspects.length;
    const estimatedCostCents = creditsUsed * PDL_COST_PER_RECORD_CENTS;

    logger.info(
      {
        count: allProspects.length,
        totalAvailable,
        creditsUsed,
        estimatedCostCents,
      },
      "[pdl.discovery] PDL search complete",
    );

    return {
      provider: "pdl",
      tier: this.tier,
      status: allProspects.length > 0 ? "ok" : "empty",
      prospects: allProspects,
      totalAvailable,
      creditsUsed,
      estimatedCostCents,
    };
  }

  private async fetchPDL(
    apiKey: string,
    body: Record<string, unknown>,
  ): Promise<PDLSearchResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PDL_TIMEOUT_MS);

    try {
      const res = await fetch(`${PDL_BASE}/person/search`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Api-Key": apiKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new PDLSearchError(
          `[pdl.discovery] PDL Person Search failed: HTTP ${res.status} — ${text}`,
          res.status,
        );
      }

      return (await res.json()) as PDLSearchResponse;
    } finally {
      clearTimeout(timer);
    }
  }
}

// ─── SQL query builder ──────────────────────────────────────────────

export function buildPDLQuery(query: DiscoveryQuery): string {
  const conditions: string[] = [];

  conditions.push("work_email IS NOT NULL");

  const seniorityFilter = extractSenioritySQL(query.icpDescription);
  if (seniorityFilter) {
    conditions.push(seniorityFilter);
  }

  const titleFilter = extractTitleSQL(query.icpDescription);
  if (titleFilter) {
    conditions.push(titleFilter);
  }

  if (query.targetIndustry) {
    conditions.push(
      `job_company_industry LIKE '%${escapeSQLString(query.targetIndustry)}%'`,
    );
  }

  if (query.targetRegion) {
    conditions.push(
      `location_country = '${escapeSQLString(query.targetRegion)}'`,
    );
  }

  return `SELECT * FROM person WHERE ${conditions.join(" AND ")}`;
}

export function extractSenioritySQL(icp: string): string | null {
  const lower = icp.toLowerCase();
  const levels: string[] = [];

  if (
    lower.includes("ceo") ||
    lower.includes("cto") ||
    lower.includes("cfo") ||
    lower.includes("c-suite") ||
    lower.includes("c suite") ||
    lower.includes("chief")
  ) {
    levels.push("'cxo'");
  }
  if (
    lower.includes("founder") ||
    lower.includes("owner") ||
    lower.includes("co-founder")
  ) {
    levels.push("'owner'");
  }
  if (lower.includes("vp") || lower.includes("vice president")) {
    levels.push("'vp'");
  }
  if (lower.includes("director")) {
    levels.push("'director'");
  }
  if (lower.includes("manager") || lower.includes("head of")) {
    levels.push("'manager'");
  }

  if (levels.length === 0) return null;
  return `job_title_levels IN (${levels.join(", ")})`;
}

export function extractTitleSQL(icp: string): string | null {
  const titlePatterns: string[] = [];
  const roleKeywords = [
    "sales",
    "marketing",
    "engineering",
    "product",
    "operations",
    "finance",
    "it",
    "hr",
    "growth",
    "revenue",
    "business development",
    "partnerships",
  ];

  const containsWholeKeyword = (keyword: string): boolean => {
    const escapedKeyword = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escapedKeyword}\\b`, "i").test(icp);
  };

  for (const kw of roleKeywords) {
    if (containsWholeKeyword(kw)) {
      titlePatterns.push(`job_title LIKE '%${escapeSQLString(kw)}%'`);
    }
  }

  if (titlePatterns.length === 0) return null;
  if (titlePatterns.length === 1) return titlePatterns[0];
  return `(${titlePatterns.join(" OR ")})`;
}

export function escapeSQLString(s: string): string {
  return s.replace(/'/g, "''");
}

// ─── Response types ─────────────────────────────────────────────────

export interface PDLSearchResponse {
  status: number;
  data?: PDLPersonRecord[];
  scroll_token?: string;
  total?: number;
}

export interface PDLPersonRecord {
  id?: string;
  first_name?: string;
  last_name?: string;
  work_email?: string | null;
  personal_emails?: string[];
  job_title?: string;
  linkedin_url?: string;
  job_company_name?: string;
  job_company_website?: string | null;
  job_company_industry?: string;
  job_company_size?: string;
  location_country?: string;
  [key: string]: unknown;
}

export class PDLSearchError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
    this.name = "PDLSearchError";
  }
}

// ─── Normalisation ──────────────────────────────────────────────────

export function normalisePDLPerson(record: PDLPersonRecord): DiscoveryProspect {
  const email =
    record.work_email ?? (record.personal_emails?.[0] || undefined);

  const websiteUrl = record.job_company_website
    ? record.job_company_website.startsWith("http")
      ? record.job_company_website
      : `https://${record.job_company_website}`
    : undefined;

  let primaryDomain: string | undefined;
  if (record.job_company_website) {
    primaryDomain = record.job_company_website
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .split("/")[0]
      .toLowerCase();
  }

  const canonicalId = buildCanonicalExternalId({
    source: "pdl",
    sourceId: record.id,
    linkedinUrl: record.linkedin_url,
    companyName: record.job_company_name,
    domain: primaryDomain,
    firstName: record.first_name,
    lastName: record.last_name,
    title: record.job_title,
  });

  return {
    id: canonicalId,
    first_name: record.first_name ?? undefined,
    last_name: record.last_name ?? undefined,
    email,
    title: record.job_title ?? undefined,
    linkedin_url: record.linkedin_url ?? undefined,
    organization: {
      name: record.job_company_name ?? undefined,
      website_url: websiteUrl,
      primary_domain: primaryDomain,
    },
    _source: "pdl",
    _sourceId: record.id ?? canonicalId,
    _confidence: 0.85,
  };
}
