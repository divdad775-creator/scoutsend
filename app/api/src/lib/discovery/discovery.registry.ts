import { Prisma } from "@prisma/client";
import { logger } from "../logger";
import { prisma } from "../prisma";
import {
  extractNormalizedPersonLinkedInKey,
  extractUsableEmailKey,
  normaliseProviderNamespace,
  qualifyCanonicalProspectId,
  qualifyProviderSourceId,
} from "./provenance";
import {
  isPaidDiscoveryProspect,
  rankDiscoveryProspects,
  selectRankedDiscoveryCandidates,
} from "./ranking";
import {
  extractDomainFromUrlOrEmail,
  estimateProspectContactableYield,
  type CostTier,
  type DiscoveryEmailCandidate,
  type DiscoveryIdentityConflict,
  type DiscoveryProvenance,
  type DiscoveryProvider,
  type DiscoveryProviderResult,
  type DiscoveryProspect,
  type DiscoveryQuery,
  type DiscoveryResult,
  type DiscoveryReviewSignal,
  type DiscoverySignalItem,
} from "./types";

// ─── Dependency Injection Interfaces ────────────────────────────────

export interface DiscoveryRunPersistence {
  recordRun(params: {
    campaignId: string;
    query: string;
    status: "COMPLETED" | "PARTIAL" | "FAILED";
    companiesFound: number;
    leadsFound: number;
    signalsFound: number;
    errorMessage?: string;
    metadata: Record<string, unknown>;
  }): Promise<void>;
}

export interface DiscoveryOrchestratorDeps {
  providers: DiscoveryProvider[];
  persistence?: DiscoveryRunPersistence;
  log?: Pick<typeof logger, "info" | "warn" | "error" | "debug">;
}

// ─── Default Prisma DiscoveryRun Persistence ────────────────────────

const defaultPersistence: DiscoveryRunPersistence = {
  async recordRun(params) {
    try {
      await prisma.discoveryRun.create({
        data: {
          sourceType: "SERPER_SEARCH",
          status: params.status,
          campaignId: params.campaignId,
          query: params.query.slice(0, 500),
          companiesFound: params.companiesFound,
          leadsFound: params.leadsFound,
          signalsFound: params.signalsFound,
          errorMessage: params.errorMessage ?? null,
          metadata: params.metadata as unknown as Prisma.InputJsonValue,
          startedAt: new Date(),
          completedAt: new Date(),
        },
      });
    } catch (err) {
      logger.warn(
        { err, campaignId: params.campaignId },
        "[discovery] Failed to record DiscoveryRun telemetry (non-fatal)",
      );
    }
  },
};

// ─── Registry State ─────────────────────────────────────────────────

const PROVIDERS: DiscoveryProvider[] = [];
let _initialised = false;

export function registerDiscoveryProvider(p: DiscoveryProvider): void {
  const existingIdx = PROVIDERS.findIndex((item) => item.name === p.name);
  if (existingIdx >= 0) {
    PROVIDERS[existingIdx] = p;
  } else {
    PROVIDERS.push(p);
  }
}

export function clearDiscoveryProviders(): void {
  PROVIDERS.length = 0;
  _initialised = false;
}

export function getRegisteredDiscoveryProviders(): readonly DiscoveryProvider[] {
  return PROVIDERS;
}

// ─── Stateful Cross-Source Deduplicator ─────────────────────────────

export type ProspectAcceptOutcome = "accepted" | "merged" | "rejected";

export interface ProspectBatchAcceptStats {
  accepted: DiscoveryProspect[];
  mergedCount: number;
  rejectedCount: number;
}

function hasCleanText(value?: string | null): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function hasUnmaskedText(value?: string | null): value is string {
  return hasCleanText(value) && !value.includes("*");
}

function cleanAlphaLower(value?: string | null): string {
  if (!hasUnmaskedText(value)) return "";
  return value.toLowerCase().replace(/[^a-z]/g, "");
}

/**
 * Detects whether two prospects that matched ONLY on a shared email address
 * clearly have contradicting full human names (e.g. "Alice Smith" vs "Bob Jones"
 * sharing `info@acme.com`). Allows missing names and single-letter initials.
 */
function arePersonNamesClearlyConflicting(
  a: DiscoveryProspect,
  b: DiscoveryProspect,
): boolean {
  const f1 = cleanAlphaLower(a.first_name);
  const l1 = cleanAlphaLower(a.last_name);
  const f2 = cleanAlphaLower(b.first_name);
  const l2 = cleanAlphaLower(b.last_name);

  if (!f1 || !l1 || !f2 || !l2) return false;

  const firstCompatible =
    f1 === f2 ||
    (f1.length === 1 && f2.startsWith(f1)) ||
    (f2.length === 1 && f1.startsWith(f2));

  const lastCompatible =
    l1 === l2 ||
    (l1.length === 1 && l2.startsWith(l1)) ||
    (l2.length === 1 && l1.startsWith(l2)) ||
    l1.includes(l2) ||
    l2.includes(l1);

  return !firstCompatible && !lastCompatible;
}

function ensureProvenance(prospect: DiscoveryProspect): DiscoveryProvenance {
  if (prospect._provenance) {
    return prospect._provenance;
  }

  const primarySource = prospect._source || "unknown";
  const primarySourceId = prospect._sourceId || prospect.id || "";
  const primaryQualifiedId = qualifyProviderSourceId(
    primarySource,
    primarySourceId,
  );
  const usableEmail = extractUsableEmailKey(prospect.email);

  const provenance: DiscoveryProvenance = {
    primarySource,
    primarySourceId,
    ...(primaryQualifiedId ? { primaryQualifiedId } : {}),
    mergedSources: [primarySource],
    secondaryProviderIds: [],
    emailCandidates: usableEmail
      ? [
          {
            email: usableEmail,
            source: primarySource,
            ...(primarySourceId ? { sourceId: primarySourceId } : {}),
            isPrimary: true,
          },
        ]
      : [],
    identityConflicts: [],
    reviewSignals: [],
  };

  prospect._provenance = provenance;
  return provenance;
}

function appendMergedSource(prov: DiscoveryProvenance, source?: string): void {
  const trimmed = source?.trim();
  if (!trimmed) return;
  if (!prov.mergedSources.includes(trimmed)) {
    prov.mergedSources.push(trimmed);
  }
}

function appendSecondaryProviderId(
  prov: DiscoveryProvenance,
  entry: {
    source: string;
    sourceId: string;
    qualifiedId: string;
    canonicalId?: string;
  },
): void {
  if (!entry.qualifiedId || entry.qualifiedId === prov.primaryQualifiedId) {
    return;
  }
  const exists = prov.secondaryProviderIds.some(
    (item) => item.qualifiedId === entry.qualifiedId,
  );
  if (!exists) {
    prov.secondaryProviderIds.push({
      source: entry.source,
      sourceId: entry.sourceId,
      qualifiedId: entry.qualifiedId,
      ...(entry.canonicalId ? { canonicalId: entry.canonicalId } : {}),
    });
  }
}

function appendEmailCandidate(
  prov: DiscoveryProvenance,
  candidate: DiscoveryEmailCandidate,
): void {
  const normalized = extractUsableEmailKey(candidate.email);
  if (!normalized) return;
  const source = candidate.source?.trim() || "unknown";
  const existing = prov.emailCandidates.find(
    (c) =>
      c.email === normalized &&
      c.source.toLowerCase() === source.toLowerCase(),
  );
  if (!existing) {
    prov.emailCandidates.push({
      email: normalized,
      source,
      ...(candidate.sourceId ? { sourceId: candidate.sourceId } : {}),
      ...(candidate.isPrimary !== undefined
        ? { isPrimary: candidate.isPrimary }
        : {}),
      ...(candidate.conflicted ? { conflicted: true } : {}),
    });
  } else {
    if (candidate.conflicted && candidate.isPrimary === false) {
      existing.isPrimary = false;
    } else if (candidate.isPrimary && !existing.isPrimary) {
      existing.isPrimary = true;
    }
    if (candidate.conflicted) existing.conflicted = true;
    if (!existing.sourceId && candidate.sourceId) {
      existing.sourceId = candidate.sourceId;
    }
  }
}

function appendIdentityConflict(
  prov: DiscoveryProvenance,
  conflict: DiscoveryIdentityConflict,
): void {
  const exists = prov.identityConflicts.some(
    (c) =>
      c.reason === conflict.reason &&
      c.matchedOn === conflict.matchedOn &&
      (c.existingValue ?? "") === (conflict.existingValue ?? "") &&
      (c.incomingValue ?? "") === (conflict.incomingValue ?? "") &&
      c.incomingSource === conflict.incomingSource &&
      c.incomingSourceId === conflict.incomingSourceId,
  );
  if (!exists) {
    prov.identityConflicts.push(conflict);
  }
}

function appendReviewSignal(
  prov: DiscoveryProvenance,
  signal: DiscoveryReviewSignal,
): void {
  const exists = prov.reviewSignals.some(
    (s) =>
      s.type === signal.type &&
      (s.relatedProspectId ?? "") === (signal.relatedProspectId ?? "") &&
      (s.relatedSource ?? "") === (signal.relatedSource ?? "") &&
      (s.relatedSourceId ?? "") === (signal.relatedSourceId ?? ""),
  );
  if (!exists) {
    prov.reviewSignals.push(signal);
  }
}

function mergeSignalLists(
  targetSignals: readonly DiscoverySignalItem[] | undefined,
  targetDefaultSource: string,
  incomingSignals: readonly DiscoverySignalItem[] | undefined,
  incomingDefaultSource: string,
): DiscoverySignalItem[] | undefined {
  const combined: DiscoverySignalItem[] = [];
  const indexByKey = new Map<string, number>();

  const ingest = (
    items: readonly DiscoverySignalItem[] | undefined,
    fallbackSource: string,
  ) => {
    if (!items) return;
    for (const item of items) {
      if (!item?.type || !item?.value) continue;
      const key = `${item.type.trim().toUpperCase()}|${item.value
        .trim()
        .toLowerCase()}`;
      const existingIdx = indexByKey.get(key);
      if (existingIdx === undefined) {
        indexByKey.set(key, combined.length);
        combined.push({
          ...item,
          source: item.source ?? fallbackSource,
        });
      } else {
        const prev = combined[existingIdx];
        if (item.confidence > prev.confidence) {
          prev.confidence = item.confidence;
        }
        if (!prev.explanation && item.explanation) {
          prev.explanation = item.explanation;
        }
        if (!prev.source && (item.source || fallbackSource)) {
          prev.source = item.source ?? fallbackSource;
        }
      }
    }
  };

  ingest(targetSignals, targetDefaultSource);
  ingest(incomingSignals, incomingDefaultSource);

  return combined.length > 0 ? combined : undefined;
}

export class ProspectDeduplicator {
  private readonly existingQualifiedIds = new Set<string>();
  private readonly existingLinkedInKeys = new Set<string>();
  private readonly existingEmails = new Set<string>();
  private readonly suppressedEmails = new Set<string>();
  private readonly suppressedDomains = new Set<string>();

  private readonly byQualifiedId = new Map<string, DiscoveryProspect>();
  private readonly byLinkedIn = new Map<string, DiscoveryProspect>();
  private readonly byEmail = new Map<string, DiscoveryProspect>();
  private readonly byNameDomain = new Map<string, DiscoveryProspect[]>();
  private readonly byNameCompany = new Map<string, DiscoveryProspect[]>();
  private readonly acceptedProspects: DiscoveryProspect[] = [];
  private mergedCount = 0;

  constructor(query?: DiscoveryQuery) {
    if (query?.existingExternalIds) {
      for (const rawExtId of query.existingExternalIds) {
        const trimmed = rawExtId.trim();
        if (!trimmed) continue;

        if (/^li:/i.test(trimmed)) {
          const slug = trimmed.slice(3).trim().toLowerCase();
          if (slug) {
            this.existingQualifiedIds.add(`li:${slug}`);
            this.existingLinkedInKeys.add(`linkedin.com/in/${slug}`);
          }
          continue;
        }

        const colonIdx = trimmed.indexOf(":");
        if (colonIdx > 0) {
          const ns = normaliseProviderNamespace(trimmed.slice(0, colonIdx));
          const suffix = trimmed.slice(colonIdx + 1).trim();
          if (suffix) {
            this.existingQualifiedIds.add(`${ns}:${suffix}`);
          }
          this.existingQualifiedIds.add(trimmed);
        } else {
          // Legacy unprefixed Lead.externalId values in the DB came exclusively
          // from Apollo before canonical prefixes were introduced. Scope them to
          // `apollo:` so they never collide with raw IDs from PDL or other providers.
          this.existingQualifiedIds.add(`apollo:${trimmed}`);
        }
      }
    }

    if (query?.existingEmails) {
      for (const email of query.existingEmails) {
        const norm = email.trim().toLowerCase();
        if (norm) this.existingEmails.add(norm);
      }
    }

    if (query?.suppressedEmails) {
      for (const email of query.suppressedEmails) {
        const norm = email.trim().toLowerCase();
        if (norm) this.suppressedEmails.add(norm);
      }
    }

    if (query?.suppressedDomains) {
      for (const domain of query.suppressedDomains) {
        const norm = domain.trim().toLowerCase();
        if (norm) this.suppressedDomains.add(norm);
      }
    }
  }

  getAcceptedProspects(): readonly DiscoveryProspect[] {
    return this.acceptedProspects;
  }

  getMergedCount(): number {
    return this.mergedCount;
  }

  accept(prospect: DiscoveryProspect): boolean {
    return this.acceptWithOutcome(prospect) === "accepted";
  }

  acceptWithOutcome(prospect: DiscoveryProspect): ProspectAcceptOutcome {
    const rawEmail = prospect.email?.trim().toLowerCase();
    if (rawEmail) {
      if (
        this.suppressedEmails.has(rawEmail) ||
        this.existingEmails.has(rawEmail)
      ) {
        return "rejected";
      }
      const emailDomain = rawEmail.split("@")[1]?.trim().toLowerCase();
      if (emailDomain && this.suppressedDomains.has(emailDomain)) {
        return "rejected";
      }
    }

    const resolvedDomain =
      prospect.organization?.primary_domain?.trim().toLowerCase() ||
      extractDomainFromUrlOrEmail(
        prospect.organization?.website_url,
        prospect.email,
      );

    if (resolvedDomain && this.suppressedDomains.has(resolvedDomain)) {
      return "rejected";
    }

    const canonicalKey = qualifyCanonicalProspectId(prospect);
    const providerSourceKey = qualifyProviderSourceId(
      prospect._source,
      prospect._sourceId,
    );
    const linkedInKey = extractNormalizedPersonLinkedInKey(
      prospect.linkedin_url,
      prospect.id,
    );
    const usableEmail = extractUsableEmailKey(prospect.email);

    if (
      (canonicalKey && this.existingQualifiedIds.has(canonicalKey)) ||
      (providerSourceKey && this.existingQualifiedIds.has(providerSourceKey)) ||
      (linkedInKey && this.existingLinkedInKeys.has(linkedInKey))
    ) {
      return "rejected";
    }

    const idMatch =
      (providerSourceKey
        ? this.byQualifiedId.get(providerSourceKey)
        : undefined) ??
      (canonicalKey ? this.byQualifiedId.get(canonicalKey) : undefined);
    const liMatch = linkedInKey ? this.byLinkedIn.get(linkedInKey) : undefined;
    const emailMatch = usableEmail ? this.byEmail.get(usableEmail) : undefined;

    const matchedTarget = idMatch ?? liMatch ?? emailMatch;
    if (matchedTarget) {
      const matchedOn: "qualified_id" | "linkedin_url" | "email" = idMatch
        ? "qualified_id"
        : liMatch
          ? "linkedin_url"
          : "email";

      const targetLinkedIn = extractNormalizedPersonLinkedInKey(
        matchedTarget.linkedin_url,
        matchedTarget.id,
      );

      // 1. Conflicting LinkedIn profiles: never merge two distinct LinkedIn slugs.
      if (targetLinkedIn && linkedInKey && targetLinkedIn !== linkedInKey) {
        const targetProv = ensureProvenance(matchedTarget);
        appendIdentityConflict(targetProv, {
          reason: "CONFLICTING_LINKEDIN_SLUGS",
          matchedOn,
          existingValue: targetLinkedIn,
          incomingValue: linkedInKey,
          incomingSource: prospect._source,
          incomingSourceId: prospect._sourceId,
          incomingCanonicalId: prospect.id,
        });
        appendReviewSignal(targetProv, {
          type: "CONFLICTING_IDENTITY",
          detail: `Matched on ${matchedOn} (${
            matchedOn === "email"
              ? usableEmail
              : providerSourceKey ?? canonicalKey
          }) while LinkedIn profiles conflict (${targetLinkedIn} vs ${linkedInKey})`,
          relatedProspectId: prospect.id,
          relatedSource: prospect._source,
          relatedSourceId: prospect._sourceId,
        });

        if (matchedOn === "qualified_id") {
          // Cannot persist a duplicate of the exact same provider ID; keep the
          // original record intact and record the contradiction for review.
          return "rejected";
        }

        // Matched only via shared/conflicted email across two distinct LinkedIn
        // profiles: accept the second person separately while demoting the
        // already-claimed email into provenance candidates.
        prospect.email = undefined;
        const incomingProv = ensureProvenance(prospect);
        appendIdentityConflict(incomingProv, {
          reason: "CONFLICTING_LINKEDIN_SLUGS",
          matchedOn: "email",
          existingValue: targetLinkedIn,
          incomingValue: linkedInKey,
          incomingSource: matchedTarget._source,
          incomingSourceId: matchedTarget._sourceId,
          incomingCanonicalId: matchedTarget.id,
        });
        appendReviewSignal(incomingProv, {
          type: "CONFLICTING_IDENTITY",
          detail: `Shared email ${usableEmail} is already claimed by ${matchedTarget.id} (${targetLinkedIn})`,
          relatedProspectId: matchedTarget.id,
          relatedSource: matchedTarget._source,
          relatedSourceId: matchedTarget._sourceId,
        });
        if (usableEmail) {
          appendEmailCandidate(incomingProv, {
            email: usableEmail,
            source: prospect._source,
            sourceId: prospect._sourceId,
            isPrimary: false,
            conflicted: true,
          });
        }

        return this.acceptDistinctProspect(prospect, resolvedDomain);
      }

      // 2. Email-only match with clearly contradicting person names (e.g. shared role inbox).
      if (
        matchedOn === "email" &&
        arePersonNamesClearlyConflicting(matchedTarget, prospect)
      ) {
        const existingName = `${matchedTarget.first_name ?? ""} ${
          matchedTarget.last_name ?? ""
        }`.trim();
        const incomingName = `${prospect.first_name ?? ""} ${
          prospect.last_name ?? ""
        }`.trim();

        const targetProv = ensureProvenance(matchedTarget);
        appendIdentityConflict(targetProv, {
          reason: "CONFLICTING_PERSON_NAMES_ON_SHARED_EMAIL",
          matchedOn: "email",
          existingValue: existingName,
          incomingValue: incomingName,
          incomingSource: prospect._source,
          incomingSourceId: prospect._sourceId,
          incomingCanonicalId: prospect.id,
        });
        appendReviewSignal(targetProv, {
          type: "CONFLICTING_IDENTITY",
          detail: `Shared email ${usableEmail} appeared on distinct person "${incomingName}"`,
          relatedProspectId: prospect.id,
          relatedSource: prospect._source,
          relatedSourceId: prospect._sourceId,
        });

        prospect.email = undefined;
        const incomingProv = ensureProvenance(prospect);
        appendIdentityConflict(incomingProv, {
          reason: "CONFLICTING_PERSON_NAMES_ON_SHARED_EMAIL",
          matchedOn: "email",
          existingValue: existingName,
          incomingValue: incomingName,
          incomingSource: matchedTarget._source,
          incomingSourceId: matchedTarget._sourceId,
          incomingCanonicalId: matchedTarget.id,
        });
        appendReviewSignal(incomingProv, {
          type: "CONFLICTING_IDENTITY",
          detail: `Shared email ${usableEmail} is already claimed by "${existingName}" (${matchedTarget.id})`,
          relatedProspectId: matchedTarget.id,
          relatedSource: matchedTarget._source,
          relatedSourceId: matchedTarget._sourceId,
        });
        if (usableEmail) {
          appendEmailCandidate(incomingProv, {
            email: usableEmail,
            source: prospect._source,
            sourceId: prospect._sourceId,
            isPrimary: false,
            conflicted: true,
          });
        }

        return this.acceptDistinctProspect(prospect, resolvedDomain);
      }

      this.mergeIntoExisting(
        matchedTarget,
        prospect,
        matchedOn,
        emailMatch && emailMatch !== matchedTarget ? emailMatch : undefined,
      );
      this.mergedCount++;
      return "merged";
    }

    return this.acceptDistinctProspect(prospect, resolvedDomain);
  }

  acceptBatch(prospects: DiscoveryProspect[]): DiscoveryProspect[] {
    return this.acceptBatchWithStats(prospects).accepted;
  }

  acceptBatchWithStats(
    prospects: DiscoveryProspect[],
  ): ProspectBatchAcceptStats {
    const accepted: DiscoveryProspect[] = [];
    let mergedCount = 0;
    let rejectedCount = 0;

    for (const prospect of prospects) {
      const outcome = this.acceptWithOutcome(prospect);
      if (outcome === "accepted") {
        accepted.push(prospect);
      } else if (outcome === "merged") {
        mergedCount++;
      } else {
        rejectedCount++;
      }
    }

    return { accepted, mergedCount, rejectedCount };
  }

  private acceptDistinctProspect(
    prospect: DiscoveryProspect,
    resolvedDomain?: string,
  ): "accepted" {
    const prov = ensureProvenance(prospect);
    const usableEmail = extractUsableEmailKey(prospect.email);
    if (usableEmail) {
      prospect.email = usableEmail;
      appendEmailCandidate(prov, {
        email: usableEmail,
        source: prospect._source,
        sourceId: prospect._sourceId,
        isPrimary: true,
      });
    } else if (prospect.email) {
      // Clear masked/placeholder email strings so they are not treated as contactable.
      prospect.email = undefined;
    }

    this.indexProspectIdentities(prospect);
    this.recordNameScopeReviewSignals(prospect, resolvedDomain);
    this.acceptedProspects.push(prospect);

    return "accepted";
  }

  private mergeIntoExisting(
    target: DiscoveryProspect,
    incoming: DiscoveryProspect,
    matchedOn: "qualified_id" | "linkedin_url" | "email",
    emailClaimedByOther?: DiscoveryProspect,
  ): void {
    const targetProv = ensureProvenance(target);
    appendMergedSource(targetProv, incoming._source);

    const targetPrimaryQual =
      targetProv.primaryQualifiedId ??
      qualifyProviderSourceId(target._source, target._sourceId);
    const incomingQual = qualifyProviderSourceId(
      incoming._source,
      incoming._sourceId,
    );

    if (
      targetPrimaryQual &&
      incomingQual &&
      targetPrimaryQual !== incomingQual &&
      normaliseProviderNamespace(target._source) ===
        normaliseProviderNamespace(incoming._source)
    ) {
      appendIdentityConflict(targetProv, {
        reason: "CONFLICTING_SAME_PROVIDER_IDS",
        matchedOn,
        existingValue: targetPrimaryQual,
        incomingValue: incomingQual,
        incomingSource: incoming._source,
        incomingSourceId: incoming._sourceId,
        incomingCanonicalId: incoming.id,
      });
      appendReviewSignal(targetProv, {
        type: "CONFLICTING_IDENTITY",
        detail: `Same provider returned multiple IDs (${targetPrimaryQual} vs ${incomingQual}) for ${matchedOn}`,
        relatedProspectId: incoming.id,
        relatedSource: incoming._source,
        relatedSourceId: incoming._sourceId,
      });
    }

    if (incomingQual && incomingQual !== targetPrimaryQual) {
      appendSecondaryProviderId(targetProv, {
        source: incoming._source,
        sourceId: incoming._sourceId,
        qualifiedId: incomingQual,
        canonicalId: incoming.id,
      });
    }

    if (incoming._provenance) {
      for (const src of incoming._provenance.mergedSources) {
        appendMergedSource(targetProv, src);
      }
      for (const sec of incoming._provenance.secondaryProviderIds) {
        appendSecondaryProviderId(targetProv, sec);
      }
    }

    const targetEmail = extractUsableEmailKey(target.email);
    const incomingEmail = extractUsableEmailKey(incoming.email);

    if (incomingEmail) {
      if (emailClaimedByOther && emailClaimedByOther !== target) {
        appendIdentityConflict(targetProv, {
          reason: "CONFLICTING_LINKEDIN_SLUGS",
          matchedOn: "email",
          existingValue: emailClaimedByOther.id,
          incomingValue: incomingEmail,
          incomingSource: incoming._source,
          incomingSourceId: incoming._sourceId,
          incomingCanonicalId: incoming.id,
        });
        appendEmailCandidate(targetProv, {
          email: incomingEmail,
          source: incoming._source,
          sourceId: incoming._sourceId,
          isPrimary: false,
          conflicted: true,
        });
      } else if (!targetEmail) {
        target.email = incomingEmail;
        appendEmailCandidate(targetProv, {
          email: incomingEmail,
          source: incoming._source,
          sourceId: incoming._sourceId,
          isPrimary: true,
        });
      } else {
        appendEmailCandidate(targetProv, {
          email: incomingEmail,
          source: incoming._source,
          sourceId: incoming._sourceId,
          isPrimary: incomingEmail === targetEmail,
        });
        if (incomingEmail !== targetEmail) {
          appendIdentityConflict(targetProv, {
            reason: "MULTIPLE_EMAILS_FOR_PROSPECT",
            matchedOn,
            existingValue: targetEmail,
            incomingValue: incomingEmail,
            incomingSource: incoming._source,
            incomingSourceId: incoming._sourceId,
            incomingCanonicalId: incoming.id,
          });
        }
      }
    }

    if (incoming._provenance?.emailCandidates) {
      for (const candidate of incoming._provenance.emailCandidates) {
        appendEmailCandidate(targetProv, {
          ...candidate,
          isPrimary: false,
        });
      }
    }

    // Fill missing identity and organization fields without overwriting clean existing data.
    if (!hasCleanText(target.first_name) && hasCleanText(incoming.first_name)) {
      target.first_name = incoming.first_name.trim();
    }
    if (
      !hasUnmaskedText(target.last_name) &&
      hasUnmaskedText(incoming.last_name)
    ) {
      target.last_name = incoming.last_name.trim();
    }
    if (!hasCleanText(target.title) && hasCleanText(incoming.title)) {
      target.title = incoming.title.trim();
    }
    if (
      !hasCleanText(target.linkedin_url) &&
      hasCleanText(incoming.linkedin_url)
    ) {
      target.linkedin_url = incoming.linkedin_url.trim();
    }

    if (incoming.organization) {
      target.organization = target.organization ?? {};
      if (
        !hasCleanText(target.organization.name) &&
        hasCleanText(incoming.organization.name)
      ) {
        target.organization.name = incoming.organization.name.trim();
      }
      if (
        !hasCleanText(target.organization.website_url) &&
        hasCleanText(incoming.organization.website_url)
      ) {
        target.organization.website_url =
          incoming.organization.website_url.trim();
      }
      if (
        !hasCleanText(target.organization.primary_domain) &&
        hasCleanText(incoming.organization.primary_domain)
      ) {
        target.organization.primary_domain =
          incoming.organization.primary_domain.trim().toLowerCase();
      }
    }

    if (
      target.organization &&
      !hasCleanText(target.organization.primary_domain)
    ) {
      const derivedDomain = extractDomainFromUrlOrEmail(
        target.organization.website_url,
        target.email,
      );
      if (derivedDomain) {
        target.organization.primary_domain = derivedDomain;
      }
    }

    if (
      typeof incoming._confidence === "number" &&
      Number.isFinite(incoming._confidence)
    ) {
      target._confidence =
        typeof target._confidence === "number" &&
        Number.isFinite(target._confidence)
          ? Math.max(target._confidence, incoming._confidence)
          : incoming._confidence;
    }

    target._signals = mergeSignalLists(
      target._signals,
      target._source,
      incoming._signals,
      incoming._source,
    );

    // Index newly discovered secondary identifiers onto `target` so subsequent
    // providers also link to the merged prospect.
    this.indexProspectIdentities(target);
    if (incomingQual && !this.byQualifiedId.has(incomingQual)) {
      this.byQualifiedId.set(incomingQual, target);
    }
    const incomingCanonical = qualifyCanonicalProspectId(incoming);
    if (incomingCanonical && !this.byQualifiedId.has(incomingCanonical)) {
      this.byQualifiedId.set(incomingCanonical, target);
    }
    if (
      incomingEmail &&
      (!emailClaimedByOther || emailClaimedByOther === target) &&
      !this.byEmail.has(incomingEmail)
    ) {
      this.byEmail.set(incomingEmail, target);
    }

    const updatedDomain =
      target.organization?.primary_domain?.trim().toLowerCase() ||
      extractDomainFromUrlOrEmail(
        target.organization?.website_url,
        target.email,
      );
    this.recordNameScopeReviewSignals(target, updatedDomain);
  }

  private indexProspectIdentities(prospect: DiscoveryProspect): void {
    const canonicalKey = qualifyCanonicalProspectId(prospect);
    if (canonicalKey && !this.byQualifiedId.has(canonicalKey)) {
      this.byQualifiedId.set(canonicalKey, prospect);
    }

    const providerSourceKey = qualifyProviderSourceId(
      prospect._source,
      prospect._sourceId,
    );
    if (providerSourceKey && !this.byQualifiedId.has(providerSourceKey)) {
      this.byQualifiedId.set(providerSourceKey, prospect);
    }

    const linkedInKey = extractNormalizedPersonLinkedInKey(
      prospect.linkedin_url,
      prospect.id,
    );
    if (linkedInKey && !this.byLinkedIn.has(linkedInKey)) {
      this.byLinkedIn.set(linkedInKey, prospect);
    }

    const usableEmail = extractUsableEmailKey(prospect.email);
    if (usableEmail && !this.byEmail.has(usableEmail)) {
      this.byEmail.set(usableEmail, prospect);
    }
  }

  private recordNameScopeReviewSignals(
    prospect: DiscoveryProspect,
    resolvedDomain?: string,
  ): void {
    const nameDomainKey = makeNameDomainKey(prospect, resolvedDomain);
    if (nameDomainKey) {
      const peers = this.byNameDomain.get(nameDomainKey) ?? [];
      for (const peer of peers) {
        if (peer === prospect) continue;
        const fullName = `${prospect.first_name ?? ""} ${
          prospect.last_name ?? ""
        }`.trim();
        const domainLabel = nameDomainKey.split("|")[2] ?? "";

        appendReviewSignal(ensureProvenance(prospect), {
          type: "SAME_NAME_AT_DOMAIN",
          detail: `Another distinct prospect named "${fullName}" was discovered at domain ${domainLabel}`,
          relatedProspectId: peer.id,
          relatedSource: peer._source,
          relatedSourceId: peer._sourceId,
        });
        appendReviewSignal(ensureProvenance(peer), {
          type: "SAME_NAME_AT_DOMAIN",
          detail: `Another distinct prospect named "${fullName}" was discovered at domain ${domainLabel}`,
          relatedProspectId: prospect.id,
          relatedSource: prospect._source,
          relatedSourceId: prospect._sourceId,
        });
      }
      if (!peers.includes(prospect)) {
        peers.push(prospect);
        this.byNameDomain.set(nameDomainKey, peers);
      }
    }

    const nameCompanyKey = makeNameCompanyKey(prospect);
    if (nameCompanyKey) {
      const peers = this.byNameCompany.get(nameCompanyKey) ?? [];
      for (const peer of peers) {
        if (peer === prospect) continue;
        const fullName = `${prospect.first_name ?? ""} ${
          prospect.last_name ?? ""
        }`.trim();
        const companyLabel =
          prospect.organization?.name ?? peer.organization?.name ?? "company";

        appendReviewSignal(ensureProvenance(prospect), {
          type: "SAME_NAME_AT_COMPANY",
          detail: `Another distinct prospect named "${fullName}" was discovered at ${companyLabel}`,
          relatedProspectId: peer.id,
          relatedSource: peer._source,
          relatedSourceId: peer._sourceId,
        });
        appendReviewSignal(ensureProvenance(peer), {
          type: "SAME_NAME_AT_COMPANY",
          detail: `Another distinct prospect named "${fullName}" was discovered at ${companyLabel}`,
          relatedProspectId: prospect.id,
          relatedSource: prospect._source,
          relatedSourceId: prospect._sourceId,
        });
      }
      if (!peers.includes(prospect)) {
        peers.push(prospect);
        this.byNameCompany.set(nameCompanyKey, peers);
      }
    }
  }
}

function makeNameDomainKey(
  p: DiscoveryProspect,
  resolvedDomain?: string,
): string | undefined {
  if (!hasUnmaskedText(p.first_name) || !hasUnmaskedText(p.last_name)) {
    return undefined;
  }
  const first = p.first_name.toLowerCase().trim();
  const last = p.last_name.toLowerCase().trim();
  const domain =
    resolvedDomain ?? p.organization?.primary_domain?.toLowerCase().trim();

  if (!first || !last || !domain) return undefined;
  return `${first}|${last}|${domain}`;
}

function makeNameCompanyKey(p: DiscoveryProspect): string | undefined {
  if (!hasUnmaskedText(p.first_name) || !hasUnmaskedText(p.last_name)) {
    return undefined;
  }
  const first = p.first_name.toLowerCase().trim();
  const last = p.last_name.toLowerCase().trim();
  const company = p.organization?.name
    ?.toLowerCase()
    .replace(/\b(inc|llc|ltd|corp|corporation|co|company)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();

  if (!first || !last || !company) return undefined;
  return `${first}|${last}|${company}`;
}

export function deduplicateProspects(
  providerResults: DiscoveryProviderResult[],
  query?: DiscoveryQuery,
): DiscoveryProspect[] {
  const deduplicator = new ProspectDeduplicator(query);
  const unique: DiscoveryProspect[] = [];

  for (const result of providerResults) {
    unique.push(...deduplicator.acceptBatch(result.prospects));
  }

  return unique;
}

// ─── Core Staged Discovery Orchestrator (DI-Testable) ───────────────

export async function _runStagedDiscoveryCore(
  query: DiscoveryQuery,
  deps: DiscoveryOrchestratorDeps,
): Promise<DiscoveryResult> {
  const log = deps.log ?? logger;
  const providers = deps.providers;
  const persistence = deps.persistence;

  if (providers.length === 0) {
    throw new Error(
      "[discovery] No discovery providers registered. " +
        "Register at least one provider before calling runDiscovery().",
    );
  }

  const deduplicator = new ProspectDeduplicator(query);
  const uniqueProspects: DiscoveryProspect[] = [];
  const providerResults: DiscoveryProviderResult[] = [];
  const failedProviders: string[] = [];
  const skippedProviders: string[] = [];

  let earlyStopped = false;
  let totalEstimatedCostCents = 0;
  let totalCreditsUsed = 0;
  let succeededProvidersCount = 0;
  let availableProvidersCount = 0;

  const oversampleMultiplier =
    typeof query.oversampleMultiplier === "number" &&
    Number.isFinite(query.oversampleMultiplier) &&
    query.oversampleMultiplier > 1
      ? query.oversampleMultiplier
      : 1;
  const targetPoolSize = Math.ceil(query.limit * oversampleMultiplier);
  const contactabilityEvaluator =
    query.assessContactabilityYield ?? estimateProspectContactableYield;

  // Partition providers into Stage 1 (Tier 0/1 cheap sources) and Stage 2 (Tier 2/3 gap-fill sources).
  // Note: if a custom provider omits `tier`, it defaults to Stage 1 (tier 1).
  const stage1Providers = providers.filter((p) => (p.tier ?? 1) <= 1);
  const stage2Providers = [...providers.filter((p) => (p.tier ?? 1) >= 2)].sort(
    (a, b) =>
      (a.estimatedCostPerProspectCents ?? 0) -
      (b.estimatedCostPerProspectCents ?? 0),
  );

  // ── STAGE 1: Low-Cost Public & Connected Discovery (Parallel) ─────
  const availableStage1: DiscoveryProvider[] = [];
  for (const provider of stage1Providers) {
    const ok = await provider.isAvailable(query);
    if (!ok) {
      skippedProviders.push(provider.name);
      providerResults.push({
        provider: provider.name,
        tier: provider.tier ?? 1,
        status: "unavailable",
        prospects: [],
        uniqueAdded: 0,
        creditsUsed: 0,
        estimatedCostCents: 0,
        durationMs: 0,
      });
      log.info(
        { provider: provider.name },
        "[discovery] Stage 1 provider skipped — not available",
      );
    } else {
      availableProvidersCount++;
      availableStage1.push(provider);
    }
  }

  if (availableStage1.length > 0) {
    const stage1Query: DiscoveryQuery =
      targetPoolSize !== query.limit
        ? { ...query, limit: targetPoolSize }
        : query;
    const settledStage1 = await Promise.allSettled(
      availableStage1.map(async (provider) => {
        const t0 = Date.now();
        try {
          const result = await provider.search(stage1Query);
          const durationMs = Date.now() - t0;
          return { provider, result, durationMs };
        } catch (err) {
          const durationMs = Date.now() - t0;
          const message = err instanceof Error ? err.message : String(err);
          log.error(
            { provider: provider.name, durationMs, err: message },
            "[discovery] Stage 1 provider search FAILED — not treated as zero results",
          );
          throw Object.assign(
            err instanceof Error ? err : new Error(message),
            { _durationMs: durationMs },
          );
        }
      }),
    );

    for (let i = 0; i < settledStage1.length; i++) {
      const outcome = settledStage1[i];
      const provider = availableStage1[i];

      if (outcome.status === "fulfilled") {
        succeededProvidersCount++;
        const { result, durationMs } = outcome.value;
        const { accepted, mergedCount } = deduplicator.acceptBatchWithStats(
          result.prospects,
        );
        uniqueProspects.push(...accepted);

        const cost = result.estimatedCostCents ?? 0;
        const credits = result.creditsUsed ?? 0;
        totalEstimatedCostCents += cost;
        totalCreditsUsed += credits;

        const enrichedResult: DiscoveryProviderResult = {
          ...result,
          provider: provider.name,
          tier: provider.tier ?? 1,
          status: result.prospects.length > 0 ? "ok" : "empty",
          uniqueAdded: accepted.length,
          mergedExisting: mergedCount,
          creditsUsed: credits,
          estimatedCostCents: cost,
          durationMs,
        };
        providerResults.push(enrichedResult);

        log.info(
          {
            provider: provider.name,
            rawCount: result.prospects.length,
            uniqueAdded: accepted.length,
            mergedExisting: mergedCount,
            poolSize: uniqueProspects.length,
            targetLimit: query.limit,
            durationMs,
          },
          "[discovery] Stage 1 provider complete",
        );
      } else {
        const err = outcome.reason;
        const message = err instanceof Error ? err.message : String(err);
        const durationMs =
          typeof (err as { _durationMs?: number })?._durationMs === "number"
            ? (err as { _durationMs: number })._durationMs
            : 0;

        failedProviders.push(provider.name);
        providerResults.push({
          provider: provider.name,
          tier: provider.tier ?? 1,
          status: "failed",
          prospects: [],
          uniqueAdded: 0,
          creditsUsed: 0,
          estimatedCostCents: 0,
          durationMs,
          error: message,
        });
      }
    }
  }

  // ── STAGE 2: Paid / People-DB Gap-Fill (Sequential, Shortfall-Capped) ──
  const hasBudgetLimit =
    query.enrichmentBudgetCents != null && query.enrichmentBudgetCents > 0;
  const explicitMaxCandidates =
    typeof query.maxCandidates === "number" &&
    Number.isFinite(query.maxCandidates) &&
    query.maxCandidates > 0
      ? Math.ceil(query.maxCandidates)
      : undefined;
  const paidProviderNames = new Set(
    providers
      .filter(
        (p) => (p.tier ?? 1) >= 2 || (p.estimatedCostPerProspectCents ?? 0) > 0,
      )
      .map((p) => p.name),
  );
  let paidStage2NetNewCount = 0;

  for (const provider of stage2Providers) {
    const windowCap =
      explicitMaxCandidates ?? targetPoolSize + paidStage2NetNewCount;
    const candidateWindow =
      uniqueProspects.length > windowCap
        ? rankDiscoveryProspects(uniqueProspects, {
            contactabilityEvaluator,
            paidProviderNames,
            maxPerCompanySoftCap: query.maxPerCompanySoftCap,
          }).slice(0, windowCap)
        : uniqueProspects;

    const currentContactabilityYield = candidateWindow.reduce(
      (sum, p) => sum + contactabilityEvaluator(p),
      0,
    );
    const desiredPoolCount = Math.min(
      targetPoolSize,
      explicitMaxCandidates ?? targetPoolSize,
    );
    const rawShortfall = Math.max(0, desiredPoolCount - candidateWindow.length);
    const yieldGap =
      typeof query.targetContactableYield === "number" &&
      query.targetContactableYield > 0
        ? Math.max(0, query.targetContactableYield - currentContactabilityYield)
        : 0;

    let contactabilityShortfall = 0;
    if (yieldGap > 0) {
      if (
        explicitMaxCandidates !== undefined &&
        candidateWindow.length >= explicitMaxCandidates
      ) {
        // Under an explicit hard `maxCandidates` cap, each net-new Stage 2
        // prospect displaces a lower-ranked non-paid candidate in the window,
        // so net yield gain per record is `(expectedPaidYield - avgDisplacedYield)`.
        const replaceable = candidateWindow.filter(
          (p) => !isPaidDiscoveryProspect(p, paidProviderNames),
        );
        const avgDisplacedYield =
          replaceable.length > 0
            ? replaceable.reduce(
                (sum, p) => sum + contactabilityEvaluator(p),
                0,
              ) / replaceable.length
            : 0;
        const netMarginalYield = Math.max(0.25, 0.95 - avgDisplacedYield);
        contactabilityShortfall = Math.min(
          explicitMaxCandidates,
          Math.ceil(yieldGap / netMarginalYield),
        );
      } else {
        contactabilityShortfall = Math.ceil(yieldGap);
      }
    }
    const shortfall = Math.max(rawShortfall, contactabilityShortfall);

    // Early stop: Stage 1 (or earlier Stage 2 provider) satisfied both the pool target
    // and any required contactability-yield target!
    if (shortfall <= 0) {
      earlyStopped = true;
      skippedProviders.push(provider.name);
      providerResults.push({
        provider: provider.name,
        tier: provider.tier ?? 3,
        status: "skipped_early_stop",
        prospects: [],
        uniqueAdded: 0,
        creditsUsed: 0,
        estimatedCostCents: 0,
        durationMs: 0,
      });
      log.info(
        {
          provider: provider.name,
          poolSize: uniqueProspects.length,
          targetPoolSize,
          currentContactabilityYield: Number(currentContactabilityYield.toFixed(2)),
          targetContactableYield: query.targetContactableYield ?? null,
        },
        "[discovery] Skipping paid/gap-fill provider — candidate pool and contactable yield meet target",
      );
      continue;
    }

    const available = await provider.isAvailable(query);
    if (!available) {
      skippedProviders.push(provider.name);
      providerResults.push({
        provider: provider.name,
        tier: provider.tier ?? 3,
        status: "unavailable",
        prospects: [],
        uniqueAdded: 0,
        creditsUsed: 0,
        estimatedCostCents: 0,
        durationMs: 0,
      });
      log.info(
        { provider: provider.name },
        "[discovery] Stage 2 provider skipped — not available or capability quarantined",
      );
      continue;
    }

    availableProvidersCount++;

    // Enforce campaign budget cap before calling credit-consuming discovery sources
    const unitCostCents = provider.estimatedCostPerProspectCents ?? 0;
    let effectiveLimit = shortfall;

    if (hasBudgetLimit && unitCostCents > 0) {
      const remainingBudgetCents = Math.max(
        0,
        query.enrichmentBudgetCents! - totalEstimatedCostCents,
      );
      const maxAffordable = Math.floor(remainingBudgetCents / unitCostCents);

      if (maxAffordable <= 0) {
        skippedProviders.push(provider.name);
        providerResults.push({
          provider: provider.name,
          tier: provider.tier ?? 3,
          status: "skipped_budget",
          prospects: [],
          uniqueAdded: 0,
          creditsUsed: 0,
          estimatedCostCents: 0,
          durationMs: 0,
        });
        log.info(
          {
            provider: provider.name,
            remainingBudgetCents,
            unitCostCents,
          },
          "[discovery] Stage 2 provider skipped — insufficient campaign budget",
        );
        continue;
      }

      effectiveLimit = Math.min(shortfall, maxAffordable);
    }

    const t0 = Date.now();
    try {
      const result = await provider.search({
        ...query,
        limit: effectiveLimit,
      });
      const durationMs = Date.now() - t0;
      succeededProvidersCount++;

      const { accepted, mergedCount } = deduplicator.acceptBatchWithStats(
        result.prospects,
      );
      uniqueProspects.push(...accepted);
      if (paidProviderNames.has(provider.name)) {
        paidStage2NetNewCount += accepted.length;
      }

      const credits =
        result.creditsUsed ??
        (unitCostCents > 0 ? result.prospects.length : 0);
      const cost =
        result.estimatedCostCents ?? credits * unitCostCents;
      totalCreditsUsed += credits;
      totalEstimatedCostCents += cost;

      providerResults.push({
        ...result,
        provider: provider.name,
        tier: provider.tier ?? 3,
        status: result.prospects.length > 0 ? "ok" : "empty",
        uniqueAdded: accepted.length,
        mergedExisting: mergedCount,
        creditsUsed: credits,
        estimatedCostCents: cost,
        durationMs,
      });

      log.info(
        {
          provider: provider.name,
          requestedShortfall: effectiveLimit,
          rawCount: result.prospects.length,
          uniqueAdded: accepted.length,
          mergedExisting: mergedCount,
          poolSize: uniqueProspects.length,
          costCents: cost,
          durationMs,
        },
        "[discovery] Stage 2 gap-fill provider complete",
      );
    } catch (err) {
      const durationMs = Date.now() - t0;
      const message = err instanceof Error ? err.message : String(err);
      failedProviders.push(provider.name);
      providerResults.push({
        provider: provider.name,
        tier: provider.tier ?? 3,
        status: "failed",
        prospects: [],
        uniqueAdded: 0,
        creditsUsed: 0,
        estimatedCostCents: 0,
        durationMs,
        error: message,
      });
      log.error(
        { provider: provider.name, durationMs, err: message },
        "[discovery] Stage 2 provider search FAILED — not treated as zero results",
      );
    }
  }

  // ── Outcome Validation & Telemetry ─────────────────────────────────
  const querySummary = `ICP: ${query.icpDescription.slice(0, 120)} | Industry: ${
    query.targetIndustry ?? "any"
  } | Region: ${query.targetRegion ?? "any"}`;

  if (availableProvidersCount === 0 && succeededProvidersCount === 0) {
    const errorMsg =
      "[discovery] No discovery providers are available. " +
      "Configure at least one active discovery API key (SERPER_API_KEY, APOLLO_API_KEY(S), or PDL_API_KEY) " +
      "to enable lead discovery.";

    if (query.campaignId && persistence) {
      await persistence.recordRun({
        campaignId: query.campaignId,
        query: querySummary,
        status: "FAILED",
        companiesFound: 0,
        leadsFound: 0,
        signalsFound: 0,
        errorMessage: errorMsg,
        metadata: {
          providerResults,
          failedProviders,
          skippedProviders,
          earlyStopped,
          totalEstimatedCostCents,
          totalCreditsUsed,
        },
      });
    }

    throw new Error(errorMsg);
  }

  if (succeededProvidersCount === 0) {
    const errorMsg =
      `[discovery] All attempted discovery providers failed: [${failedProviders.join(", ")}]. ` +
      "Cannot proceed — this is NOT a zero-results search. " +
      "Check provider API keys, plan entitlements, rate limits, and network connectivity.";

    if (query.campaignId && persistence) {
      await persistence.recordRun({
        campaignId: query.campaignId,
        query: querySummary,
        status: "FAILED",
        companiesFound: 0,
        leadsFound: 0,
        signalsFound: 0,
        errorMessage: errorMsg,
        metadata: {
          providerResults,
          failedProviders,
          skippedProviders,
          earlyStopped,
          totalEstimatedCostCents,
          totalCreditsUsed,
        },
      });
    }

    throw new Error(errorMsg);
  }

  // Rank all unified candidates deterministically and apply the deliberate
  // aggregate candidate limit while guaranteeing paid Stage 2 retention.
  const selection = selectRankedDiscoveryCandidates(uniqueProspects, {
    limit: query.limit,
    oversampleMultiplier,
    maxCandidates: query.maxCandidates,
    maxPerCompanySoftCap: query.maxPerCompanySoftCap,
    targetContactableYield: query.targetContactableYield,
    contactabilityEvaluator,
    paidProviderNames,
    paidNetNewCount: paidStage2NetNewCount,
  });
  const returnedProspects = selection.selected;
  const totalUniqueDiscovered = selection.rankedAll.length;
  const droppedByCandidateLimit = selection.droppedCount;
  const estimatedContactableYield = Number(
    returnedProspects.reduce((sum, p) => sum + contactabilityEvaluator(p), 0).toFixed(2),
  );
  const overallStatus: DiscoveryResult["status"] =
    failedProviders.length > 0
      ? "PARTIAL"
      : returnedProspects.length > 0
        ? "COMPLETED"
        : "EMPTY";

  const uniqueCompanies = new Set(
    returnedProspects
      .map(
        (p) =>
          p.organization?.primary_domain?.toLowerCase() ||
          p.organization?.name?.toLowerCase(),
      )
      .filter(Boolean),
  );
  const signalsFound = returnedProspects.reduce(
    (sum, p) => sum + (p._signals?.length ?? 0),
    0,
  );

  if (query.campaignId && persistence) {
    await persistence.recordRun({
      campaignId: query.campaignId,
      query: querySummary,
      status: overallStatus === "EMPTY" ? "COMPLETED" : overallStatus,
      companiesFound: uniqueCompanies.size,
      leadsFound: returnedProspects.length,
      signalsFound,
      ...(failedProviders.length > 0
        ? {
            errorMessage: `Partial discovery — failed providers: ${failedProviders.join(", ")}`,
          }
        : {}),
      metadata: {
        overallStatus,
        earlyStopped,
        totalEstimatedCostCents,
        totalCreditsUsed,
        estimatedContactableYield,
        targetPoolSize,
        configuredCandidateCap: selection.configuredCap,
        totalUniqueDiscovered,
        droppedByCandidateLimit,
        targetContactableYield: query.targetContactableYield ?? null,
        failedProviders,
        skippedProviders,
        providers: providerResults.map((r) => ({
          provider: r.provider,
          tier: r.tier,
          status: r.status,
          rawCount: r.prospects.length,
          uniqueAdded: r.uniqueAdded ?? 0,
          mergedExisting: r.mergedExisting ?? 0,
          creditsUsed: r.creditsUsed ?? 0,
          estimatedCostCents: r.estimatedCostCents ?? 0,
          durationMs: r.durationMs ?? 0,
          error: r.error,
        })),
      },
    });
  }

  log.info(
    {
      status: overallStatus,
      returned: returnedProspects.length,
      totalUniqueDiscovered,
      droppedByCandidateLimit,
      estimatedContactableYield,
      earlyStopped,
      failedProviders,
      skippedProviders,
      totalEstimatedCostCents,
      totalCreditsUsed,
    },
    "[discovery] Staged discovery orchestration complete",
  );

  return {
    status: overallStatus,
    prospects: returnedProspects,
    providerResults,
    failedProviders,
    skippedProviders,
    earlyStopped,
    totalEstimatedCostCents,
    totalCreditsUsed,
    estimatedContactableYield,
    totalUniqueDiscovered,
    droppedByCandidateLimit,
  };
}

// ─── Public Wrappers ────────────────────────────────────────────────

export async function runDiscovery(
  query: DiscoveryQuery,
  depsOverride?: Partial<DiscoveryOrchestratorDeps>,
): Promise<DiscoveryResult> {
  return _runStagedDiscoveryCore(query, {
    providers: depsOverride?.providers ?? PROVIDERS,
    persistence: depsOverride?.persistence ?? defaultPersistence,
    log: depsOverride?.log ?? logger,
  });
}

export function initDiscoveryProviders(): void {
  if (_initialised) return;
  _initialised = true;

  // Stage 1 (Tier 1 — low-cost public & connected intelligence)
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SerpXrayDiscoveryProvider } = require("./providers/serp-xray.discovery");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SerpSignalsDiscoveryProvider } = require("./providers/serp-signals.discovery");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { UnipileDiscoveryProvider } = require("./providers/unipile.discovery");

  // Stage 2 (Tier 3 — paid / gap-fill people databases)
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ApolloDiscoveryProvider } = require("./providers/apollo.discovery");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { PDLDiscoveryProvider } = require("./providers/pdl.discovery");

  registerDiscoveryProvider(new SerpXrayDiscoveryProvider());
  registerDiscoveryProvider(new SerpSignalsDiscoveryProvider());
  registerDiscoveryProvider(new UnipileDiscoveryProvider());
  registerDiscoveryProvider(new ApolloDiscoveryProvider());
  registerDiscoveryProvider(new PDLDiscoveryProvider());
}

export async function discoverProspects(
  query: DiscoveryQuery,
  depsOverride?: Partial<DiscoveryOrchestratorDeps>,
): Promise<DiscoveryResult> {
  if (!depsOverride?.providers) {
    initDiscoveryProviders();
  }
  return runDiscovery(query, depsOverride);
}
