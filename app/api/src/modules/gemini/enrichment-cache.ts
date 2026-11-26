import { redis } from "../../lib/ioredis";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";
import { hasFreshEmailVerificationProof } from "../../lib/email-verification";

export interface CachedEmailResolution {
  email: string;
  source: string;
  verified: boolean;
  catchAll: boolean;

  // Optional evidence fields. Legacy cache entries containing only
  // `verified: true` must never be treated as trusted proof.
  verificationAddress?: string;
  verificationAt?: Date | string;
  verificationProvider?: string;
  validationStatus?: string;
}

export type EnrichmentCacheNamespace = "person" | "domain";

const CACHE_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days — aligned with CROSS_CAMPAIGN_CACHE_MAX_AGE_DAYS

export function buildEnrichmentCacheKey(parts: Array<string | null | undefined>): string {
  const normalized = parts
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim().toLowerCase());

  return normalized.length >= 2 ? `enrichment:${normalized.join(":")}` : "enrichment:empty";
}

export interface EnrichmentTenantScope {
  createdById?: string;
  orgId?: string;
}

export async function getCachedEnrichmentValue<T>(
  key: string,
  namespace: EnrichmentCacheNamespace,
  scope?: EnrichmentTenantScope,
): Promise<T | null> {
  const fullKey = `${namespace}:${key}`;

  try {
    const raw = await redis.get(fullKey);
    if (raw) {
      return JSON.parse(raw) as T;
    }
  } catch (err) {
    logger.warn({ err, key: fullKey }, "[enrichment-cache] Redis read failed");
  }

  // Postgres DB fallback for person namespace cache misses — strictly tenant-scoped.
  if (
    namespace === "person" &&
    key.startsWith("enrichment:") &&
    (scope?.orgId || scope?.createdById)
  ) {
    try {
      const parts = key.replace(/^enrichment:/, "").split(":");
      const emailCandidate = parts.find((p) => p.includes("@"));
      const domainCandidate = parts.find((p) => !p.includes("@") && p.includes(".") && !p.startsWith("http"));

      const orConditions: any[] = [];
      if (emailCandidate) {
        orConditions.push({ email: { equals: emailCandidate, mode: "insensitive" } });
      }
      if (domainCandidate && parts.length >= 3) {
        // When key is [companyId, firstName, lastName, domain, ...] or [firstName, lastName, domain, ...]
        const domainIdx = parts.indexOf(domainCandidate);
        const firstNamePart = domainIdx >= 2 ? parts[domainIdx - 2] : undefined;
        const lastNamePart = domainIdx >= 2 ? parts[domainIdx - 1] : undefined;
        if (firstNamePart && lastNamePart) {
          orConditions.push({
            domain: { equals: domainCandidate, mode: "insensitive" },
            firstName: { equals: firstNamePart, mode: "insensitive" },
            lastName: { equals: lastNamePart, mode: "insensitive" },
          });
        }
      }

      if (orConditions.length === 0) return null;

      const campaignScope = scope.orgId
        ? { orgId: scope.orgId }
        : { createdById: scope.createdById };

      const freshnessCutoff = new Date(Date.now() - CACHE_TTL_MS);
      const lead = await prisma.lead.findFirst({
        where: {
          emailStatus: "FOUND",
          emailVerified: true,
          deletedAt: null,
          lastEnrichedAt: { gte: freshnessCutoff },
          campaign: campaignScope,
          OR: orConditions,
        },
        select: {
          email: true,
          emailSource: true,
          emailVerified: true,
          emailCatchAll: true,
          emailVerifiedAddress: true,
          emailVerifiedAt: true,
          emailVerificationProvider: true,
          emailValidationStatus: true,
        },
        orderBy: { lastEnrichedAt: "desc" },
      });

      if (lead?.email) {
        const hasTrustedProof = hasFreshEmailVerificationProof({
          email: lead.email,
          emailVerified: lead.emailVerified ?? false,
          emailVerifiedAddress: lead.emailVerifiedAddress,
          emailVerifiedAt: lead.emailVerifiedAt,
          emailVerificationProvider: lead.emailVerificationProvider,
          emailValidationStatus: lead.emailValidationStatus,
        });

        const resolution: CachedEmailResolution = {
          email: lead.email,
          source: lead.emailSource ?? "DB_FALLBACK",
          verified: hasTrustedProof,
          catchAll: lead.emailCatchAll ?? false,
          verificationAddress: hasTrustedProof
            ? lead.emailVerifiedAddress ?? undefined
            : undefined,
          verificationAt: hasTrustedProof
            ? lead.emailVerifiedAt ?? undefined
            : undefined,
          verificationProvider: hasTrustedProof
            ? lead.emailVerificationProvider ?? undefined
            : undefined,
          validationStatus: lead.emailValidationStatus ?? "UNKNOWN",
        };

        await setCachedEnrichmentValue(key, namespace, resolution);
        logger.info(
          { key: fullKey, email: lead.email, verified: hasTrustedProof },
          "[enrichment-cache] DB fallback hit — backfilled Redis",
        );
        return resolution as unknown as T;
      }
    } catch (dbErr) {
      logger.warn({ err: dbErr, key: fullKey }, "[enrichment-cache] DB fallback query failed");
    }
  }

  return null;
}


export async function setCachedEnrichmentValue<T>(
  key: string,
  namespace: EnrichmentCacheNamespace,
  value: T,
  ttlMs = CACHE_TTL_MS,
): Promise<void> {
  const fullKey = `${namespace}:${key}`;

  try {
    await redis.set(fullKey, JSON.stringify(value), "PX", ttlMs);
  } catch (err) {
    logger.warn({ err, key: fullKey }, "[enrichment-cache] write failed");
  }
}
