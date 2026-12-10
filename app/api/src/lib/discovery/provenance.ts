import { normalizeEmailCandidate } from "../email-verification";
import {
  extractLinkedInProfileSlug,
  normaliseLinkedInUrl,
  type DiscoveryEmailCandidate,
  type DiscoveryIdentityConflict,
  type DiscoveryProspect,
  type DiscoveryProvenance,
  type DiscoveryReviewSignal,
  type DiscoverySecondaryProviderId,
} from "./types";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Normalizes provider aliases into canonical provider namespaces so IDs from
 * `"apollo"` and `"apollo_search"` share `"apollo:"`, while `"apollo"` and `"pdl"`
 * never share an un-namespaced ID space.
 */
export function normaliseProviderNamespace(source?: string | null): string {
  const raw = typeof source === "string" ? source.trim().toLowerCase() : "";
  if (!raw) return "unknown";
  if (raw === "apollo" || raw === "apollo_search") return "apollo";
  if (raw === "pdl" || raw === "pdl_search") return "pdl";
  return raw;
}

/**
 * Produces a provider-qualified ID (`<namespace>:<cleanId>`), preventing raw ID
 * collisions between distinct providers (e.g. `apollo:123` vs `pdl:123`).
 * Preserves case of the raw ID suffix because providers like PDL use case-sensitive IDs.
 */
export function qualifyProviderSourceId(
  source?: string | null,
  rawSourceId?: string | null,
): string | undefined {
  const trimmed = typeof rawSourceId === "string" ? rawSourceId.trim() : "";
  if (!trimmed) return undefined;

  const namespace = normaliseProviderNamespace(source);
  const withoutOwnPrefix = trimmed
    .replace(new RegExp(`^${escapeRegExp(namespace)}:`, "i"), "")
    .trim();

  if (!withoutOwnPrefix) return undefined;
  return `${namespace}:${withoutOwnPrefix}`;
}

/**
 * Normalizes a prospect's canonical `id` into a namespace-qualified lookup key
 * without modifying `buildCanonicalExternalId`.
 */
export function qualifyCanonicalProspectId(
  prospect: Pick<DiscoveryProspect, "id" | "_source">,
): string | undefined {
  const rawId = typeof prospect.id === "string" ? prospect.id.trim() : "";
  if (!rawId) return undefined;

  if (/^li:/i.test(rawId)) {
    const slug = rawId.slice(3).trim().toLowerCase();
    return slug ? `li:${slug}` : undefined;
  }

  const colonIdx = rawId.indexOf(":");
  if (colonIdx > 0) {
    const prefix = normaliseProviderNamespace(rawId.slice(0, colonIdx));
    const suffix = rawId.slice(colonIdx + 1).trim();
    return suffix ? `${prefix}:${suffix}` : undefined;
  }

  return qualifyProviderSourceId(prospect._source, rawId);
}

/**
 * Extracts a normalized person-level LinkedIn identity key (`linkedin.com/in/<slug>`).
 * Explicitly ignores company/school/jobs LinkedIn URLs so two colleagues sharing a
 * company LinkedIn URL are never mistaken for the same person.
 */
export function extractNormalizedPersonLinkedInKey(
  linkedinUrl?: string | null,
  canonicalId?: string | null,
): string | undefined {
  if (typeof linkedinUrl === "string" && linkedinUrl.trim()) {
    const profileMatch = linkedinUrl.match(
      /(?:https?:\/\/)?(?:[a-z0-9-]+\.)?linkedin\.com\/in\/([a-zA-Z0-9_%-]+)/i,
    );
    if (profileMatch?.[1]) {
      let slug = profileMatch[1];
      try {
        slug = decodeURIComponent(slug);
      } catch {
        // keep raw slug if percent-decoding fails
      }
      slug = slug.trim().toLowerCase();
      if (slug) return `linkedin.com/in/${slug}`;
    }

    const slugFallback = extractLinkedInProfileSlug(linkedinUrl);
    if (slugFallback) {
      return `linkedin.com/in/${slugFallback}`;
    }

    const normalised = normaliseLinkedInUrl(linkedinUrl);
    if (
      normalised &&
      normalised.includes("linkedin.com/") &&
      !/linkedin\.com\/(?:company|school|showcase|jobs|feed|pulse)\b/i.test(
        normalised,
      )
    ) {
      return normalised;
    }
  }

  if (typeof canonicalId === "string" && /^li:/i.test(canonicalId.trim())) {
    const slug = canonicalId.trim().slice(3).trim().toLowerCase();
    if (slug) return `linkedin.com/in/${slug}`;
  }

  return undefined;
}

/**
 * Normalizes a direct prospect email, rejecting redacted/masked addresses and
 * provider placeholder strings such as `email_not_unlocked@domain.com`.
 */
export function extractUsableEmailKey(
  email?: string | null,
): string | undefined {
  const normalized = normalizeEmailCandidate(email);
  if (!normalized) return undefined;
  if (normalized.startsWith("email_not_unlocked@")) return undefined;
  return normalized;
}

function asPlainObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = typeof item === "string" ? item.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function mergeSecondaryProviderIds(
  existing: readonly DiscoverySecondaryProviderId[],
  incoming: readonly DiscoverySecondaryProviderId[],
  primaryQualifiedId?: string,
): DiscoverySecondaryProviderId[] {
  const map = new Map<string, DiscoverySecondaryProviderId>();
  for (const item of [...existing, ...incoming]) {
    if (!item?.qualifiedId || item.qualifiedId === primaryQualifiedId) continue;
    if (!map.has(item.qualifiedId)) {
      map.set(item.qualifiedId, { ...item });
    }
  }
  return [...map.values()];
}

function mergeEmailCandidates(
  existing: readonly DiscoveryEmailCandidate[],
  incoming: readonly DiscoveryEmailCandidate[],
): DiscoveryEmailCandidate[] {
  const map = new Map<string, DiscoveryEmailCandidate>();
  for (const item of [...existing, ...incoming]) {
    const normalized = extractUsableEmailKey(item?.email);
    if (!normalized) continue;
    const source = item.source?.trim() || "unknown";
    const key = `${normalized}|${source.toLowerCase()}`;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, {
        email: normalized,
        source,
        ...(item.sourceId ? { sourceId: item.sourceId } : {}),
        ...(item.isPrimary !== undefined ? { isPrimary: item.isPrimary } : {}),
        ...(item.conflicted ? { conflicted: true } : {}),
      });
    } else {
      if (item.isPrimary && !prev.isPrimary) prev.isPrimary = true;
      if (item.conflicted) prev.conflicted = true;
      if (!prev.sourceId && item.sourceId) prev.sourceId = item.sourceId;
    }
  }
  return [...map.values()];
}

function mergeIdentityConflicts(
  existing: readonly DiscoveryIdentityConflict[],
  incoming: readonly DiscoveryIdentityConflict[],
): DiscoveryIdentityConflict[] {
  const map = new Map<string, DiscoveryIdentityConflict>();
  for (const item of [...existing, ...incoming]) {
    if (!item?.reason) continue;
    const key = [
      item.reason,
      item.matchedOn,
      item.existingValue ?? "",
      item.incomingValue ?? "",
      item.incomingSource,
      item.incomingSourceId,
    ].join("|");
    if (!map.has(key)) {
      map.set(key, { ...item });
    }
  }
  return [...map.values()];
}

function mergeReviewSignals(
  existing: readonly DiscoveryReviewSignal[],
  incoming: readonly DiscoveryReviewSignal[],
): DiscoveryReviewSignal[] {
  const map = new Map<string, DiscoveryReviewSignal>();
  for (const item of [...existing, ...incoming]) {
    if (!item?.type) continue;
    const key = [
      item.type,
      item.relatedProspectId ?? "",
      item.relatedSource ?? "",
      item.relatedSourceId ?? "",
      item.detail,
    ].join("|");
    if (!map.has(key)) {
      map.set(key, { ...item });
    }
  }
  return [...map.values()];
}

/**
 * Serializes a `DiscoveryProvenance` object into a compact JSON-ready record
 * for `Lead.enrichmentData.discoveryProvenance`.
 */
export function serializeDiscoveryProvenance(
  provenance?: DiscoveryProvenance | null,
): Record<string, unknown> | undefined {
  if (!provenance) return undefined;

  return {
    primarySource: provenance.primarySource,
    primarySourceId: provenance.primarySourceId,
    ...(provenance.primaryQualifiedId
      ? { primaryQualifiedId: provenance.primaryQualifiedId }
      : {}),
    mergedSources: [...provenance.mergedSources],
    secondaryProviderIds: provenance.secondaryProviderIds.map((item) => ({
      ...item,
    })),
    emailCandidates: provenance.emailCandidates.map((item) => ({ ...item })),
    ...(provenance.identityConflicts.length > 0
      ? {
          identityConflicts: provenance.identityConflicts.map((item) => ({
            ...item,
          })),
        }
      : {}),
    ...(provenance.reviewSignals.length > 0
      ? {
          reviewSignals: provenance.reviewSignals.map((item) => ({ ...item })),
        }
      : {}),
  };
}

function readProvenanceRecord(raw: unknown): DiscoveryProvenance | null {
  const obj = asPlainObject(raw);
  if (typeof obj.primarySource !== "string" || !obj.primarySource.trim()) {
    return null;
  }

  return {
    primarySource: obj.primarySource,
    primarySourceId:
      typeof obj.primarySourceId === "string" ? obj.primarySourceId : "",
    primaryQualifiedId:
      typeof obj.primaryQualifiedId === "string"
        ? obj.primaryQualifiedId
        : qualifyProviderSourceId(
            obj.primarySource,
            typeof obj.primarySourceId === "string" ? obj.primarySourceId : "",
          ),
    mergedSources: Array.isArray(obj.mergedSources)
      ? obj.mergedSources.filter((s): s is string => typeof s === "string")
      : [obj.primarySource],
    secondaryProviderIds: Array.isArray(obj.secondaryProviderIds)
      ? (obj.secondaryProviderIds as DiscoverySecondaryProviderId[])
      : [],
    emailCandidates: Array.isArray(obj.emailCandidates)
      ? (obj.emailCandidates as DiscoveryEmailCandidate[])
      : [],
    identityConflicts: Array.isArray(obj.identityConflicts)
      ? (obj.identityConflicts as DiscoveryIdentityConflict[])
      : [],
    reviewSignals: Array.isArray(obj.reviewSignals)
      ? (obj.reviewSignals as DiscoveryReviewSignal[])
      : [],
  };
}

export function mergeDiscoveryProvenanceObjects(
  existing: DiscoveryProvenance,
  incoming: DiscoveryProvenance,
): DiscoveryProvenance {
  const primaryQualifiedId =
    existing.primaryQualifiedId ??
    qualifyProviderSourceId(existing.primarySource, existing.primarySourceId);
  const incomingPrimaryQualifiedId =
    incoming.primaryQualifiedId ??
    qualifyProviderSourceId(incoming.primarySource, incoming.primarySourceId);

  const extraSecondaryFromIncomingPrimary: DiscoverySecondaryProviderId[] =
    incomingPrimaryQualifiedId &&
    incomingPrimaryQualifiedId !== primaryQualifiedId
      ? [
          {
            source: incoming.primarySource,
            sourceId: incoming.primarySourceId,
            qualifiedId: incomingPrimaryQualifiedId,
          },
        ]
      : [];

  return {
    primarySource: existing.primarySource,
    primarySourceId: existing.primarySourceId,
    ...(primaryQualifiedId ? { primaryQualifiedId } : {}),
    mergedSources: dedupeStrings([
      existing.primarySource,
      ...existing.mergedSources,
      ...incoming.mergedSources,
      incoming.primarySource,
    ]),
    secondaryProviderIds: mergeSecondaryProviderIds(
      existing.secondaryProviderIds,
      [...extraSecondaryFromIncomingPrimary, ...incoming.secondaryProviderIds],
      primaryQualifiedId,
    ),
    emailCandidates: mergeEmailCandidates(
      existing.emailCandidates,
      incoming.emailCandidates,
    ),
    identityConflicts: mergeIdentityConflicts(
      existing.identityConflicts,
      incoming.identityConflicts,
    ),
    reviewSignals: mergeReviewSignals(
      existing.reviewSignals,
      incoming.reviewSignals,
    ),
  };
}

function isMissingEnrichmentValue(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return true;
  if (Array.isArray(value) && value.length === 0) return true;
  return false;
}

/**
 * Merges incoming research/discovery `enrichmentData` into an existing lead's
 * `enrichmentData` JSON without overwriting existing metadata (`apolloId`,
 * `discoverySource`, `externalId`, `discoveryScript`, custom agent fields) or
 * email-verification evidence (`emailVerification`, `verification`, etc.).
 *
 * If an alternate `incomingEmailCandidate` differs from an already-persisted
 * lead email, it is recorded safely under `discoveryProvenance.emailCandidates`.
 */
export function mergeDiscoveryEnrichmentData(params: {
  existingEnrichmentData: unknown;
  incomingEnrichmentData: Record<string, unknown>;
  alternateEmailCandidate?: {
    email: string;
    source: string;
    sourceId?: string;
  } | null;
}): Record<string, unknown> {
  const existing = asPlainObject(params.existingEnrichmentData);
  const incoming = asPlainObject(params.incomingEnrichmentData);
  const merged: Record<string, unknown> = { ...existing };

  for (const [key, incomingVal] of Object.entries(incoming)) {
    if (key === "discoveryProvenance") continue;
    if (incomingVal === undefined || incomingVal === null) continue;

    // Never replace existing metadata or email-verification state.
    if (isMissingEnrichmentValue(merged[key])) {
      merged[key] = incomingVal;
    }
  }

  const existingProv = readProvenanceRecord(existing.discoveryProvenance);
  const incomingProv = readProvenanceRecord(incoming.discoveryProvenance);

  let combinedProv: DiscoveryProvenance | null = null;
  if (existingProv && incomingProv) {
    combinedProv = mergeDiscoveryProvenanceObjects(existingProv, incomingProv);
  } else if (existingProv) {
    combinedProv = existingProv;
  } else if (incomingProv) {
    combinedProv = incomingProv;
  }

  const altEmail = extractUsableEmailKey(params.alternateEmailCandidate?.email);
  if (altEmail && params.alternateEmailCandidate) {
    const fallbackPrimarySource =
      (typeof merged.discoverySource === "string" && merged.discoverySource) ||
      params.alternateEmailCandidate.source ||
      "unknown";
    const fallbackPrimarySourceId =
      (typeof merged.externalId === "string" && merged.externalId) || "";

    const baseProv: DiscoveryProvenance = combinedProv ?? {
      primarySource: fallbackPrimarySource,
      primarySourceId: fallbackPrimarySourceId,
      primaryQualifiedId: qualifyProviderSourceId(
        fallbackPrimarySource,
        fallbackPrimarySourceId,
      ),
      mergedSources: [fallbackPrimarySource],
      secondaryProviderIds: [],
      emailCandidates: [],
      identityConflicts: [],
      reviewSignals: [],
    };

    combinedProv = {
      ...baseProv,
      mergedSources: dedupeStrings([
        ...baseProv.mergedSources,
        params.alternateEmailCandidate.source,
      ]),
      emailCandidates: mergeEmailCandidates(baseProv.emailCandidates, [
        {
          email: altEmail,
          source: params.alternateEmailCandidate.source,
          sourceId: params.alternateEmailCandidate.sourceId,
          isPrimary: false,
        },
      ]),
    };
  }

  if (combinedProv) {
    merged.discoveryProvenance = serializeDiscoveryProvenance(combinedProv);
  }

  return merged;
}

export interface ExistingLeadEmailSnapshot {
  email?: string | null;
  emailStatus?: string | null;
  emailSource?: string | null;
  emailVerified?: boolean | null;
  emailValidationStatus?: string | null;
  emailVerifiedAddress?: string | null;
  emailVerifiedAt?: Date | string | null;
  emailVerificationProvider?: string | null;
}

/**
 * Determines whether a lead update may populate `email`, `emailStatus`, and
 * `emailSource` or must preserve existing email & verification evidence.
 *
 * When the lead already has an email (or any verification evidence), existing
 * email columns are never overwritten; any distinct incoming email is returned
 * as `alternateEmailToRecord` for `discoveryProvenance.emailCandidates`.
 */
export function buildLeadEmailUpdatePreservingVerification(params: {
  existingLead: ExistingLeadEmailSnapshot;
  incomingEmail?: string | null;
  incomingEmailStatus: string;
  incomingEmailSource?: string | null;
  incomingDiscoverySource?: string;
  incomingSourceId?: string;
}): {
  emailPatch: {
    email?: string;
    emailStatus?: string;
    emailSource?: string | null;
  };
  alternateEmailToRecord: {
    email: string;
    source: string;
    sourceId?: string;
  } | null;
} {
  const normalizedIncoming = extractUsableEmailKey(params.incomingEmail);
  if (!normalizedIncoming) {
    return { emailPatch: {}, alternateEmailToRecord: null };
  }

  const normalizedExisting = extractUsableEmailKey(params.existingLead.email);
  const hasExistingVerificationEvidence =
    Boolean(params.existingLead.emailVerified) ||
    Boolean(params.existingLead.emailVerifiedAddress) ||
    Boolean(params.existingLead.emailVerifiedAt) ||
    Boolean(params.existingLead.emailVerificationProvider) ||
    (typeof params.existingLead.emailValidationStatus === "string" &&
      params.existingLead.emailValidationStatus !== "UNKNOWN");

  if (normalizedExisting || hasExistingVerificationEvidence) {
    if (normalizedExisting && normalizedExisting === normalizedIncoming) {
      return { emailPatch: {}, alternateEmailToRecord: null };
    }

    return {
      emailPatch: {},
      alternateEmailToRecord: {
        email: normalizedIncoming,
        source:
          params.incomingDiscoverySource ??
          params.incomingEmailSource ??
          "discovery",
        ...(params.incomingSourceId ? { sourceId: params.incomingSourceId } : {}),
      },
    };
  }

  return {
    emailPatch: {
      email: normalizedIncoming,
      emailStatus: params.incomingEmailStatus,
      emailSource: params.incomingEmailSource ?? null,
    },
    alternateEmailToRecord: null,
  };
}

