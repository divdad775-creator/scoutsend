export {
  buildSendIdempotencyKey,
  claimSendIntentLease,
  renewSendIntentLease,
  assertSendIntentOwnership,
  transitionSendIntent,
  isExpiredLeaseSafelyRetryable,
  type SendIntentLease,
  type ClaimSendIntentResult,
} from "./send-intent.service";

export {
  checkMailboxQuota,
  checkDomainQuota,
  checkCampaignQuota,
  createQuotaReservation,
  settleQuotaReservation,
  computeEffectiveDailyLimit,
  getDailyWindowStart,
  getQuotaWindowStart,
  type QuotaCheckResult,
  type EffectiveLimitInput,
  type EffectiveLimitOutput,
} from "./send-quota.service";

export {
  authorizeAndCreateSendIntent,
  type AuthorizeSendParams,
  type AuthorizeOutreachSendParams,
  type AuthorizeReplySendParams,
  type AuthorizeSendResult,
} from "./outbound-authorization.service";

export {
  dispatchSendIntent,
  executeDispatchSendIntentJob,
  buildDeterministicMessageId,
  type DispatchOutcome,
  type DispatchParams,
  type DispatchDeps,
} from "./send-dispatch.worker";

export {
  finalizeSendIntent,
  finalizeReconciledIntent,
  syncOutreachMessageOutcome,
  syncReplyDeliveryOutcome,
  type FinalizeSendIntentParams,
  type FinalizeReconciledParams,
  type FinalizeResult,
  type TerminalSendState,
  type TerminalQuotaState,
} from "./send-finalize.service";

export {
  handleSendIntentTerminalOutcome,
  handleSendIntentHumanReviewEvent,
  type TerminalOutcomeResult,
} from "./send-outcome.handler";

export { isAmbiguousDeliveryError } from "./delivery-provider";

export {
  sweepStaleLeases,
  type StaleLeaseSweepResult,
} from "./stale-lease-recovery.sweeper";

export {
  sweepUnknownIntents,
  type ReconciliationSweepResult,
  type SweepUnknownOptions,
} from "./unknown-reconciliation.sweeper";

export {
  sweepOutboxEvents,
  buildOutboxBullMqJobId,
  calculateRelayBackoffMs,
  type OutboxRelaySweepResult,
  type SweepOutboxOptions,
  type RelayQueueLike,
} from "./outbox-relay.sweeper";

export {
  resolveCampaignMailboxIds,
  hasConfiguredEmailMailbox,
  hasConfiguredOutboundChannel,
  type CampaignMailboxShape,
} from "./campaign-mailbox-pool";
