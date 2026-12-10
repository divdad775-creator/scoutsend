import {
  extractNormalizedPersonLinkedInKey,
  extractUsableEmailKey,
  normaliseProviderNamespace,
} from "./provenance";
import {
  estimateProspectContactableYield,
  extractDomainFromUrlOrEmail,
  type DiscoveryProspect,
  type ProspectRankBreakdown,
} from "./types";

const DEFAULT_PAID_PROVIDERS = new Set(["apollo", "pdl"]);

const HIGH_INTENT_SIGNAL_TYPES = new Set([
  "FUNDING_SIGNAL",
  "HIRING_SIGNAL",
  "INTENT_SIGNAL",
  "GROWTH_SIGNAL",
]);

const DEFAULT_MAX_PER_COMPANY_SOFT_CAP = 2;
const PER_COMPANY_OVERFLOW_PENALTY = 0.08;
const MAX_COMPANY_CONCENTRATION_PENALTY = 0.35;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function hasCleanText(value?: string | null): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function hasUnmaskedText(value?: string | null): boolean {
  return hasCleanText(value) && !value!.includes("*");
}

function extractCompanyGroupKey(
  prospect: DiscoveryProspect,
): string | undefined {
  const domain =
    prospect.organization?.primary_domain?.trim().toLowerCase() ||
    extractDomainFromUrlOrEmail(
      prospect.organization?.website_url,
      prospect.email,
    );
  if (domain) return `domain:${domain}`;

  const rawCompany = prospect.organization?.name
    ?.toLowerCase()
    .replace(/\b(inc|llc|ltd|corp|corporation|co|company)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
  if (rawCompany) return `company:${rawCompany}`;

  return undefined;
}

/**
 * Determines whether a prospect originated from or was corroborated by a paid
 * Stage 2 discovery provider.
 */
export function isPaidDiscoveryProspect(
  prospect: DiscoveryProspect,
  paidProviderNames?: ReadonlySet<string>,
): boolean {
  const normalizedPaidSet = paidProviderNames
    ? new Set([...paidProviderNames].map((n) => normaliseProviderNamespace(n)))
    : DEFAULT_PAID_PROVIDERS;

  if (normalizedPaidSet.has(normaliseProviderNamespace(prospect._source))) {
    return true;
  }

  const mergedSources = prospect._provenance?.mergedSources ?? [];
  for (const src of mergedSources) {
    if (normalizedPaidSet.has(normaliseProviderNamespace(src))) {
      return true;
    }
  }

  return false;
}

function computeSignalScore(prospect: DiscoveryProspect): number {
  const signals = prospect._signals ?? [];
  if (signals.length === 0) return 0;

  let maxConfidence = 0;
  let hasHighIntent = false;
  const distinctTypes = new Set<string>();

  for (const sig of signals) {
    if (!sig?.type) continue;
    const normType = sig.type.trim().toUpperCase();
    distinctTypes.add(normType);
    if (HIGH_INTENT_SIGNAL_TYPES.has(normType)) {
      hasHighIntent = true;
    }
    const conf = clamp01(sig.confidence);
    if (conf > maxConfidence) {
      maxConfidence = conf;
    }
  }

  return clamp01(
    maxConfidence * 0.7 +
      Math.min(3, distinctTypes.size) * 0.08 +
      (hasHighIntent ? 0.1 : 0),
  );
}

function computeCorroborationScore(prospect: DiscoveryProspect): number {
  const prov = prospect._provenance;
  const mergedCount = prov?.mergedSources?.length ?? 1;
  const secondaryIdsCount = prov?.secondaryProviderIds?.length ?? 0;
  const extraProviders = Math.max(mergedCount - 1, secondaryIdsCount);

  const nonConflictedEmails = (prov?.emailCandidates ?? []).filter(
    (c) => !c.conflicted && Boolean(extractUsableEmailKey(c.email)),
  ).length;
  const hasDirectEmail = Boolean(extractUsableEmailKey(prospect.email));
  const effectiveEmailCount = Math.max(
    nonConflictedEmails,
    hasDirectEmail ? 1 : 0,
  );

  const multiSourceBonus = Math.min(0.75, extraProviders * 0.45);
  const emailBonus =
    effectiveEmailCount >= 2 ? 0.25 : effectiveEmailCount === 1 ? 0.1 : 0;

  return clamp01(multiSourceBonus + emailBonus);
}

function computeCompletenessScore(prospect: DiscoveryProspect): number {
  let score = 0;
  if (hasCleanText(prospect.first_name)) score += 0.15;
  if (hasUnmaskedText(prospect.last_name)) score += 0.2;
  if (hasCleanText(prospect.title)) score += 0.2;
  if (
    Boolean(
      extractNormalizedPersonLinkedInKey(prospect.linkedin_url, prospect.id),
    )
  ) {
    score += 0.15;
  }
  if (hasCleanText(prospect.organization?.name)) score += 0.15;
  if (
    hasCleanText(prospect.organization?.primary_domain) ||
    Boolean(
      extractDomainFromUrlOrEmail(
        prospect.organization?.website_url,
        prospect.email,
      ),
    )
  ) {
    score += 0.15;
  }
  return clamp01(score);
}

function computeIdentityConflictPenalty(prospect: DiscoveryProspect): number {
  const conflicts = prospect._provenance?.identityConflicts ?? [];
  if (conflicts.length === 0) return 0;

  const hasHardPersonConflict = conflicts.some(
    (c) =>
      c.reason === "CONFLICTING_LINKEDIN_SLUGS" ||
      c.reason === "CONFLICTING_PERSON_NAMES_ON_SHARED_EMAIL",
  );
  if (hasHardPersonConflict) return 0.12;

  const hasSameProviderIdConflict = conflicts.some(
    (c) => c.reason === "CONFLICTING_SAME_PROVIDER_IDS",
  );
  if (hasSameProviderIdConflict) return 0.04;

  return 0;
}

export interface RankDiscoveryProspectsOptions {
  contactabilityEvaluator?: (prospect: DiscoveryProspect) => number;
  paidProviderNames?: ReadonlySet<string>;
  maxPerCompanySoftCap?: number;
}

/**
 * Ranks unified discovery prospects deterministically before candidate capping
 * and LLM ICP scoring.
 *
 * Weights:
 * - Contactability yield (email/domain reachability): 40%
 * - Buying-signal strength (hiring/funding/growth/intent): 22%
 * - Cross-provider corroboration & candidate emails: 15%
 * - Identity & company completeness: 13%
 * - Source confidence & paid gap-fill priority: 10%
 * - Minus unresolved identity-conflict and per-company monopoly penalties.
 */
export function rankDiscoveryProspects(
  prospects: readonly DiscoveryProspect[],
  options: RankDiscoveryProspectsOptions = {},
): DiscoveryProspect[] {
  if (prospects.length === 0) return [];

  const evaluator =
    options.contactabilityEvaluator ?? estimateProspectContactableYield;
  const softCap =
    typeof options.maxPerCompanySoftCap === "number" &&
    Number.isFinite(options.maxPerCompanySoftCap) &&
    options.maxPerCompanySoftCap >= 1
      ? Math.floor(options.maxPerCompanySoftCap)
      : DEFAULT_MAX_PER_COMPANY_SOFT_CAP;

  const staged = prospects.map((prospect, originalIndex) => {
    const contactabilityScore = clamp01(evaluator(prospect));
    const signalScore = computeSignalScore(prospect);
    const corroborationScore = computeCorroborationScore(prospect);
    const completenessScore = computeCompletenessScore(prospect);
    const isPaidProspect = isPaidDiscoveryProspect(
      prospect,
      options.paidProviderNames,
    );

    const rawConfidence =
      typeof prospect._confidence === "number" &&
      Number.isFinite(prospect._confidence)
        ? clamp01(prospect._confidence)
        : 0.75;
    const sourceConfidenceScore = clamp01(
      rawConfidence * 0.85 + (isPaidProspect ? 0.15 : 0),
    );
    const identityConflictPenalty = computeIdentityConflictPenalty(prospect);

    const baseScore = Number(
      clamp01(
        0.4 * contactabilityScore +
          0.22 * signalScore +
          0.15 * corroborationScore +
          0.13 * completenessScore +
          0.1 * sourceConfidenceScore -
          identityConflictPenalty,
      ).toFixed(4),
    );

    return {
      prospect,
      originalIndex,
      contactabilityScore: Number(contactabilityScore.toFixed(4)),
      signalScore: Number(signalScore.toFixed(4)),
      corroborationScore: Number(corroborationScore.toFixed(4)),
      completenessScore: Number(completenessScore.toFixed(4)),
      sourceConfidenceScore: Number(sourceConfidenceScore.toFixed(4)),
      identityConflictPenalty: Number(identityConflictPenalty.toFixed(4)),
      isPaidProspect,
      baseScore,
      signalCount: prospect._signals?.length ?? 0,
    };
  });

  // Pass 1: order by raw candidate quality before applying company-concentration decay.
  staged.sort((a, b) => {
    if (b.baseScore !== a.baseScore) return b.baseScore - a.baseScore;
    if (a.isPaidProspect !== b.isPaidProspect) {
      return a.isPaidProspect ? -1 : 1;
    }
    if (b.contactabilityScore !== a.contactabilityScore) {
      return b.contactabilityScore - a.contactabilityScore;
    }
    if (b.signalCount !== a.signalCount) return b.signalCount - a.signalCount;
    return a.originalIndex - b.originalIndex;
  });

  // Pass 2: apply progressive concentration penalty beyond `maxPerCompanySoftCap`
  // so one company does not monopolize the scoring budget when peer companies exist.
  const companyCounts = new Map<string, number>();
  const finalized = staged.map((entry) => {
    const companyKey = extractCompanyGroupKey(entry.prospect);
    let companyRankOrdinal = 1;
    let companyConcentrationPenalty = 0;

    if (companyKey) {
      companyRankOrdinal = (companyCounts.get(companyKey) ?? 0) + 1;
      companyCounts.set(companyKey, companyRankOrdinal);
      if (companyRankOrdinal > softCap) {
        companyConcentrationPenalty = Number(
          Math.min(
            MAX_COMPANY_CONCENTRATION_PENALTY,
            (companyRankOrdinal - softCap) * PER_COMPANY_OVERFLOW_PENALTY,
          ).toFixed(4),
        );
      }
    }

    const totalScore = Number(
      Math.max(0, entry.baseScore - companyConcentrationPenalty).toFixed(4),
    );

    const breakdown: ProspectRankBreakdown = {
      totalScore,
      baseScore: entry.baseScore,
      contactabilityScore: entry.contactabilityScore,
      signalScore: entry.signalScore,
      corroborationScore: entry.corroborationScore,
      completenessScore: entry.completenessScore,
      sourceConfidenceScore: entry.sourceConfidenceScore,
      companyConcentrationPenalty,
      identityConflictPenalty: entry.identityConflictPenalty,
      isPaidProspect: entry.isPaidProspect,
      companyRankOrdinal,
    };

    entry.prospect._rankScore = totalScore;
    entry.prospect._rankBreakdown = breakdown;

    return {
      ...entry,
      totalScore,
    };
  });

  finalized.sort((a, b) => {
    if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
    if (a.isPaidProspect !== b.isPaidProspect) {
      return a.isPaidProspect ? -1 : 1;
    }
    if (b.contactabilityScore !== a.contactabilityScore) {
      return b.contactabilityScore - a.contactabilityScore;
    }
    if (b.baseScore !== a.baseScore) return b.baseScore - a.baseScore;
    return a.originalIndex - b.originalIndex;
  });

  return finalized.map((item) => item.prospect);
}

export interface SelectRankedCandidatesOptions
  extends RankDiscoveryProspectsOptions {
  limit: number;
  oversampleMultiplier?: number;
  maxCandidates?: number;
  targetContactableYield?: number;
  paidNetNewCount?: number;
}

export interface CandidateSelectionResult {
  selected: DiscoveryProspect[];
  rankedAll: DiscoveryProspect[];
  configuredCap: number;
  droppedCount: number;
}

/**
 * Ranks all unique prospects and applies a deliberate aggregate candidate limit:
 * 1. Paid Stage 2 prospects (discovered or merged via paid gap-fill) are never discarded.
 * 2. Remaining slots up to `configuredCap` are filled in strict rank order.
 * 3. When `maxCandidates` is not an explicit hard cap and `targetContactableYield`
 *    requires additional already-discovered candidates, extends along the ranked list
 *    only until `targetContactableYield` is met.
 */
export function selectRankedDiscoveryCandidates(
  prospects: readonly DiscoveryProspect[],
  options: SelectRankedCandidatesOptions,
): CandidateSelectionResult {
  const evaluator =
    options.contactabilityEvaluator ?? estimateProspectContactableYield;
  const rankedAll = rankDiscoveryProspects(prospects, options);

  const safeLimit = Math.max(1, Math.ceil(options.limit || 1));
  const multiplier =
    typeof options.oversampleMultiplier === "number" &&
    Number.isFinite(options.oversampleMultiplier) &&
    options.oversampleMultiplier > 1
      ? options.oversampleMultiplier
      : 1;
  const targetPoolSize = Math.ceil(safeLimit * multiplier);

  const hasExplicitMaxCandidates =
    typeof options.maxCandidates === "number" &&
    Number.isFinite(options.maxCandidates) &&
    options.maxCandidates > 0;

  const configuredCap = hasExplicitMaxCandidates
    ? Math.ceil(options.maxCandidates!)
    : targetPoolSize + Math.max(0, options.paidNetNewCount ?? 0);

  if (rankedAll.length <= configuredCap) {
    return {
      selected: rankedAll,
      rankedAll,
      configuredCap,
      droppedCount: 0,
    };
  }

  const selectedSet = new Set<DiscoveryProspect>();

  // 1. Always retain paid Stage 2 prospects so paid search credits are never wasted.
  for (const prospect of rankedAll) {
    if (prospect._rankBreakdown?.isPaidProspect) {
      selectedSet.add(prospect);
    }
  }

  // 2. Fill remaining capacity up to `configuredCap` in strict rank order.
  for (const prospect of rankedAll) {
    if (selectedSet.size >= configuredCap) break;
    selectedSet.add(prospect);
  }

  // 3. If no explicit hard ceiling was set and `targetContactableYield` still needs
  // already-discovered candidates to reach the yield floor, extend minimally in rank order.
  if (
    !hasExplicitMaxCandidates &&
    typeof options.targetContactableYield === "number" &&
    options.targetContactableYield > 0
  ) {
    let cumulativeYield = 0;
    for (const p of selectedSet) {
      cumulativeYield += evaluator(p);
    }

    if (cumulativeYield < options.targetContactableYield) {
      for (const prospect of rankedAll) {
        if (cumulativeYield >= options.targetContactableYield) break;
        if (selectedSet.has(prospect)) continue;
        const prospectYield = evaluator(prospect);
        if (prospectYield <= 0) continue;
        selectedSet.add(prospect);
        cumulativeYield += prospectYield;
      }
    }
  }

  // Preserve strict ranked order in the final selected candidate array.
  const selected = rankedAll.filter((prospect) => selectedSet.has(prospect));

  return {
    selected,
    rankedAll,
    configuredCap,
    droppedCount: rankedAll.length - selected.length,
  };
}

