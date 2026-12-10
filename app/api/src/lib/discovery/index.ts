export {
  buildCanonicalExternalId,
  extractDomainFromUrlOrEmail,
  extractLinkedInProfileSlug,
  normaliseLinkedInUrl,
  type CostTier,
  type DiscoveryEmailCandidate,
  type DiscoveryIdentityConflict,
  type DiscoveryProvenance,
  type DiscoveryProvider,
  type DiscoveryProspect,
  type DiscoveryQuery,
  type DiscoveryResult,
  type DiscoveryProviderResult,
  type DiscoveryReviewSignal,
  type DiscoverySecondaryProviderId,
  type DiscoverySignalItem,
  type ProspectRankBreakdown,
  type SourceCapability,
  type SourceExecutionStatus,
} from "./types";

export {
  isPaidDiscoveryProspect,
  rankDiscoveryProspects,
  selectRankedDiscoveryCandidates,
  type CandidateSelectionResult,
  type RankDiscoveryProspectsOptions,
  type SelectRankedCandidatesOptions,
} from "./ranking";

export {
  buildLeadEmailUpdatePreservingVerification,
  extractNormalizedPersonLinkedInKey,
  extractUsableEmailKey,
  mergeDiscoveryEnrichmentData,
  mergeDiscoveryProvenanceObjects,
  normaliseProviderNamespace,
  qualifyCanonicalProspectId,
  qualifyProviderSourceId,
  serializeDiscoveryProvenance,
  type ExistingLeadEmailSnapshot,
} from "./provenance";

export {
  _runStagedDiscoveryCore,
  clearDiscoveryProviders,
  deduplicateProspects,
  discoverProspects,
  getRegisteredDiscoveryProviders,
  initDiscoveryProviders,
  ProspectDeduplicator,
  registerDiscoveryProvider,
  runDiscovery,
  type DiscoveryOrchestratorDeps,
  type DiscoveryRunPersistence,
} from "./discovery.registry";
