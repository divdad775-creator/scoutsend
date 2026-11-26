export {
  buildCanonicalExternalId,
  extractDomainFromUrlOrEmail,
  extractLinkedInProfileSlug,
  normaliseLinkedInUrl,
  type CostTier,
  type DiscoveryProvider,
  type DiscoveryProspect,
  type DiscoveryQuery,
  type DiscoveryResult,
  type DiscoveryProviderResult,
  type DiscoverySignalItem,
  type SourceCapability,
  type SourceExecutionStatus,
} from "./types";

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
