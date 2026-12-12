/**
 * Send Dispatch Worker — Phase 3 Polymorphic Dispatch Boundary
 *
 * THE REAL DISPATCH BOUNDARY.
 * Invoked after `authorizeAndCreateSendIntent()` produces a `PENDING` SendIntent,
 * `RESERVED` QuotaReservations, and a `SEND_INTENT_DISPATCH_REQUESTED` outbox event.
 *
 * Supports discriminated targets:
 *   - OUTREACH_MESSAGE (campaigns, follow-ups, sequences, manual/send-now)
 *   - REPLY (manual & auto-sent replies)
 *
 * Execution safety guarantees:
 *  1. Pre-lease checks (scheduledFor, kill switch, circuit breaker, dispatchability).
 *  2. Fenced lease acquisition/assertion + periodic lease renewal during slow provider I/O.
 *  3. Strict XOR target validation + tenant/mailbox ownership + mailbox/domain health + suppression.
 *  4. Re-asserted lease ownership immediately before wire + capability check against expired takeovers.
 *  5. Deterministic RFC 5322 Message-ID header & idempotencyKey forwarded to provider.
 *  6. Outcome separation:
 *       - Accepted  -> finalizeSendIntent(SENT, CONSUMED)
 *       - Rejected  -> finalizeSendIntent(FAILED, RELEASED)
 *       - Ambiguous -> transitionSendIntent(UNKNOWN) + SEND_INTENT_UNKNOWN (quota stays RESERVED)
 *     Never fabricates provider success, never blindly retries uncertain SMTP, never logs PII/secrets.
 */

import { createHash, randomUUID } from "crypto";
import { DomainHealth, EmailStatus, LeadState } from "@prisma/client";
import { prisma } from "../prisma";
import { logger } from "../logger";
import { redis } from "../ioredis";
import { transitionState } from "../state/transition-state";
import { buildListUnsubscribeHeaders, renderEmailTemplate, type TemplateStyle } from "../emailTemplate";
import { getBrandSettingsOrDefault } from "../../modules/brandSettings/brandsettings.service";
import {
  claimSendIntentLease,
  assertSendIntentOwnership,
  renewSendIntentLease,
  transitionSendIntent,
  isExpiredLeaseSafelyRetryable,
  type SendIntentLease,
} from "./send-intent.service";
import { finalizeSendIntent } from "./send-finalize.service";
import { isKillSwitchActive } from "./dispatch-kill-switch.service";
import { getCircuitState, claimHalfOpenProbe, recordDispatchResult } from "./provider-circuit-breaker.service";
import { isAmbiguousDeliveryError } from "./delivery-provider";
import {
  createMailProvider,
  type CreateMailProviderOptions,
  type MailboxCredentials,
  type MailProvider,
  type OutlookCredentials,
  type ProviderCapabilities,
  type SendResult,
} from "../mail";
import { decryptMailboxCredentials, encryptJson } from "../mail/crypto";
import { createOutboxEvent } from "../../modules/outbox/outbox.service";
import type { SendTargetType } from "../../modules/outbox/outbox.types";

export type DispatchOutcome =
  | { outcome: "SENT"; providerMessageId: string; sendIntentId: string }
  | { outcome: "FAILED"; error: string; sendIntentId: string }
  | {
    outcome: "UNKNOWN";
    error: string;
    sendIntentId: string;
    reconciliationStrategy: ProviderCapabilities["reconciliationStrategy"];
  }
  | { outcome: "SKIPPED"; reason: string; sendIntentId: string };

export interface DispatchDeps {
  createProvider?: (creds: MailboxCredentials, opts?: CreateMailProviderOptions) => MailProvider;
  leaseRenewIntervalMs?: number;
}

export interface DispatchParams {
  sendIntentId: string;
  workerId: string;
  /** Optional: pre-acquired lease from an earlier `claimSendIntentLease()` call. */
  lease?: SendIntentLease;
  /** Dependency injection overrides for testing without live SMTP/OAuth endpoints. */
  deps?: DispatchDeps;
}

const OUTREACH_TERMINAL_LEAD_STATES = new Set<LeadState>([
  "DISQUALIFIED",
  "SUPPRESSED",
  "UNSUBSCRIBED",
  "BOUNCED",
  "COMPLAINT",
  "SEQUENCE_STOPPED",
  "MEETING_BOOKED",
  "CONVERTED",
  "FAILED_TERMINAL",
]);

const REPLY_BLOCKED_LEAD_STATES = new Set<LeadState>([
  "DISQUALIFIED",
  "SUPPRESSED",
  "UNSUBSCRIBED",
  "BOUNCED",
  "COMPLAINT",
  "FAILED_TERMINAL",
]);

const BLOCKED_EMAIL_STATUSES = new Set<EmailStatus>([
  EmailStatus.INVALID,
  EmailStatus.BOUNCED,
  EmailStatus.SUPPRESSED,
]);

/**
 * Produces a deterministic RFC 5322 Message-ID (`<ss...@domain>`) from a SendIntent's
 * idempotencyKey without leaking any recipient/subject PII.
 */
export function buildDeterministicMessageId(params: {
  idempotencyKey: string;
  fromEmail: string;
}): string {
  const digest = createHash("sha256")
    .update(`MSG_ID_V1:${params.idempotencyKey}`)
    .digest("hex")
    .slice(0, 32);
  const rawDomain = params.fromEmail.split("@")[1]?.trim().toLowerCase() ?? "aisales.local";
  const safeDomain = rawDomain.replace(/[^a-z0-9.-]/g, "") || "aisales.local";
  return `<ss.${digest}@${safeDomain}>`;
}

function formatMessageIdHeader(rawId: string | null | undefined): string | undefined {
  if (!rawId) return undefined;
  const cleaned = rawId.trim().replace(/^<+|>+$/g, "");
  return cleaned ? `<${cleaned}>` : undefined;
}

function replaceTemplateVars(
  template: string,
  ctx: { firstName?: string | null; lastName?: string | null; companyName?: string | null; website?: string | null },
): string {
  const firstName = ctx.firstName?.trim() || "there";
  const lastName = ctx.lastName?.trim() || "";
  const companyName = ctx.companyName?.trim() || "your company";
  const website = ctx.website?.trim() || "";

  return template
    .replace(/\{\{\s*(?:first_name|firstName)\s*\}\}/gi, firstName)
    .replace(/\{\{\s*(?:last_name|lastName)\s*\}\}/gi, lastName)
    .replace(/\{\{\s*(?:company_name|companyName|company)\s*\}\}/gi, companyName)
    .replace(/\{\{\s*(?:website|url)\s*\}\}/gi, website)
    .replace(/\s+([,.!?])/g, "$1");
}

function parsePlainEmailBody(raw: string): {
  greeting: string;
  opening: string;
  body: string;
  ctaText: string;
  closing: string;
} {
  const trimmed = raw.trim();
  const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
  const greetingRe = /^(?:Hi|Hello|Hey|Dear)\b.{0,60}[,.]?\s*$/im;
  const closingRe = /^(?:Best|Regards|Sincerely|Cheers|Thanks|Thank you|Kind regards|Warm regards)[,.]?\s*$/im;

  let greeting = "";
  let closing = "";
  let bodyLines = lines;

  if (bodyLines.length > 0 && greetingRe.test(bodyLines[0]!)) {
    greeting = bodyLines[0]!;
    bodyLines = bodyLines.slice(1);
  }
  if (bodyLines.length > 0 && closingRe.test(bodyLines[bodyLines.length - 1]!)) {
    closing = bodyLines[bodyLines.length - 1]!;
    bodyLines = bodyLines.slice(0, -1);
  }

  return {
    greeting,
    opening: "",
    body: bodyLines.length > 0 ? bodyLines.join("\n\n") : trimmed,
    ctaText: "",
    closing: closing || "Best,",
  };
}

function escapeReplyHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * 1:1 conversational reply: keeps a greeting/sign-off already present in the draft,
 * never duplicates the sender name, and carries NO cold-outreach unsubscribe footer.
 */
function renderReplyEmail(params: {
  subject: string;
  draftBody: string;
  firstName?: string | null;
  senderName: string;
}): { html: string; text: string } {
  const sender = params.senderName.trim();
  const lines = params.draftBody.trim().split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  if (sender && lines.length > 0 && lines[lines.length - 1]!.trim().toLowerCase() === sender.toLowerCase()) {
    lines.pop();
  }

  const parsed = parsePlainEmailBody(lines.join("\n"));
  const greeting = parsed.greeting || `Hi ${params.firstName?.trim() || "there"},`;
  const signoff = [parsed.closing, sender].filter(Boolean).join("\n");
  const blocks = [
    greeting,
    ...parsed.body.split(/\n\n+/).map((s) => s.trim()).filter(Boolean),
    signoff,
  ].filter(Boolean);

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeReplyHtml(params.subject)}</title></head>
<body><div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#333333;max-width:600px">${blocks
    .map((b) => `<p>${escapeReplyHtml(b).replace(/\n/g, "<br>")}</p>`)
    .join("")}</div></body></html>`;

  return { html, text: blocks.join("\n\n") };
}

function isTransientMailboxError(errorMsg?: string | null): boolean {
  if (!errorMsg) return false;
  const n = errorMsg.toLowerCase();
  return (
    n.includes("429") || n.includes("451") || n.includes("535") ||
    n.includes("554") || n.includes("5.7.") || n.includes("4.7.") ||
    n.includes("invalid_grant") || n.includes("unauthorized") ||
    n.includes("authentication failed") || n.includes("rate limit") ||
    n.includes("quota exceeded") || n.includes("service unavailable")
  );
}

interface LoadedIntentContext {
  id: string;
  organizationId: string | null;
  operationId: string;
  leadId: string;
  campaignId: string | null;
  mailboxId: string | null;
  targetType: SendTargetType;
  outreachMessageId: string | null;
  replyId: string | null;
  idempotencyKey: string;
  status: string;
  provider: string | null;
}

export async function dispatchSendIntent(
  params: DispatchParams,
): Promise<DispatchOutcome> {
  const { sendIntentId, workerId, deps } = params;
  const providerFactory = deps?.createProvider ?? createMailProvider;

  // ── 1. Pre-lease checks (do NOT claim/mutate lease if deferred or blocked) ──
  if (!params.lease) {
    const preCheck = await prisma.sendIntent.findUnique({
      where: { id: sendIntentId },
      select: {
        id: true,
        organizationId: true,
        campaignId: true,
        mailboxId: true,
        scheduledFor: true,
        status: true,
        provider: true,
      },
    });

    if (!preCheck) {
      return { outcome: "SKIPPED", reason: "INTENT_NOT_FOUND", sendIntentId };
    }

    if (preCheck.status !== "PENDING" && preCheck.status !== "DISPATCHING") {
      return { outcome: "SKIPPED", reason: `NON_DISPATCHABLE:${preCheck.status}`, sendIntentId };
    }

    if (preCheck.scheduledFor && preCheck.scheduledFor.getTime() > Date.now()) {
      return {
        outcome: "SKIPPED",
        reason: `SCHEDULED_FOR_FUTURE:${preCheck.scheduledFor.toISOString()}`,
        sendIntentId,
      };
    }

    const preKill = isKillSwitchActive({
      organizationId: preCheck.organizationId ?? undefined,
      providerName: preCheck.provider ?? undefined,
      mailboxId: preCheck.mailboxId ?? undefined,
      campaignId: preCheck.campaignId ?? undefined,
    });
    if (preKill.blocked) {
      logger.warn(
        { sendIntentId, scope: preKill.activeScope },
        "[dispatch] Pre-claim kill switch active — deferring dispatch",
      );
      return {
        outcome: "SKIPPED",
        reason: `DISPATCH_KILL_SWITCH_ACTIVE:${preKill.activeScope ?? "GLOBAL"}`,
        sendIntentId,
      };
    }

    const circuitProvider = (preCheck.provider ?? "SMTP").toUpperCase();
    const circuitState = getCircuitState(circuitProvider);
    if (circuitState === "OPEN") {
      return {
        outcome: "SKIPPED",
        reason: `PROVIDER_CIRCUIT_OPEN:${circuitProvider}`,
        sendIntentId,
      };
    }
    if (circuitState === "HALF_OPEN") {
      const probe = claimHalfOpenProbe({ providerName: circuitProvider, workerId });
      if (!probe.granted) {
        return {
          outcome: "SKIPPED",
          reason: `PROVIDER_CIRCUIT_HALF_OPEN_BUSY:${circuitProvider}`,
          sendIntentId,
        };
      }
    }
  }

  // ── 2. Claim or assert fenced lease ─────────────────────────────────────────
  let lease: SendIntentLease;
  if (params.lease) {
    try {
      await assertSendIntentOwnership({
        sendIntentId,
        workerId,
        fencingEpoch: params.lease.fencingEpoch,
        leaseVersion: params.lease.leaseVersion,
      });
      lease = params.lease;
    } catch (err) {
      const reason = err instanceof Error ? err.message : "Lease ownership check failed";
      logger.warn({ sendIntentId, workerId, reason }, "[dispatch] Lease assertion failed — skipping");
      return { outcome: "SKIPPED", reason, sendIntentId };
    }
  } else {
    const claimResult = await claimSendIntentLease({ sendIntentId, workerId });
    if (!claimResult.granted) {
      logger.info(
        { sendIntentId, workerId, reason: claimResult.reason },
        "[dispatch] Could not claim SendIntent lease — skipping",
      );
      return { outcome: "SKIPPED", reason: claimResult.reason, sendIntentId };
    }
    lease = claimResult.lease;
  }

  logger.info(
    { sendIntentId, workerId, fencingEpoch: lease.fencingEpoch, leaseVersion: lease.leaseVersion },
    "[dispatch] Lease held — loading dispatch context",
  );

  // ── 3. Load SendIntent & validate polymorphic XOR contract ─────────────────
  const intent = await prisma.sendIntent.findUnique({
    where: { id: sendIntentId },
    select: {
      id: true,
      organizationId: true,
      operationId: true,
      leadId: true,
      campaignId: true,
      mailboxId: true,
      targetType: true,
      outreachMessageId: true,
      replyId: true,
      idempotencyKey: true,
      status: true,
      provider: true,
    },
  });

  if (!intent) {
    logger.error({ sendIntentId }, "[dispatch] SendIntent not found after lease claim — data integrity issue");
    return { outcome: "SKIPPED", reason: "INTENT_NOT_FOUND", sendIntentId };
  }

  if (intent.status !== "DISPATCHING") {
    logger.warn(
      { sendIntentId, status: intent.status },
      "[dispatch] SendIntent not in DISPATCHING state — concurrent worker settled or took over",
    );
    return { outcome: "SKIPPED", reason: `NOT_DISPATCHING:${intent.status}`, sendIntentId };
  }

  const validXor =
    (intent.targetType === "OUTREACH_MESSAGE" && Boolean(intent.outreachMessageId) && !intent.replyId) ||
    (intent.targetType === "REPLY" && Boolean(intent.replyId) && !intent.outreachMessageId);

  if (!validXor) {
    return await handleTerminalFailure({
      intent,
      lease,
      workerId,
      error: `INVALID_TARGET_CONTRACT: targetType=${intent.targetType} xor check failed`,
    });
  }

  if (!intent.mailboxId) {
    return await handleTerminalFailure({
      intent,
      lease,
      workerId,
      error: "No mailboxId on SendIntent — cannot dispatch",
    });
  }

  // ── 4. Load Mailbox, check health, kill switch & domain health ─────────────
  const mailbox = await prisma.senderMailbox.findUnique({
    where: { id: intent.mailboxId },
    select: {
      id: true,
      orgId: true,
      createdById: true,
      emailAddress: true,
      credentials: true,
      health: true,
      providerType: true,
    },
  });

  if (!mailbox) {
    return await handleTerminalFailure({
      intent,
      lease,
      workerId,
      error: `Mailbox ${intent.mailboxId} not found`,
    });
  }

  if (mailbox.health === DomainHealth.BLOCKED || mailbox.health === DomainHealth.DEGRADED) {
    return await handleTerminalFailure({
      intent,
      lease,
      workerId,
      error: `Mailbox health is ${mailbox.health} — dispatch blocked`,
    });
  }

  const midFlightKill = isKillSwitchActive({
    organizationId: intent.organizationId ?? mailbox.orgId ?? undefined,
    providerName: mailbox.providerType,
    mailboxId: mailbox.id,
    campaignId: intent.campaignId ?? undefined,
  });
  if (midFlightKill.blocked) {
    // Release lease cleanly with lastAttemptAt=null (never reached wire) so sweepStaleLeases can reclaim safely.
    await prisma.sendIntent.updateMany({
      where: {
        id: sendIntentId,
        claimedBy: workerId,
        fencingEpoch: lease.fencingEpoch,
        leaseVersion: lease.leaseVersion,
      },
      data: { leaseExpiresAt: null, lastAttemptAt: null },
    }).catch(() => {});
    return {
      outcome: "SKIPPED",
      reason: `DISPATCH_KILL_SWITCH_ACTIVE:${midFlightKill.activeScope ?? "GLOBAL"}`,
      sendIntentId,
    };
  }

  // ── 5. Load Polymorphic Target + Campaign + Lead Ownership & Suppression ───
  interface DispatchPayload {
    to: string;
    from: string;
    subject: string;
    html: string;
    text: string;
    messageId: string;
    inReplyTo?: string;
    references?: string;
    headers?: Record<string, string>;
    targetModel: "OutreachMessage" | "Reply";
    targetId: string;
    targetState: string | null;
    targetVersion: number;
    effectiveOrgId: string;
    providerType: string;
  }

  let prepared: DispatchPayload;

  if (intent.targetType === "OUTREACH_MESSAGE") {
    const message = await prisma.outreachMessage.findUnique({
      where: { id: intent.outreachMessageId! },
      select: {
        id: true,
        leadId: true,
        subject: true,
        body: true,
        deliveryState: true,
        complianceStatus: true,
        version: true,
        externalMessageId: true,
        parentMessage: { select: { externalMessageId: true } },
        lead: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            companyName: true,
            website: true,
            leadState: true,
            emailStatus: true,
            deletedAt: true,
            campaignId: true,
            campaign: {
              select: {
                id: true,
                orgId: true,
                createdById: true,
                deletedAt: true,
                templateStyle: true,
                senderDomainId: true,
                senderMailboxId: true,
                senderMailboxes: { select: { id: true } },
              },
            },
          },
        },
      },
    });

    if (!message || message.lead.deletedAt || message.lead.campaign.deletedAt) {
      return await handleTerminalFailure({
        intent,
        lease,
        workerId,
        error: "OutreachMessage or lead/campaign not found or deleted",
      });
    }

    if (message.leadId !== intent.leadId) {
      return await handleTerminalFailure({
        intent,
        lease,
        workerId,
        error: "LEAD_MISMATCH: OutreachMessage leadId does not match SendIntent leadId",
      });
    }

    if (message.deliveryState === "SENT") {
      return { outcome: "SKIPPED", reason: "TARGET_ALREADY_SENT", sendIntentId };
    }

    if (message.complianceStatus === "BLOCKED") {
      return await handleTerminalFailure({
        intent,
        lease,
        workerId,
        error: "COMPLIANCE_BLOCKED: OutreachMessage blocked by compliance gate",
      });
    }

    const campaign = message.lead.campaign;
    const ownerErr = await validateOwnershipAndHealth({
      intent,
      campaign,
      mailbox,
      lead: message.lead,
      isOutreach: true,
    });
    if (ownerErr) {
      return await handleTerminalFailure({ intent, lease, workerId, error: ownerErr });
    }

    const brand = await getBrandSettingsOrDefault(campaign.createdById);
    const from = `${brand.senderName} <${mailbox.emailAddress}>`;
    const leadCtx = {
      firstName: message.lead.firstName,
      lastName: message.lead.lastName,
      companyName: message.lead.companyName,
      website: message.lead.website,
    };
    const subject = replaceTemplateVars(message.subject, leadCtx);
    const parsedBody = parsePlainEmailBody(replaceTemplateVars(message.body, leadCtx));

    const { html, text } = renderEmailTemplate(
      brand,
      {
        subject,
        greeting: parsedBody.greeting,
        opening: parsedBody.opening,
        body: parsedBody.body,
        ctaText: parsedBody.ctaText,
        closing: parsedBody.closing,
        ctaUrl: parsedBody.ctaText.trim() ? (message.lead.website ?? undefined) : undefined,
        messageId: message.id,
      },
      {
        style: (campaign.templateStyle as TemplateStyle | undefined) ?? "PLAIN",
      },
    );

    const parentExt = formatMessageIdHeader(message.parentMessage?.externalMessageId);
    const mailHeaders = buildListUnsubscribeHeaders(message.id) ?? undefined;

    prepared = {
      to: message.lead.email!,
      from,
      subject,
      html,
      text,
      messageId: buildDeterministicMessageId({
        idempotencyKey: intent.idempotencyKey,
        fromEmail: mailbox.emailAddress,
      }),
      ...(parentExt ? { inReplyTo: parentExt, references: parentExt } : {}),
      ...(mailHeaders ? { headers: mailHeaders } : {}),
      targetModel: "OutreachMessage",
      targetId: message.id,
      targetState: message.deliveryState,
      targetVersion: message.version,
      effectiveOrgId: intent.organizationId ?? campaign.orgId,
      providerType: mailbox.providerType,
    };
  } else {
    const reply = await prisma.reply.findUnique({
      where: { id: intent.replyId! },
      select: {
        id: true,
        leadId: true,
        providerMessageId: true,
        draftSubject: true,
        draftBody: true,
        draftSentAt: true,
        draftDeliveryState: true,
        version: true,
        deletedAt: true,
        outreachMessage: {
          select: { id: true, subject: true, externalMessageId: true },
        },
        lead: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            companyName: true,
            website: true,
            leadState: true,
            emailStatus: true,
            deletedAt: true,
            campaignId: true,
            campaign: {
              select: {
                id: true,
                orgId: true,
                createdById: true,
                deletedAt: true,
                senderDomainId: true,
                senderMailboxId: true,
                senderMailboxes: { select: { id: true } },
              },
            },
          },
        },
      },
    });

    if (!reply || reply.deletedAt || reply.lead.deletedAt || reply.lead.campaign.deletedAt) {
      return await handleTerminalFailure({
        intent,
        lease,
        workerId,
        error: "Reply target or lead/campaign not found or deleted",
      });
    }

    if (reply.leadId !== intent.leadId) {
      return await handleTerminalFailure({
        intent,
        lease,
        workerId,
        error: "LEAD_MISMATCH: Reply leadId does not match SendIntent leadId",
      });
    }

    if (reply.draftSentAt !== null || reply.draftDeliveryState === "SENT") {
      return { outcome: "SKIPPED", reason: "REPLY_ALREADY_SENT", sendIntentId };
    }

    if (!reply.draftSubject?.trim() || !reply.draftBody?.trim()) {
      return await handleTerminalFailure({
        intent,
        lease,
        workerId,
        error: "REPLY_DRAFT_EMPTY: Missing draft subject or body",
      });
    }

    const campaign = reply.lead.campaign;
    const ownerErr = await validateOwnershipAndHealth({
      intent,
      campaign,
      mailbox,
      lead: reply.lead,
      isOutreach: false,
    });
    if (ownerErr) {
      return await handleTerminalFailure({ intent, lease, workerId, error: ownerErr });
    }

    const brand = await getBrandSettingsOrDefault(campaign.createdById);
    const from = `${brand.senderName} <${mailbox.emailAddress}>`;
    const subject = reply.draftSubject.trim();
    const { html, text } = renderReplyEmail({
      subject,
      draftBody: reply.draftBody,
      firstName: reply.lead.firstName,
      senderName: brand.senderName,
    });

    const threadRef =
      formatMessageIdHeader(reply.providerMessageId) ??
      formatMessageIdHeader(reply.outreachMessage.externalMessageId);

    prepared = {
      to: reply.lead.email!,
      from,
      subject,
      html,
      text,
      messageId: buildDeterministicMessageId({
        idempotencyKey: intent.idempotencyKey,
        fromEmail: mailbox.emailAddress,
      }),
      ...(threadRef ? { inReplyTo: threadRef, references: threadRef } : {}),
      targetModel: "Reply",
      targetId: reply.id,
      targetState: reply.draftDeliveryState,
      targetVersion: reply.version,
      effectiveOrgId: intent.organizationId ?? campaign.orgId,
      providerType: mailbox.providerType,
    };
  }

  // ── 6. Assert lease ownership AGAIN right before crypto / wire ─────────────
  try {
    await assertSendIntentOwnership({
      sendIntentId,
      workerId,
      fencingEpoch: lease.fencingEpoch,
      leaseVersion: lease.leaseVersion,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : "Pre-send ownership assertion failed";
    logger.warn({ sendIntentId, workerId, reason }, "[dispatch] Fenced out before provider call");
    return { outcome: "SKIPPED", reason, sendIntentId };
  }

  // ── 7. Initialize provider, check capabilities & expired-takeover ambiguity ─
  let rawCreds: MailboxCredentials;
  try {
    rawCreds = decryptMailboxCredentials<MailboxCredentials>(
      mailbox.credentials,
      `mailbox:${mailbox.id}`,
    );
  } catch (err) {
    const error = err instanceof Error ? err.message : "Credential decryption failed";
    return await handleTerminalFailure({ intent, lease, workerId, error });
  }

  const provider = providerFactory(rawCreds, {
    outlook:
      rawCreds.type === "OUTLOOK"
        ? {
          mailboxId: mailbox.id,
          redis,
          onTokenRotation: async (newRefreshToken: string) => {
            if (newRefreshToken !== (rawCreds as OutlookCredentials).refreshToken) {
              const rotated: OutlookCredentials = {
                ...(rawCreds as OutlookCredentials),
                refreshToken: newRefreshToken,
              };
              await prisma.senderMailbox.update({
                where: { id: mailbox.id },
                data: { credentials: encryptJson(rotated) },
                select: { id: true },
              });
            }
          },
        }
        : undefined,
  });

  const capabilities = provider.getCapabilities();
  let heartbeat: ReturnType<typeof setInterval> | null = null;

  try {
    logger.info(
      {
        sendIntentId,
        targetType: intent.targetType,
        providerType: provider.type,
        supportsIdempotency: capabilities.supportsIdempotency,
        supportsLookup: capabilities.supportsLookup,
        reconciliationStrategy: capabilities.reconciliationStrategy,
      },
      "[dispatch] Provider capabilities declared",
    );

    // If this lease was taken over after a previous worker already entered the wire window
    // and the provider does not support native idempotency (e.g. SMTP), NEVER blindly re-send!
    if (
      !params.lease &&
      lease.isExpiredTakeover &&
      lease.priorStatus === "DISPATCHING" &&
      !isExpiredLeaseSafelyRetryable(lease.priorAttemptAt, lease.priorLeaseExpiresAt) &&
      !capabilities.supportsIdempotency
    ) {
      const error =
        "Previous worker lease expired during potential provider transmission — moved to UNKNOWN reconciliation";
      logger.warn({ sendIntentId, workerId, providerType: provider.type }, `[dispatch] ${error}`);
      return await handleUnknownOutcome({
        intent,
        lease,
        workerId,
        error,
        capabilities,
        organizationId: prepared.effectiveOrgId,
      });
    }

    // Advance target state AUTHORIZED -> DISPATCHING through transitionState() before calling wire
    await advanceTargetToDispatching(prepared, intent.operationId, workerId);

    // ── 8. Start background lease heartbeat renewal during slow provider I/O ────
    let currentLeaseVersion = lease.leaseVersion;
    const renewIntervalMs = deps?.leaseRenewIntervalMs ?? 20_000;
    let renewInFlight = false;
    heartbeat =
      renewIntervalMs > 0
        ? setInterval(() => {
          if (renewInFlight) return;
          renewInFlight = true;
          renewSendIntentLease({
            sendIntentId,
            workerId,
            fencingEpoch: lease.fencingEpoch,
            leaseVersion: currentLeaseVersion,
          })
            .then((res) => {
              if (res.renewed) {
                currentLeaseVersion = res.nextLeaseVersion;
              }
            })
            .catch((err) => {
              logger.warn({ sendIntentId, err }, "[dispatch] Lease renewal error");
            })
            .finally(() => {
              renewInFlight = false;
            });
        }, renewIntervalMs)
        : null;

    // ── 9. Execute provider send ───────────────────────────────────────────────
    let result: SendResult;
    try {
      result = await provider.sendEmail({
        from: prepared.from,
        to: prepared.to,
        subject: prepared.subject,
        html: prepared.html,
        text: prepared.text,
        idempotencyKey: intent.idempotencyKey,
        messageId: prepared.messageId,
        ...(prepared.inReplyTo ? { inReplyTo: prepared.inReplyTo } : {}),
        ...(prepared.references ? { references: prepared.references } : {}),
        ...(prepared.headers ? { headers: prepared.headers } : {}),
      });
    } catch (err) {
      recordDispatchResult({ providerName: provider.type, success: false, workerId });
      const error = err instanceof Error ? err.message : "Provider threw unexpected error";
      logger.error(
        { sendIntentId, workerId, providerType: provider.type, error },
        "[dispatch] Provider threw — delivery status UNKNOWN. Quota remains RESERVED.",
      );
      return await handleUnknownOutcome({
        intent,
        lease: { ...lease, leaseVersion: currentLeaseVersion },
        workerId,
        error,
        capabilities,
        organizationId: prepared.effectiveOrgId,
      });
    }

    // ── 10. Process explicit provider outcome ──────────────────────────────────
    if (result.success) {
      recordDispatchResult({ providerName: provider.type, success: true, workerId });
      return await handleSuccess({
        intent,
        lease: { ...lease, leaseVersion: currentLeaseVersion },
        workerId,
        providerMessageId: result.externalId || prepared.messageId,
        organizationId: prepared.effectiveOrgId,
      });
    }

    recordDispatchResult({ providerName: provider.type, success: false, workerId });
    const errorMsg = result.error;

    if (isAmbiguousDeliveryError(errorMsg)) {
      logger.error(
        { sendIntentId, workerId, providerType: provider.type, error: errorMsg },
        "[dispatch] Ambiguous provider failure (timeout/connection reset) — status UNKNOWN, quota preserved",
      );
      return await handleUnknownOutcome({
        intent,
        lease: { ...lease, leaseVersion: currentLeaseVersion },
        workerId,
        error: errorMsg,
        capabilities,
        organizationId: prepared.effectiveOrgId,
      });
    }

    if (isTransientMailboxError(errorMsg)) {
      logger.warn(
        { sendIntentId, workerId, providerType: provider.type },
        "[dispatch] Provider returned definitive transient rejection — finalizing FAILED and releasing quota",
      );
    }

    return await handleTerminalFailure({
      intent,
      lease: { ...lease, leaseVersion: currentLeaseVersion },
      workerId,
      error: errorMsg,
      organizationId: prepared.effectiveOrgId,
    });
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    try {
      provider.close?.();
    } catch {
      // Non-fatal transport cleanup
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers: Ownership, Target State Advance, & Terminal Settlement
// ---------------------------------------------------------------------------

async function validateOwnershipAndHealth(params: {
  intent: LoadedIntentContext;
  campaign: {
    id: string;
    orgId: string;
    createdById: string;
    senderDomainId: string | null;
    senderMailboxId: string | null;
    senderMailboxes: Array<{ id: string }>;
  };
  mailbox: { id: string; orgId: string | null; createdById: string };
  lead: { email: string | null; leadState: LeadState; emailStatus: EmailStatus };
  isOutreach: boolean;
}): Promise<string | null> {
  const { intent, campaign, mailbox, lead, isOutreach } = params;

  if (intent.organizationId && intent.organizationId !== campaign.orgId) {
    return "CROSS_ORGANIZATION_FORBIDDEN: Campaign does not belong to SendIntent organization";
  }

  if (intent.campaignId && intent.campaignId !== campaign.id) {
    return "CAMPAIGN_MISMATCH";
  }

  const effectiveOrgId = intent.organizationId ?? campaign.orgId;
  if (mailbox.orgId && mailbox.orgId !== effectiveOrgId) {
    return "CROSS_ORGANIZATION_MAILBOX_FORBIDDEN";
  }
  if (!mailbox.orgId && mailbox.createdById !== campaign.createdById) {
    return "CROSS_ORGANIZATION_MAILBOX_FORBIDDEN";
  }

  const allowedMailboxes = new Set([
    ...(campaign.senderMailboxId ? [campaign.senderMailboxId] : []),
    ...campaign.senderMailboxes.map((m) => m.id),
  ]);
  if (allowedMailboxes.size > 0 && !allowedMailboxes.has(mailbox.id)) {
    return "MAILBOX_NOT_AUTHORIZED_FOR_CAMPAIGN";
  }

  if (campaign.senderDomainId) {
    const dom = await prisma.senderDomain.findUnique({
      where: { id: campaign.senderDomainId },
      select: { health: true },
    });
    if (dom && (dom.health === DomainHealth.BLOCKED || dom.health === DomainHealth.DEGRADED)) {
      return `DOMAIN_HEALTH_BLOCKED:${dom.health}`;
    }
  }

  if (!lead.email) {
    return "LEAD_EMAIL_MISSING";
  }

  if (BLOCKED_EMAIL_STATUSES.has(lead.emailStatus)) {
    return `LEAD_EMAIL_BLOCKED:${lead.emailStatus}`;
  }

  if (isOutreach && OUTREACH_TERMINAL_LEAD_STATES.has(lead.leadState)) {
    return `LEAD_INELIGIBLE:${lead.leadState}`;
  }
  if (!isOutreach && REPLY_BLOCKED_LEAD_STATES.has(lead.leadState)) {
    return `LEAD_INELIGIBLE:${lead.leadState}`;
  }

  const emailLower = lead.email.trim().toLowerCase();
  const domainPart = emailLower.split("@")[1] ?? "";
  const suppressed = await prisma.suppression.findFirst({
    where: {
      AND: [
        { OR: [{ orgId: effectiveOrgId }, { userId: campaign.createdById }] },
        { OR: [{ email: emailLower }, ...(domainPart ? [{ domain: domainPart }] : [])] },
      ],
    },
    select: { reason: true },
  });
  if (suppressed) {
    return `LEAD_SUPPRESSED:${suppressed.reason}`;
  }

  return null;
}

async function advanceTargetToDispatching(
  prepared: { targetModel: "OutreachMessage" | "Reply"; targetId: string; targetState: string | null; targetVersion: number },
  operationId: string,
  workerId: string,
): Promise<void> {
  if (prepared.targetState !== "AUTHORIZED") return;
  await transitionState(prisma, {
    model: prepared.targetModel,
    entityId: prepared.targetId,
    expectedState: "AUTHORIZED",
    expectedVersion: prepared.targetVersion,
    nextState: "DISPATCHING",
    authority: { actorType: "WORKER", actorId: workerId, workerId, operationId },
  });
}

async function handleSuccess(params: {
  intent: LoadedIntentContext;
  lease: SendIntentLease;
  workerId: string;
  providerMessageId: string;
  organizationId: string;
}): Promise<DispatchOutcome> {
  const { intent, lease, workerId, providerMessageId, organizationId } = params;

  const result = await finalizeSendIntent({
    sendIntentId: intent.id,
    operationId: intent.operationId,
    targetType: intent.targetType,
    outreachMessageId: intent.outreachMessageId,
    replyId: intent.replyId,
    organizationId,
    workerId,
    expectedVersion: lease.version,
    fencingEpoch: lease.fencingEpoch,
    leaseVersion: lease.leaseVersion,
    nextState: "SENT",
    quotaSettlement: "CONSUMED",
    providerMessageId,
  });

  if (!result.success) {
    logger.warn(
      { sendIntentId: intent.id, workerId, reason: result.reason },
      "[dispatch] finalizeSendIntent CAS conflict on SENT — another worker settled first",
    );
    return { outcome: "SKIPPED", reason: result.reason, sendIntentId: intent.id };
  }

  logger.info(
    {
      sendIntentId: intent.id,
      targetType: intent.targetType,
      workerId,
      providerMessageId,
      settledReservations: result.settledReservations,
    },
    "[dispatch] SENT — SendIntent + target + quota + outbox committed atomically",
  );

  return { outcome: "SENT", providerMessageId, sendIntentId: intent.id };
}

async function handleTerminalFailure(params: {
  intent: LoadedIntentContext;
  lease: SendIntentLease;
  workerId: string;
  error: string;
  organizationId?: string | null;
}): Promise<DispatchOutcome> {
  const { intent, lease, workerId, error, organizationId } = params;

  const result = await finalizeSendIntent({
    sendIntentId: intent.id,
    operationId: intent.operationId,
    targetType: intent.targetType,
    outreachMessageId: intent.outreachMessageId,
    replyId: intent.replyId,
    organizationId: organizationId ?? intent.organizationId,
    workerId,
    expectedVersion: lease.version,
    fencingEpoch: lease.fencingEpoch,
    leaseVersion: lease.leaseVersion,
    nextState: "FAILED",
    quotaSettlement: "RELEASED",
    errorMessage: error,
  });

  if (!result.success) {
    logger.warn(
      { sendIntentId: intent.id, workerId, reason: result.reason },
      "[dispatch] finalizeSendIntent CAS conflict on FAILED — another worker settled first",
    );
    return { outcome: "SKIPPED", reason: result.reason, sendIntentId: intent.id };
  }

  logger.warn(
    {
      sendIntentId: intent.id,
      targetType: intent.targetType,
      workerId,
      settledReservations: result.settledReservations,
    },
    "[dispatch] FAILED — SendIntent + target + quota released atomically",
  );

  return { outcome: "FAILED", error, sendIntentId: intent.id };
}

async function handleUnknownOutcome(params: {
  intent: LoadedIntentContext;
  lease: SendIntentLease;
  workerId: string;
  error: string;
  capabilities: ProviderCapabilities;
  organizationId?: string | null;
}): Promise<DispatchOutcome> {
  const { intent, lease, workerId, error, capabilities, organizationId } = params;

  const transitionRes = await transitionSendIntent({
    sendIntentId: intent.id,
    expectedState: "DISPATCHING",
    nextState: "UNKNOWN",
    expectedVersion: lease.version,
    workerId,
    fencingEpoch: lease.fencingEpoch,
    leaseVersion: lease.leaseVersion,
    errorMessage: error,
    operationId: intent.operationId,
  });

  if (!transitionRes.success) {
    logger.warn(
      { sendIntentId: intent.id, workerId },
      "[dispatch] UNKNOWN transition CAS conflict — another worker has already settled",
    );
    return { outcome: "SKIPPED", reason: "CAS_CONFLICT_ON_UNKNOWN", sendIntentId: intent.id };
  }

  await emitUnknownEvent({
    sendIntentId: intent.id,
    operationId: intent.operationId,
    organizationId: organizationId ?? intent.organizationId ?? "org_default",
    targetType: intent.targetType,
    outreachMessageId: intent.outreachMessageId,
    replyId: intent.replyId,
    error,
    workerId,
    reconciliationStrategy: capabilities.reconciliationStrategy,
  });

  logger.error(
    {
      sendIntentId: intent.id,
      targetType: intent.targetType,
      workerId,
      reconciliationStrategy: capabilities.reconciliationStrategy,
    },
    "[dispatch] UNKNOWN — quota remains RESERVED, reconciliation required",
  );

  return {
    outcome: "UNKNOWN",
    error,
    sendIntentId: intent.id,
    reconciliationStrategy: capabilities.reconciliationStrategy,
  };
}

const DEFERRABLE_SKIP_REASONS = [
  "SCHEDULED_FOR_FUTURE",
  "DISPATCH_KILL_SWITCH_ACTIVE",
  "PROVIDER_CIRCUIT_OPEN",
  "PROVIDER_CIRCUIT_HALF_OPEN_BUSY",
  "LEASE_HELD",
];

/**
 * Worker job processor for BullMQ `sendQueue` (`dispatch-send-intent` jobs).
 * Accepts either top-level `{ sendIntentId }` or outbox-wrapped `{ payload: { sendIntentId } }`.
 * Throws ONLY on pre-wire deferrable conditions so BullMQ retries without risking duplicate sends.
 */
export async function executeDispatchSendIntentJob(params: {
  jobId?: string;
  data: unknown;
  workerId?: string;
  deps?: DispatchDeps;
}): Promise<DispatchOutcome> {
  const raw = params.data && typeof params.data === "object"
    ? (params.data as Record<string, unknown>)
    : {};
  const payload = raw.payload && typeof raw.payload === "object"
    ? (raw.payload as Record<string, unknown>)
    : raw;
  const sendIntentId = typeof payload.sendIntentId === "string"
    ? payload.sendIntentId
    : typeof raw.sendIntentId === "string"
      ? raw.sendIntentId
      : "";

  if (!sendIntentId) {
    throw new Error("[send.worker] dispatch-send-intent missing sendIntentId");
  }

  const workerId = params.workerId ?? `send-worker:${process.pid}:${params.jobId ?? randomUUID()}`;
  const outcome = await dispatchSendIntent({
    sendIntentId,
    workerId,
    deps: params.deps,
  });

  if (
    outcome.outcome === "SKIPPED" &&
    DEFERRABLE_SKIP_REASONS.some((prefix) => outcome.reason.startsWith(prefix))
  ) {
    throw new Error(`[send.worker] Deferred dispatch (${outcome.reason})`);
  }

  return outcome;
}

async function emitUnknownEvent(params: {
  sendIntentId: string;
  operationId: string;
  organizationId: string;
  targetType: SendTargetType;
  outreachMessageId: string | null;
  replyId: string | null;
  error: string;
  workerId: string;
  reconciliationStrategy: ProviderCapabilities["reconciliationStrategy"];
}): Promise<void> {
  const idempotencyKey = `${params.operationId}:SEND_INTENT_UNKNOWN`;
  try {
    const existing = await prisma.outboxEvent.findUnique({
      where: { idempotencyKey },
      select: { id: true },
    });
    if (existing) return;

    await createOutboxEvent(prisma, {
      organizationId: params.organizationId,
      aggregateType: "SendIntent",
      aggregateId: params.sendIntentId,
      eventType: "SEND_INTENT_UNKNOWN",
      idempotencyKey,
      operationId: params.operationId,
      payload: {
        sendIntentId: params.sendIntentId,
        operationId: params.operationId,
        organizationId: params.organizationId,
        targetType: params.targetType,
        ...(params.outreachMessageId ? { outreachMessageId: params.outreachMessageId } : {}),
        ...(params.replyId ? { replyId: params.replyId } : {}),
        error: params.error.slice(0, 500),
        workerId: params.workerId,
        reconciliationStrategy: params.reconciliationStrategy,
      },
    });
  } catch (err) {
    if (err instanceof Error && err.message.includes("Unique constraint")) {
      return;
    }
    logger.error(
      { sendIntentId: params.sendIntentId, err },
      "[dispatch] SEND_INTENT_UNKNOWN outbox emit failed",
    );
  }
}
