import { ApprovalStatus, DeliveryState, ReplyIntent, EmailStatus, Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { logger } from "../../lib/logger";
import {
  hasFreshEmailVerificationProof,
  normalizeEmailCandidate,
  parseNeverBounceResult,
  parseZeroBounceStatus,
  type EmailVerificationProvider,
  type EmailVerificationStatus,
} from "../../lib/email-verification";
import { redis } from "../../lib/ioredis";
import { DOMAIN_HEALTH_THRESHOLDS } from "../../lib/constants";
import { emitCampaignEvent } from "../../lib/campaign-events";
import {
  authorizeAndCreateSendIntent,
  buildSendIdempotencyKey,
  checkCampaignQuota,
  checkDomainQuota,
  checkMailboxQuota,
  sweepOutboxEvents,
} from "../../lib/send";
import { evaluateCampaignConvergence } from "../../lib/send/campaign-convergence.engine";
import { transitionState, type TransitionAuthority } from "../../lib/state/transition-state";
import { verifySenderDomainDns } from "../senderDomain/senderDomain.services";
import { verifyMailboxDns } from "../senderMailbox/senderMailbox.services";
import { checkBounceCircuitBreaker } from "./campaign-health.agent";
import {
  auditMessage as auditMessageService,
  checkUnsubscribeFooterPresent,
} from "../../lib/compliance/compliance.service";
import dns from "dns/promises";

const DEFAULT_UNSUBSCRIBE_FOOTER =
  "You received this email because you match our ideal customer profile. To unsubscribe, reply with 'unsubscribe'.";

const SYSTEM_SEND_AUTHORITY: TransitionAuthority = {
  actorType: "SYSTEM",
  actorId: "autopilot-send-agent",
};

const WARMUP_BOUNCE_HOLD = 0.03;
const WARMUP_COMPLAINT_HOLD = 0.001;

const BOUNCE_PENALTY_DAYS_PER_EXCESS = 7;
const COMPLAINT_PENALTY_DAYS_PER_EXCESS = 7;

const DEGRADED_EXTRA_PENALTY_DAYS = 7;


interface LeadVariableContext {
  firstName?: string | null;
  lastName?: string | null;
  companyName?: string | null;
  website?: string | null;
}

function replaceTemplateVars(template: string, ctx: LeadVariableContext): string {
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

const SPAM_TRIGGER_PATTERNS: RegExp[] = [
  /\b100%\s*free\b/i,
  /\bact\s*now\b/i,
  /\blimited\s*time\s*offer\b/i,
  /\bclick\s*here\s*immediately\b/i,
  /\bno\s*obligation\b/i,
  /\brisk[\s-]*free\b/i,
  /\bcongratulations!?\s*you\b/i,
  /\bdouble\s*your\b/i,
  /\bmillion\s*dollars\b/i,
  /\b(?:buy|order)\s*now\b/i,
  /\bdon'?t\s*miss\s*out\b/i,
  /\bexclusive\s*deal\b/i,
  /\bfree\s*(?:gift|money|access|trial)\b/i,
  /\bguaranteed\b/i,
  /\bno\s*(?:cost|catch|strings)\b/i,
  /\bwinner\b/i,
  /\burgent\b/i,
  /\bunsubscribe\b/i,
  /\b(?:cash|money)\s*(?:back|bonus)\b/i,
  /\blowest\s*price\b/i,
];

function scoreSpamRisk(text: string): number {
  let hits = 0;
  for (const pattern of SPAM_TRIGGER_PATTERNS) {
    if (pattern.test(text)) hits++;
  }
  return hits;
}

const CROSS_CAMPAIGN_DEDUP_TTL = 86400;

const MX_CHECK_TIMEOUT_MS = 3_000;

async function hasMxRecord(domain: string, cache: Map<string, boolean>): Promise<boolean> {
  const cached = cache.get(domain);
  if (cached !== undefined) return cached;

  try {
    const result = await Promise.race([
      dns.resolveMx(domain),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`MX timeout: ${domain}`)), MX_CHECK_TIMEOUT_MS)
      ),
    ]);
    const hasMx = Array.isArray(result) && result.length > 0;
    cache.set(domain, hasMx);
    return hasMx;
  } catch {
    cache.set(domain, false);
    return false;
  }
}

const WARMUP_DAYS = 28;
const MIN_WARMUP_SEND = 5;

const SEND_JITTER_MIN_MS = 90_000;
const SEND_JITTER_RANGE_MS = 150_000;
const BLOCKED_EMAIL_STATUSES: EmailStatus[] = [
  EmailStatus.INVALID,
  EmailStatus.BOUNCED,
  EmailStatus.SUPPRESSED,
];

function computeStaggerMs(jitterRange?: { minMs: number; rangeMs: number }): number {
  const minMs = jitterRange?.minMs ?? SEND_JITTER_MIN_MS;
  const rangeMs = jitterRange?.rangeMs ?? SEND_JITTER_RANGE_MS;
  return Math.max(0, Math.floor(minMs + Math.random() * rangeMs));
}

const ROTATION_COOLDOWN_SEC = 6 * 60 * 60;
const MIN_ROTATION_BATCH = 5;
const HEALTH_PRIORITY: Record<string, number> = { HEALTHY: 0, WARNING: 1, DEGRADED: 2 };
const SAFE_UTC_WINDOW_START = 14;
const SAFE_UTC_WINDOW_END = 18;

async function tryRotateWithCooldown(campaignId: string): Promise<boolean> {
  const key = `rotation-lock:${campaignId}`;
  const acquired = await redis.set(key, "1", "EX", ROTATION_COOLDOWN_SEC, "NX");
  return !!acquired;
}

function pickWeightedRandomMailbox<T extends { remainingToday: number }>(items: T[]): T {
  if (items.length === 1) return items[0];
  const totalWeight = items.reduce((sum, item) => sum + Math.max(1, item.remainingToday), 0);
  let randomWeight = Math.random() * totalWeight;
  for (const item of items) {
    randomWeight -= Math.max(1, item.remainingToday);
    if (randomWeight <= 0) return item;
  }
  return items[0];
}

export function getWarmupLimit(domain: {
  dailyLimit: number;
  warmupEnabled: boolean;
  createdAt: Date;
  bounceRate: number;
  complaintRate: number;
  health: string;
}): number {
  if (!domain.warmupEnabled) return domain.dailyLimit;
  if (domain.health === "BLOCKED") return MIN_WARMUP_SEND;

  const ageMs = Date.now() - new Date(domain.createdAt).getTime();
  const ageDays = Math.max(0, ageMs / (1000 * 60 * 60 * 24));

  if (ageDays >= WARMUP_DAYS) return domain.dailyLimit;

  const bounceExcess = Math.max(0, domain.bounceRate / WARMUP_BOUNCE_HOLD - 1);
  const complaintExcess = Math.max(0, domain.complaintRate / WARMUP_COMPLAINT_HOLD - 1);

  const penaltyDays =
    bounceExcess * BOUNCE_PENALTY_DAYS_PER_EXCESS +
    complaintExcess * COMPLAINT_PENALTY_DAYS_PER_EXCESS;

  const extraPenalty = domain.health === "DEGRADED" ? DEGRADED_EXTRA_PENALTY_DAYS : 0;

  const effectiveAgeDays = Math.max(0, ageDays - penaltyDays - extraPenalty);

  if (penaltyDays > 0 || extraPenalty > 0) {
    logger.warn(
      {
        bounceRate: domain.bounceRate,
        complaintRate: domain.complaintRate,
        health: domain.health,
        ageDays: Math.floor(ageDays),
        penaltyDays: Math.round(penaltyDays * 10) / 10,
        extraPenalty,
        effectiveAgeDays: Math.floor(effectiveAgeDays),
      },
      "[send.agent] Warmup ramp penalised — deliverability metrics elevated",
    );
  }

  const progress = Math.sqrt(effectiveAgeDays / WARMUP_DAYS);
  const calculatedLimit = Math.floor(
    MIN_WARMUP_SEND + (domain.dailyLimit - MIN_WARMUP_SEND) * progress,
  );

  const healthMultiplier =
    domain.health === "HEALTHY" ? 1.0 :
      domain.health === "WARNING" ? 0.6 :
        domain.health === "DEGRADED" ? 0.25 : 0;

  const healthCappedLimit = Math.floor(domain.dailyLimit * healthMultiplier);
  return Math.max(0, Math.min(calculatedLimit, healthCappedLimit));
}

const BOUNCE_CRITICAL = DOMAIN_HEALTH_THRESHOLDS.BOUNCE_RATE_BLOCKED;
const BOUNCE_DEGRADED = DOMAIN_HEALTH_THRESHOLDS.BOUNCE_RATE_DEGRADED;
const BOUNCE_WARNING = DOMAIN_HEALTH_THRESHOLDS.BOUNCE_RATE_WARNING;
const COMPLAINT_CRITICAL = DOMAIN_HEALTH_THRESHOLDS.COMPLAINT_RATE_BLOCKED;
const COMPLAINT_WARNING = DOMAIN_HEALTH_THRESHOLDS.COMPLAINT_RATE_WARNING;
const REPUTATION_CRITICAL = 50;

type DomainHealth = "HEALTHY" | "WARNING" | "DEGRADED" | "BLOCKED";

function resolveHealth(params: {
  bounceRate: number;
  complaintRate: number;
  reputationScore: number | null;
  currentHealth: string;
}): { newHealth: DomainHealth | null; canSend: boolean; effectiveRateMultiplier: number } {
  const { bounceRate, complaintRate, reputationScore, currentHealth } = params;

  if (
    bounceRate >= BOUNCE_CRITICAL ||
    complaintRate >= COMPLAINT_CRITICAL ||
    (reputationScore !== null && reputationScore < REPUTATION_CRITICAL)
  ) {
    return { newHealth: "BLOCKED", canSend: false, effectiveRateMultiplier: 0 };
  }

  if (bounceRate >= BOUNCE_DEGRADED || complaintRate >= COMPLAINT_WARNING * 2) {
    return { newHealth: "DEGRADED", canSend: true, effectiveRateMultiplier: 0.25 };
  }

  if (bounceRate >= BOUNCE_WARNING || complaintRate >= COMPLAINT_WARNING) {
    return { newHealth: "WARNING", canSend: true, effectiveRateMultiplier: 0.5 };
  }

  return {
    newHealth: currentHealth !== "HEALTHY" ? "HEALTHY" : null,
    canSend: true,
    effectiveRateMultiplier: 1.0,
  };
}

export async function enforceDomainHealth(domainId: string): Promise<{
  canSend: boolean;
  newHealth: DomainHealth | null;
  effectiveRateMultiplier: number;
}> {
  const domain = await prisma.senderDomain.findUnique({
    where: { id: domainId },
    select: { id: true, bounceRate: true, complaintRate: true, reputationScore: true, health: true },
  });

  if (!domain) return { canSend: false, newHealth: null, effectiveRateMultiplier: 0 };

  const { newHealth, canSend, effectiveRateMultiplier } = resolveHealth({
    bounceRate: domain.bounceRate,
    complaintRate: domain.complaintRate,
    reputationScore: domain.reputationScore,
    currentHealth: domain.health,
  });

  if (newHealth && newHealth !== domain.health) {
    await prisma.senderDomain.update({
      where: { id: domainId },
      data: { health: newHealth },
    });

    logger.warn(
      {
        domainId,
        from: domain.health,
        to: newHealth,
        bounceRate: domain.bounceRate,
        complaintRate: domain.complaintRate,
        reputationScore: domain.reputationScore,
        effectiveRateMultiplier,
      },
      "[send.agent] Domain health updated"
    );

    if (newHealth === "BLOCKED") {
      await prisma.deliverabilityEvent.create({
        data: {
          type: "DOMAIN_BLOCKED",
          severity: "CRITICAL",
          senderDomainId: domainId,
          metadata: {
            bounceRate: domain.bounceRate,
            complaintRate: domain.complaintRate,
            reputationScore: domain.reputationScore,
          },
        },
      });
    }
  }

  return { canSend, newHealth, effectiveRateMultiplier };
}

export async function enforceMailboxHealth(mailboxId: string): Promise<{
  canSend: boolean;
  newHealth: DomainHealth | null;
  effectiveRateMultiplier: number;
}> {
  const mailbox = await prisma.senderMailbox.findUnique({
    where: { id: mailboxId },
    select: { id: true, bounceRate: true, complaintRate: true, reputationScore: true, health: true },
  });

  if (!mailbox) return { canSend: false, newHealth: null, effectiveRateMultiplier: 0 };

  const { newHealth, canSend, effectiveRateMultiplier } = resolveHealth({
    bounceRate: mailbox.bounceRate,
    complaintRate: mailbox.complaintRate,
    reputationScore: mailbox.reputationScore,
    currentHealth: mailbox.health,
  });

  if (newHealth && newHealth !== mailbox.health) {
    await prisma.senderMailbox.update({
      where: { id: mailboxId },
      data: { health: newHealth },
    });

    logger.warn(
      { mailboxId, from: mailbox.health, to: newHealth },
      "[send.agent] Mailbox health updated"
    );

    if (newHealth === "BLOCKED") {
      await prisma.deliverabilityEvent.create({
        data: {
          type: "MAILBOX_BLOCKED",
          severity: "CRITICAL",
          senderMailboxId: mailboxId,
          metadata: {
            bounceRate: mailbox.bounceRate,
            complaintRate: mailbox.complaintRate,
            reputationScore: mailbox.reputationScore,
          },
        },
      });
    }
  }

  return { canSend, newHealth, effectiveRateMultiplier };
}

interface MessageWithLead {
  id: string;
  createdAt: Date;
  lead: {
    qualificationScore: number | null;
    signals: Array<{
      signalType: string;
      confidence: number;
      createdAt: Date;
    }>;
  };
}

const SIGNAL_WEIGHTS: Record<string, number> = {
  FUNDING_SIGNAL: 1.0,
  HIRING_SIGNAL: 0.8,
  INTENT_SIGNAL: 0.9,
  GROWTH_SIGNAL: 0.6,
  TECH_SIGNAL: 0.4,
  RISK_SIGNAL: -0.5,
};

const SIGNAL_HALF_LIFE_DAYS: Record<string, number> = {
  FUNDING_SIGNAL: 30,
  HIRING_SIGNAL: 14,
  INTENT_SIGNAL: 7,
  GROWTH_SIGNAL: 60,
  TECH_SIGNAL: 90,
  RISK_SIGNAL: 90,
};

function scoreMessageForSend(msg: MessageWithLead): number {
  const qualScore = msg.lead.qualificationScore ?? 0.5;

  let signalScore = 0;
  for (const signal of msg.lead.signals) {
    const weight = SIGNAL_WEIGHTS[signal.signalType] ?? 0.2;
    const halfLifeDays = SIGNAL_HALF_LIFE_DAYS[signal.signalType] ?? 30;
    const ageDays =
      (Date.now() - new Date(signal.createdAt).getTime()) / (1000 * 60 * 60 * 24);
    const decayFactor = Math.pow(0.5, ageDays / halfLifeDays);
    signalScore += weight * signal.confidence * decayFactor;
  }

  const clampedSignalScore = Math.max(-0.3, Math.min(0.5, signalScore));
  const waitHours = (Date.now() - new Date(msg.createdAt).getTime()) / (1000 * 60 * 60);
  const starvationBump = waitHours > 48 ? 0.1 : 0;

  return qualScore + clampedSignalScore + starvationBump;
}

const DEFAULT_SEND_WINDOW_START = 9;
const DEFAULT_SEND_WINDOW_END = 17;
const DEFAULT_SEND_WINDOW_DAYS = [1, 2, 3, 4, 5];

function jsDayToSchemaBit(jsDay: number): number {
  return jsDay === 0 ? 7 : jsDay;
}

interface SendWindowCampaign {
  sendWindowStart: number | null;
  sendWindowEnd: number | null;
  sendWindowDays: number[];
  timezone: string | null;
}

function isWithinSendWindow(campaign: SendWindowCampaign, now: Date = new Date()): boolean {
  const windowStart = campaign.sendWindowStart ?? DEFAULT_SEND_WINDOW_START;
  const windowEnd = campaign.sendWindowEnd ?? DEFAULT_SEND_WINDOW_END;
  const windowDays =
    campaign.sendWindowDays.length > 0 ? campaign.sendWindowDays : DEFAULT_SEND_WINDOW_DAYS;

  if (campaign.timezone) {
    try {
      const localParts = new Intl.DateTimeFormat("en-US", {
        timeZone: campaign.timezone,
        hour: "numeric",
        weekday: "short",
        hour12: false,
      }).formatToParts(now);

      const hourStr = localParts.find((p) => p.type === "hour")?.value ?? "0";
      const weekdayStr = localParts.find((p) => p.type === "weekday")?.value ?? "";
      const rawHour = parseInt(hourStr, 10);
      const localHour = rawHour === 24 ? 0 : rawHour;

      const weekdayMap: Record<string, number> = {
        Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
      };
      const localJsDay = weekdayMap[weekdayStr] ?? now.getUTCDay();
      const schemaBit = jsDayToSchemaBit(localJsDay);

      if (!windowDays.includes(schemaBit) && !windowDays.includes(localJsDay)) return false;
      if (localHour < windowStart || localHour >= windowEnd) return false;
      return true;
    } catch {
      logger.error(
        { timezone: campaign.timezone },
        "[send.agent] Invalid campaign timezone — send halted"
      );
      return false;
    }
  }

  const utcJsDay = now.getUTCDay();
  const schemaBit = jsDayToSchemaBit(utcJsDay);
  if (!windowDays.includes(schemaBit) && !windowDays.includes(utcJsDay)) return false;
  if (now.getUTCHours() < SAFE_UTC_WINDOW_START || now.getUTCHours() >= SAFE_UTC_WINDOW_END) return false;
  return true;
}

function getRemainingSendWindowMs(campaign: SendWindowCampaign, now: Date = new Date()): number {
  const windowEnd = campaign.sendWindowEnd ?? DEFAULT_SEND_WINDOW_END;

  if (campaign.timezone) {
    try {
      const localParts = new Intl.DateTimeFormat("en-US", {
        timeZone: campaign.timezone,
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
        hour12: false,
      }).formatToParts(now);

      const rawHour = parseInt(localParts.find((p) => p.type === "hour")?.value ?? "0", 10);
      const localHour = rawHour === 24 ? 0 : rawHour;
      const localMinute = parseInt(localParts.find((p) => p.type === "minute")?.value ?? "0", 10);
      const localSecond = parseInt(localParts.find((p) => p.type === "second")?.value ?? "0", 10);

      const elapsedMs = ((localHour * 60 + localMinute) * 60 + localSecond) * 1000;
      const windowEndMs = windowEnd * 3600_000;
      return Math.max(0, windowEndMs - elapsedMs);
    } catch {
      return 0;
    }
  }

  const elapsedUtcMs =
    ((now.getUTCHours() * 60 + now.getUTCMinutes()) * 60 + now.getUTCSeconds()) * 1000;
  return Math.max(0, SAFE_UTC_WINDOW_END * 3600_000 - elapsedUtcMs);
}

const LOCATION_TIMEZONE_MAP: Array<{ pattern: RegExp; timezone: string }> = [
  { pattern: /\b(?:California|San Francisco|Los Angeles|San Diego|San Jose|Palo Alto|Sacramento|Oakland|Irvine|Santa Clara|Sunnyvale)\b|,\s*CA\b/i, timezone: "America/Los_Angeles" },
  { pattern: /\b(?:Seattle|Spokane|Tacoma|Bellevue)\b|,\s*WA\b/i, timezone: "America/Los_Angeles" },
  { pattern: /\b(?:Oregon|Portland|Eugene)\b|,\s*OR\b/i, timezone: "America/Los_Angeles" },
  { pattern: /\b(?:New York|NYC|Brooklyn|Manhattan|Buffalo|Rochester)\b|,\s*NY\b/i, timezone: "America/New_York" },
  { pattern: /\b(?:Massachusetts|Boston|Cambridge|Worcester)\b|,\s*MA\b/i, timezone: "America/New_York" },
  { pattern: /\b(?:Florida|Miami|Orlando|Tampa|Jacksonville)\b|,\s*FL\b/i, timezone: "America/New_York" },
  { pattern: /\b(?:Georgia|Atlanta|Savannah)\b|,\s*GA\b/i, timezone: "America/New_York" },
  { pattern: /\b(?:New Jersey|Jersey City|Newark)\b|,\s*NJ\b/i, timezone: "America/New_York" },
  { pattern: /\b(?:Pennsylvania|Philadelphia|Pittsburgh)\b|,\s*PA\b/i, timezone: "America/New_York" },
  { pattern: /\b(?:North Carolina|Charlotte|Raleigh)\b|,\s*NC\b/i, timezone: "America/New_York" },
  { pattern: /\b(?:Virginia|Richmond|Arlington)\b|,\s*VA\b/i, timezone: "America/New_York" },
  { pattern: /\b(?:Washington DC|D\.C\.|District of Columbia)\b/i, timezone: "America/New_York" },
  { pattern: /\b(?:Texas|Austin|Dallas|Houston|San Antonio|Fort Worth)\b|,\s*TX\b/i, timezone: "America/Chicago" },
  { pattern: /\b(?:Illinois|Chicago|Naperville)\b|,\s*IL\b/i, timezone: "America/Chicago" },
  { pattern: /\b(?:Minnesota|Minneapolis|Saint Paul|St\.?\s*Paul)\b|,\s*MN\b/i, timezone: "America/Chicago" },
  { pattern: /\b(?:Colorado|Denver|Boulder|Colorado Springs)\b|,\s*CO\b/i, timezone: "America/Chicago" },
  { pattern: /\b(?:Missouri|St\.?\s*Louis|Kansas City)\b|,\s*MO\b/i, timezone: "America/Chicago" },
  { pattern: /\b(?:Kansas)\b|,\s*KS\b/i, timezone: "America/Chicago" },
  { pattern: /\b(?:Indiana|Indianapolis)\b|,\s*IN\s*,\s*(?:USA?|United States)\b/i, timezone: "America/Indiana/Indianapolis" },
  { pattern: /\b(?:Arizona|Phoenix|Scottsdale|Tucson)\b|,\s*AZ\b/i, timezone: "America/Phoenix" },
  { pattern: /\b(?:Nevada|Las Vegas|Reno)\b|,\s*NV\b/i, timezone: "America/Phoenix" },
  { pattern: /\b(?:Utah|Salt Lake City|Provo)\b|,\s*UT\b/i, timezone: "America/Phoenix" },
  { pattern: /\b(?:Canada|Toronto|Ottawa|Hamilton|Halifax)\b|,\s*CA\s*,\s*Canada\b/i, timezone: "America/Toronto" },
  { pattern: /\b(?:Vancouver|Calgary|Edmonton|Winnipeg)\b/i, timezone: "America/Vancouver" },
  { pattern: /\b(?:Montreal|Montréal|Quebec|Québec)\b/i, timezone: "America/Toronto" },
  { pattern: /\b(?:Mexico|México|Mexico City|CDMX|Guadalajara|Monterrey)\b|,\s*MX\b/i, timezone: "America/Mexico_City" },
  { pattern: /\b(?:Brazil|Brasil|São Paulo|Sao Paulo|Rio de Janeiro|Brasília|Curitiba)\b|,\s*BR\b/i, timezone: "America/Sao_Paulo" },
  { pattern: /\b(?:Argentina|Buenos Aires|Chile|Santiago)\b/i, timezone: "America/Argentina/Buenos_Aires" },
  { pattern: /\b(?:Colombia|Bogota|Bogotá|Peru|Lima|Ecuador|Quito|Venezuela|Caracas)\b/i, timezone: "America/Bogota" },
  { pattern: /\b(?:United Kingdom|London|England|Ireland|Dublin|Scotland|Wales|Edinburgh|Manchester|Birmingham|Belfast)\b|,\s*(?:UK|GB)\b/i, timezone: "Europe/London" },
  { pattern: /\b(?:Germany|Deutschland|Berlin|Munich|München|Frankfurt|Hamburg|Cologne|Köln|Stuttgart|Düsseldorf)\b|,\s*DE\b/i, timezone: "Europe/Berlin" },
  { pattern: /\b(?:France|Paris|Lyon|Marseille|Toulouse|Nice)\b|,\s*FR\b/i, timezone: "Europe/Paris" },
  { pattern: /\b(?:Spain|España|Madrid|Barcelona|Valencia|Seville)\b|,\s*ES\b/i, timezone: "Europe/Madrid" },
  { pattern: /\b(?:Italy|Italia|Rome|Roma|Milan|Milano|Turin|Naples)\b|,\s*IT\b/i, timezone: "Europe/Rome" },
  { pattern: /\b(?:Netherlands|Holland|Amsterdam|Rotterdam|The Hague|Utrecht)\b|,\s*NL\b/i, timezone: "Europe/Amsterdam" },
  { pattern: /\b(?:Sweden|Sverige|Stockholm|Gothenburg|Malmö)\b|,\s*SE\b/i, timezone: "Europe/Stockholm" },
  { pattern: /\b(?:Norway|Norge|Oslo|Bergen)\b|,\s*NO\b/i, timezone: "Europe/Oslo" },
  { pattern: /\b(?:Denmark|Danmark|Copenhagen|København)\b|,\s*DK\b/i, timezone: "Europe/Copenhagen" },
  { pattern: /\b(?:Finland|Suomi|Helsinki)\b|,\s*FI\b/i, timezone: "Europe/Helsinki" },
  { pattern: /\b(?:Poland|Polska|Warsaw|Warszawa|Kraków|Cracow|Wrocław)\b|,\s*PL\b/i, timezone: "Europe/Warsaw" },
  { pattern: /\b(?:Switzerland|Schweiz|Zurich|Zürich|Geneva|Genève|Basel|Bern)\b|,\s*CH\b/i, timezone: "Europe/Zurich" },
  { pattern: /\b(?:Austria|Österreich|Vienna|Wien)\b|,\s*AT\b/i, timezone: "Europe/Vienna" },
  { pattern: /\b(?:Belgium|België|Belgique|Brussels|Bruxelles|Antwerp)\b|,\s*BE\b/i, timezone: "Europe/Brussels" },
  { pattern: /\b(?:Turkey|Türkiye|Istanbul|Ankara)\b|,\s*TR\b/i, timezone: "Europe/Istanbul" },
  { pattern: /\b(?:South Africa|Johannesburg|Cape Town|Durban|Pretoria|Nigeria|Lagos|Abuja|Kenya|Nairobi|Ghana|Accra)\b|,\s*ZA\b/i, timezone: "Africa/Johannesburg" },
  { pattern: /\b(?:Egypt|Cairo|Alexandria)\b|,\s*EG\b/i, timezone: "Africa/Cairo" },
  { pattern: /\b(?:Israel|Tel Aviv|Jerusalem|Haifa)\b|,\s*IL\b/i, timezone: "Asia/Jerusalem" },
  { pattern: /\b(?:UAE|United Arab Emirates|Dubai|Abu Dhabi|Saudi Arabia|Riyadh|Qatar|Doha|Bahrain|Kuwait)\b/i, timezone: "Asia/Dubai" },
  { pattern: /\b(?:India|Bharat|Mumbai|Delhi|New Delhi|Bangalore|Bengaluru|Hyderabad|Chennai|Kolkata|Calcutta|Pune|Ahmedabad|Jaipur|Surat|Noida|Gurgaon|Gurugram)\b|,\s*IN\b/i, timezone: "Asia/Kolkata" },
  { pattern: /\b(?:Pakistan|Karachi|Lahore|Bangladesh|Dhaka|Sri Lanka|Colombo)\b/i, timezone: "Asia/Colombo" },
  { pattern: /\b(?:Singapore)\b|,\s*SG\b/i, timezone: "Asia/Singapore" },
  { pattern: /\b(?:Malaysia|Kuala Lumpur|KL|Philippines|Manila|Indonesia|Jakarta|Bali)\b/i, timezone: "Asia/Singapore" },
  { pattern: /\b(?:Vietnam|Ho Chi Minh|Hanoi|Thailand|Bangkok)\b/i, timezone: "Asia/Bangkok" },
  { pattern: /\b(?:China|Beijing|Shanghai|Shenzhen|Guangzhou|Chengdu|Hangzhou)\b|,\s*CN\b/i, timezone: "Asia/Shanghai" },
  { pattern: /\b(?:Hong Kong|HK)\b/i, timezone: "Asia/Hong_Kong" },
  { pattern: /\b(?:South Korea|Korea|Seoul|Busan|Incheon)\b|,\s*KR\b/i, timezone: "Asia/Seoul" },
  { pattern: /\b(?:Japan|Nippon|Nihon|Tokyo|Osaka|Kyoto|Yokohama|Nagoya)\b|,\s*JP\b/i, timezone: "Asia/Tokyo" },
  { pattern: /\b(?:Australia|Sydney|Melbourne|Brisbane|Perth|Adelaide|Canberra)\b|,\s*AU\b/i, timezone: "Australia/Sydney" },
  { pattern: /\b(?:New Zealand|Auckland|Wellington|Christchurch)\b|,\s*NZ\b/i, timezone: "Pacific/Auckland" },
];

const TLD_TIMEZONE_MAP: Array<{ tld: string; timezone: string }> = [
  { tld: ".co.uk", timezone: "Europe/London" },
  { tld: ".uk", timezone: "Europe/London" },
  { tld: ".ie", timezone: "Europe/London" },
  { tld: ".de", timezone: "Europe/Berlin" },
  { tld: ".at", timezone: "Europe/Berlin" },
  { tld: ".ch", timezone: "Europe/Berlin" },
  { tld: ".fr", timezone: "Europe/Paris" },
  { tld: ".be", timezone: "Europe/Brussels" },
  { tld: ".nl", timezone: "Europe/Amsterdam" },
  { tld: ".es", timezone: "Europe/Madrid" },
  { tld: ".it", timezone: "Europe/Rome" },
  { tld: ".se", timezone: "Europe/Stockholm" },
  { tld: ".no", timezone: "Europe/Oslo" },
  { tld: ".dk", timezone: "Europe/Copenhagen" },
  { tld: ".fi", timezone: "Europe/Helsinki" },
  { tld: ".pl", timezone: "Europe/Warsaw" },
  { tld: ".cz", timezone: "Europe/Prague" },
  { tld: ".ca", timezone: "America/Toronto" },
  { tld: ".com.au", timezone: "Australia/Sydney" },
  { tld: ".au", timezone: "Australia/Sydney" },
  { tld: ".nz", timezone: "Pacific/Auckland" },
  { tld: ".in", timezone: "Asia/Kolkata" },
  { tld: ".sg", timezone: "Asia/Singapore" },
  { tld: ".jp", timezone: "Asia/Tokyo" },
  { tld: ".co.jp", timezone: "Asia/Tokyo" },
  { tld: ".kr", timezone: "Asia/Seoul" },
  { tld: ".co.kr", timezone: "Asia/Seoul" },
  { tld: ".hk", timezone: "Asia/Hong_Kong" },
  { tld: ".cn", timezone: "Asia/Shanghai" },
  { tld: ".com.br", timezone: "America/Sao_Paulo" },
  { tld: ".br", timezone: "America/Sao_Paulo" },
  { tld: ".mx", timezone: "America/Mexico_City" },
  { tld: ".za", timezone: "Africa/Johannesburg" },
  { tld: ".ae", timezone: "Asia/Dubai" },
  { tld: ".il", timezone: "Asia/Jerusalem" },
];

function resolveTimezoneFromWebsite(website: string): string | null {
  try {
    const raw = website.trim();
    const href = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    const host = new URL(href).hostname.toLowerCase();
    for (const entry of TLD_TIMEZONE_MAP) {
      if (host.endsWith(entry.tld)) return entry.timezone;
    }
  } catch { }
  return null;
}

export function resolveLeadTimezone(
  location: string | null | undefined,
  fallbackTimezone: string | null,
  website?: string | null,
  companyLocation?: string | null,
): string | null {
  const primaryLoc = location?.trim();
  if (primaryLoc) {
    for (const entry of LOCATION_TIMEZONE_MAP) {
      if (entry.pattern.test(primaryLoc)) return entry.timezone;
    }
  }
  const secondaryLoc = companyLocation?.trim();
  if (secondaryLoc) {
    for (const entry of LOCATION_TIMEZONE_MAP) {
      if (entry.pattern.test(secondaryLoc)) return entry.timezone;
    }
  }
  if (website) {
    const tldTz = resolveTimezoneFromWebsite(website);
    if (tldTz) return tldTz;
  }
  if (fallbackTimezone && fallbackTimezone.trim().length > 0) return fallbackTimezone;
  return "America/New_York";
}

export function isLeadInSendWindow(
  leadLocation: string | null | undefined,
  campaign: SendWindowCampaign,
  leadWebsite?: string | null,
  companyLocation?: string | null,
): boolean {
  const targetTimezone = resolveLeadTimezone(leadLocation, campaign.timezone, leadWebsite, companyLocation);
  if (!targetTimezone) {
    logger.info(
      { leadLocation, leadWebsite, companyLocation },
      "[send.agent] Timezone unresolved for lead — defaulting to safe UTC business hour window"
    );
  }
  return isWithinSendWindow({
    ...campaign,
    timezone: targetTimezone,
  });
}

async function validateDomainForFailover(
  senderDomainId: string | null | undefined,
  campaignId: string,
): Promise<{ valid: boolean; reason?: string }> {
  if (!senderDomainId) return { valid: true };

  try {
    const { spfValid, dkimValid, dmarcValid } = await verifySenderDomainDns(senderDomainId, "SYSTEM");

    if (!spfValid || !dkimValid || !dmarcValid) {
      const reason = ([!spfValid && "SPF_INVALID", !dkimValid && "DKIM_INVALID", !dmarcValid && "DMARC_INVALID"] as (string | false)[])
        .filter(Boolean)
        .join(",");
      logger.warn(
        { campaignId, senderDomainId, spfValid, dkimValid, dmarcValid },
        `[send.agent] Failover candidate domain failed DNS validation (${reason}) — skipping`,
      );
      return { valid: false, reason };
    }

    return { valid: true };
  } catch (err) {
    logger.warn(
      { campaignId, senderDomainId, err },
      "[send.agent] DNS validation threw during failover check — treating domain as invalid",
    );
    return { valid: false, reason: "DNS_CHECK_FAILED" };
  }
}

async function validateMailboxForFailover(
  mailboxId: string,
  campaignId: string,
): Promise<{ valid: boolean; reason?: string }> {
  try {
    const { sendingDomain, spfValid, dkimValid, dmarcValid } = await verifyMailboxDns(mailboxId, "SYSTEM");

    if (!spfValid || !dkimValid || !dmarcValid) {
      const reason = ([!spfValid && "SPF_INVALID", !dkimValid && "DKIM_INVALID", !dmarcValid && "DMARC_INVALID"] as (string | false)[])
        .filter(Boolean)
        .join(",");
      logger.warn(
        { campaignId, mailboxId, sendingDomain, spfValid, dkimValid, dmarcValid },
        `[send.agent] Failover candidate mailbox DNS invalid (${reason}) — skipping`,
      );
      return { valid: false, reason };
    }

    return { valid: true };
  } catch (err) {
    logger.warn(
      { campaignId, mailboxId, err },
      "[send.agent] DNS validation threw during mailbox failover check — treating mailbox as invalid",
    );
    return { valid: false, reason: "DNS_CHECK_FAILED" };
  }
}

interface SendEmailVerificationResult {
  status: EmailVerificationStatus;
  provider: EmailVerificationProvider | null;
}

async function verifyEmailAddress(email: string): Promise<SendEmailVerificationResult> {
  const normalizedEmail = normalizeEmailCandidate(email);
  if (!normalizedEmail) return { status: "INVALID", provider: null };

  if (process.env.ZEROBOUNCE_API_KEY) {
    try {
      const res = await fetch(
        `https://api.zerobounce.net/v2/validate?api_key=${process.env.ZEROBOUNCE_API_KEY}&email=${encodeURIComponent(normalizedEmail)}&ip_address=`,
        { signal: AbortSignal.timeout(10000) },
      );

      if (res.ok) {
        const data = (await res.json()) as { status?: unknown };
        const status = parseZeroBounceStatus(data.status);
        if (status !== "UNKNOWN") {
          return { status, provider: "ZEROBOUNCE" };
        }
      } else {
        logger.warn(
          { httpStatus: res.status },
          "[send.agent] ZeroBounce returned a non-success response",
        );
      }
    } catch (err) {
      logger.warn({ err }, "[send.agent] ZeroBounce real-time verification failed");
    }
  }

  if (process.env.NEVERBOUNCE_API_KEY) {
    try {
      const res = await fetch(
        `https://api.neverbounce.com/v4/single/check?key=${process.env.NEVERBOUNCE_API_KEY}&email=${encodeURIComponent(normalizedEmail)}`,
        { signal: AbortSignal.timeout(10000) },
      );

      if (res.ok) {
        const data = (await res.json()) as { result?: unknown };
        const status = parseNeverBounceResult(data.result);
        if (status !== "UNKNOWN") {
          return { status, provider: "NEVERBOUNCE" };
        }
      } else {
        logger.warn(
          { httpStatus: res.status },
          "[send.agent] NeverBounce returned a non-success response",
        );
      }
    } catch (err) {
      logger.warn({ err }, "[send.agent] NeverBounce real-time verification failed");
    }
  }

  return { status: "UNKNOWN", provider: null };
}

export interface SendAgentDeps {
  now?: Date;
  checkMx?: (domain: string, cache: Map<string, boolean>) => Promise<boolean>;
  verifyEmail?: (email: string) => Promise<"VALID" | "INVALID" | "UNKNOWN">;
  jitterRange?: { minMs: number; rangeMs: number };
  sweepOutbox?: () => Promise<unknown>;
  followUpOnly?: boolean;
  allowCompletedSequence?: boolean;
}

export interface SendAgentResult {
  authorized: number;
  deferred: number;
  suppressed: number;
  skipped: number;
  failed: number;
}

export async function runSendAgent(
  campaignId: string,
  deps?: SendAgentDeps,
): Promise<SendAgentResult> {
  const now = deps?.now ?? new Date();
  const checkMxFn = deps?.checkMx ?? hasMxRecord;
  const legacyVerifyEmail = deps?.verifyEmail;
  const verifyEmailFn: (email: string) => Promise<SendEmailVerificationResult> =
    legacyVerifyEmail
      ? async (email) => ({ status: await legacyVerifyEmail(email), provider: null })
      : verifyEmailAddress;
  const sweepOutboxFn = deps?.sweepOutbox ?? (() => sweepOutboxEvents());

  const summary: SendAgentResult = {
    authorized: 0,
    deferred: 0,
    suppressed: 0,
    skipped: 0,
    failed: 0,
  };

  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: {
      senderDomain: true,
      senderMailbox: true,
      senderMailboxes: true,
      createdBy: true,
    },
  });

  if (!campaign) throw new Error("Campaign not found");
  if (!campaign.orgId) {
    throw new Error(`Campaign ${campaignId} is missing required orgId`);
  }

  const dedupMailboxes = new Map<string, typeof campaign.senderMailboxes[number]>();
  for (const mb of [
    ...campaign.senderMailboxes,
    ...(campaign.senderMailbox ? [campaign.senderMailbox] : []),
  ]) {
    if (mb && !dedupMailboxes.has(mb.id)) {
      dedupMailboxes.set(mb.id, mb);
    }
  }
  let poolMailboxes = Array.from(dedupMailboxes.values());

  const domain = campaign.senderDomain;

  if (poolMailboxes.length === 0 && !domain) {
    logger.error(
      {
        campaignId: campaign.id,
        status: campaign.status,
        linkedInAccountId: campaign.linkedInAccountId ?? null,
      },
      "[send.agent] No email sender configured — likely a scheduler routing bug",
    );
    throw new Error("No sender mailbox or domain configured");
  }

  if (poolMailboxes.length === 0) {
    throw new Error(
      "No sender mailbox configured for this campaign. " +
      "Domain-only sending is not currently supported."
    );
  }

  if (!["QUEUED", "SENDING", "PAUSED", "COMPLETED"].includes(campaign.status)) {
    throw new Error(`Invalid campaign state: ${campaign.status}`);
  }

  if (campaign.status === "PAUSED") return summary;

  const isCompletedCampaign = campaign.status === "COMPLETED";
  const onlyFollowUps =
    Boolean(deps?.followUpOnly) || (isCompletedCampaign && !deps?.allowCompletedSequence);

  type CachedMailboxState = {
    health: Awaited<ReturnType<typeof enforceMailboxHealth>>;
    limits: { warmupLimit: number; effectiveDailyLimit: number; remainingToday: number };
  };

  const mailboxStateCache = new Map<string, CachedMailboxState>();
  const mailboxDomainCache = new Map<string, Awaited<ReturnType<typeof prisma.senderDomain.findFirst>>>();

  const getMailboxState = async (meta: typeof poolMailboxes[number]): Promise<CachedMailboxState> => {
    const cached = mailboxStateCache.get(meta.id);
    if (cached) return cached;

    const isCooledOff = await redis.get(`mailbox:cooloff:${meta.id}`);
    if (isCooledOff) {
      const state = {
        health: { canSend: false, effectiveRateMultiplier: 0, newHealth: meta.health },
        limits: { warmupLimit: 0, effectiveDailyLimit: 0, remainingToday: 0 },
      };
      mailboxStateCache.set(meta.id, state);
      return state;
    }

    const health = await enforceMailboxHealth(meta.id);
    if (!health.canSend) {
      const state = {
        health,
        limits: { warmupLimit: 0, effectiveDailyLimit: 0, remainingToday: 0 },
      };
      mailboxStateCache.set(meta.id, state);
      return state;
    }

    const mailboxDomainStr = meta.emailAddress.split("@")[1]?.toLowerCase() ?? "";
    let mailboxDomain = mailboxDomainStr ? mailboxDomainCache.get(mailboxDomainStr) ?? null : null;
    if (mailboxDomainStr && mailboxDomain === null && !mailboxDomainCache.has(mailboxDomainStr)) {
      mailboxDomain = await prisma.senderDomain.findFirst({
        where: { domain: mailboxDomainStr, orgId: campaign.orgId },
      });
      mailboxDomainCache.set(mailboxDomainStr, mailboxDomain);
    }

    if (mailboxDomain) {
      const domHealth = await enforceDomainHealth(mailboxDomain.id);
      if (!domHealth.canSend) {
        const state = {
          health: { canSend: false, effectiveRateMultiplier: 0, newHealth: meta.health },
          limits: { warmupLimit: 0, effectiveDailyLimit: 0, remainingToday: 0 },
        };
        mailboxStateCache.set(meta.id, state);
        return state;
      }
    }

    const [txMailboxQuota, txDomainQuota] = await prisma.$transaction(async (tx) => {
      const mq = await checkMailboxQuota({ mailboxId: meta.id, tx, now });
      const dq = await checkDomainQuota({
        domainId: campaign.senderDomainId ?? mailboxDomain?.id ?? null,
        emailAddress: meta.emailAddress,
        orgId: campaign.orgId,
        tx,
        now,
      });
      return [mq, dq] as const;
    });

    const absoluteMax = Math.max(
      1,
      parseInt(process.env.SEND_ABSOLUTE_MAX_PER_MAILBOX ?? "500", 10),
    );
    const clampedMailboxLimit = Math.min(txMailboxQuota.limit, absoluteMax);
    if (meta.dailyLimit > absoluteMax) {
      logger.warn(
        { mailboxId: meta.id, configuredLimit: meta.dailyLimit, clampedTo: absoluteMax },
        "[send.agent] Mailbox dailyLimit exceeds SEND_ABSOLUTE_MAX_PER_MAILBOX ceiling — clamped"
      );
    }

    const mailboxRemaining = txMailboxQuota.allowed
      ? Math.max(0, clampedMailboxLimit - txMailboxQuota.currentUsed - txMailboxQuota.activeReserved)
      : 0;
    const domainRemaining = !txDomainQuota.applicable
      ? Number.POSITIVE_INFINITY
      : txDomainQuota.allowed
        ? Math.max(0, txDomainQuota.limit - txDomainQuota.currentUsed - txDomainQuota.activeReserved)
        : 0;
    const remainingToday = Math.max(0, Math.min(mailboxRemaining, domainRemaining));

    const state: CachedMailboxState = {
      health,
      limits: {
        warmupLimit: txMailboxQuota.warmupLimit ?? clampedMailboxLimit,
        effectiveDailyLimit: clampedMailboxLimit,
        remainingToday,
      },
    };
    mailboxStateCache.set(meta.id, state);
    return state;
  };

  const buildActivePool = async (mailboxes: typeof poolMailboxes) => {
    const pool = [];
    for (const mb of mailboxes) {
      const state = await getMailboxState(mb);
      if (!state.health.canSend) continue;
      if (state.limits.remainingToday > 0) {
        pool.push({
          mailbox: mb,
          health: state.health,
          warmupLimit: state.limits.warmupLimit,
          effectiveDailyLimit: state.limits.effectiveDailyLimit,
          remainingToday: state.limits.remainingToday,
        });
      }
    }
    return pool;
  };

  let activePool = await buildActivePool(poolMailboxes);

  if (activePool.length === 0 && campaign.senderMailboxes.length === 0 && campaign.senderMailbox) {
    logger.warn(
      { campaignId, oldMailboxId: campaign.senderMailboxId },
      "[send.agent] Legacy campaign mailbox is blocked or has no capacity. Attempting automatic failover..."
    );

    const legacyMailbox = campaign.senderMailbox;
    const legacyState = await getMailboxState(legacyMailbox);
    const legacyHealth = legacyState.health;

    const canRotate = await tryRotateWithCooldown(campaignId);
    if (canRotate) {
      const alternativeMailboxes = await prisma.senderMailbox.findMany({
        where: {
          orgId: campaign.orgId,
          createdById: campaign.createdById,
          health: { notIn: ["BLOCKED"] },
          id: { not: legacyMailbox.id },
        },
      });

      alternativeMailboxes.sort((a, b) =>
        (HEALTH_PRIORITY[a.health] ?? 3) - (HEALTH_PRIORITY[b.health] ?? 3) ||
        a.currentSent - b.currentSent
      );

      let chosenFailover = null;
      for (const candidate of alternativeMailboxes) {
        const candidateState = await getMailboxState(candidate);
        if (!candidateState.health.canSend) continue;
        if (candidateState.limits.remainingToday < MIN_ROTATION_BATCH) continue;
        chosenFailover = { mailbox: candidate, health: candidateState.health, limits: candidateState.limits };
        break;
      }

      if (chosenFailover) {
        const alternativeMailbox = chosenFailover.mailbox;
        const alternativeDomainStr = alternativeMailbox.emailAddress.split("@")[1];
        const alternativeDomain = await prisma.senderDomain.findFirst({
          where: {
            domain: alternativeDomainStr,
            orgId: campaign.orgId,
            health: { notIn: ["BLOCKED"] },
          },
        });

        const dnsCheck = await validateDomainForFailover(alternativeDomain?.id ?? null, campaignId);
        const mailboxDnsCheck = await validateMailboxForFailover(alternativeMailbox.id, campaignId);

        if (dnsCheck.valid && mailboxDnsCheck.valid) {
          await prisma.campaign.update({
            where: { id: campaignId },
            data: {
              senderMailboxId: alternativeMailbox.id,
              ...(alternativeDomain && { senderDomainId: alternativeDomain.id }),
            },
          });

          await prisma.deliverabilityEvent.create({
            data: {
              type: "MAILBOX_ROTATED",
              severity: "INFO",
              ...(alternativeDomain && { senderDomainId: alternativeDomain.id }),
              metadata: {
                reason: !legacyHealth.canSend ? "health_failover" : "capacity_rotation",
                campaignId,
                fromMailboxId: legacyMailbox.id,
                toMailboxId: alternativeMailbox.id,
              },
            },
          }).catch(() => null);

          logger.info(
            { campaignId, oldMailboxId: legacyMailbox.id, newMailboxId: alternativeMailbox.id },
            "[send.agent] Successfully failed over legacy campaign to alternative mailbox"
          );

          poolMailboxes = [alternativeMailbox];
          activePool = [{
            mailbox: alternativeMailbox,
            health: chosenFailover.health,
            warmupLimit: chosenFailover.limits.warmupLimit,
            effectiveDailyLimit: chosenFailover.limits.effectiveDailyLimit,
            remainingToday: chosenFailover.limits.remainingToday,
          }];
        }
      }
    }
  }

  if (activePool.length === 0) {
    const hasHealthyMailbox = poolMailboxes.some(
      (mb) => mailboxStateCache.get(mb.id)?.health.canSend,
    );
    if (hasHealthyMailbox) {
      logger.info(
        { campaignId },
        "[send.agent] Healthy mailboxes exhausted today's daily/reserved quota — skipping batch without pausing",
      );
      return summary;
    }

    if (!isCompletedCampaign) {
      const pauseTransition = await transitionState(prisma, {
        model: "Campaign",
        entityId: campaignId,
        expectedState: campaign.status,
        expectedVersion: campaign.version,
        nextState: "PAUSED",
        authority: SYSTEM_SEND_AUTHORITY,
      });
      if (pauseTransition.success) {
        await prisma.campaign.update({
          where: { id: campaignId },
          data: { previousStatus: campaign.status },
        });
      }
      logger.warn(
        { campaignId },
        "[send.agent] No healthy sender mailbox available — campaign paused"
      );
    } else {
      logger.warn(
        { campaignId },
        "[send.agent] No healthy sender mailbox available for completed campaign follow-up"
      );
    }
    return summary;
  }

  if (campaign.timezone) {
    try {
      Intl.DateTimeFormat("en-US", { timeZone: campaign.timezone });
    } catch {
      logger.error(
        { campaignId, timezone: campaign.timezone },
        "[send.agent] Campaign has invalid timezone — halting send until corrected"
      );
      await prisma.deliverabilityEvent.create({
        data: {
          type: "CONFIG_ERROR",
          severity: "WARNING",
          metadata: { campaignId, issue: "invalid_timezone", value: campaign.timezone },
        },
      }).catch(() => null);
      return summary;
    }
  }

  if (!isWithinSendWindow(campaign, now)) {
    logger.info({ campaignId }, "[send.agent] Outside campaign send window, skipping batch");
    return summary;
  }

  const remainingWindowMs = getRemainingSendWindowMs(campaign, now);
  if (remainingWindowMs <= 0) {
    logger.info({ campaignId }, "[send.agent] Send window exhausted, skipping batch");
    return summary;
  }

  const campaignQuota = await prisma.$transaction((tx) =>
    checkCampaignQuota({ campaignId, tx, now }),
  );
  const campaignRemainingToday = campaignQuota.allowed
    ? Math.max(0, campaignQuota.limit - campaignQuota.currentUsed - campaignQuota.activeReserved)
    : 0;

  const totalCampaignCapacityToday = activePool.reduce((sum, item) => sum + item.remainingToday, 0);
  const rawBatchSize = Math.min(
    campaign.dailySendLimit,
    totalCampaignCapacityToday,
    campaignRemainingToday,
  );

  if (rawBatchSize <= 0) {
    logger.info({ campaignId }, "[send.agent] Daily limit reached, skipping batch");
    return summary;
  }

  const CANDIDATE_POOL_MULTIPLIER = 3;

  // Heal human-approved messages that were previously blocked solely due to missing
  // unsubscribe footer before footer attachment was wired into initial generation & manual approval.
  const footerBlockedApproved = await prisma.outreachMessage.findMany({
    where: {
      lead: { campaignId, deletedAt: null },
      approvalStatus: ApprovalStatus.APPROVED,
      deliveryState: { in: [DeliveryState.QUEUED, DeliveryState.SENDING] },
      complianceStatus: "BLOCKED",
    },
    select: {
      id: true,
      subject: true,
      body: true,
      deliveryState: true,
      enrichmentData: true,
      lead: { select: { email: true, enrichmentData: true } },
    },
  });

  if (footerBlockedApproved.length > 0) {
    const brandSettings = await prisma.brandSettings.findUnique({
      where: { userId: campaign.createdById },
      select: { unsubscribeText: true },
    });
    const unsubscribeFooter =
      brandSettings?.unsubscribeText?.trim() || DEFAULT_UNSUBSCRIBE_FOOTER;

    for (const msg of footerBlockedApproved) {
      const ed =
        typeof msg.enrichmentData === "object" &&
        msg.enrichmentData !== null &&
        !Array.isArray(msg.enrichmentData)
          ? ({ ...(msg.enrichmentData as Record<string, unknown>) })
          : {};
      const violations = Array.isArray(ed.complianceViolations)
        ? (ed.complianceViolations as unknown[]).filter((v): v is string => typeof v === "string")
        : [];
      const onlyFooterViolation =
        violations.length > 0 &&
        violations.every(
          (code) =>
            code === "missing_unsubscribe" ||
            code === "unsubscribe_footer_not_verbatim",
        );
      if (!onlyFooterViolation) continue;

      const healedBody =
        checkUnsubscribeFooterPresent(msg.body, unsubscribeFooter) === null
          ? msg.body
          : `${msg.body.trimEnd()}\n\n${unsubscribeFooter}`;

      const leadEd =
        typeof msg.lead.enrichmentData === "object" &&
        msg.lead.enrichmentData !== null &&
        !Array.isArray(msg.lead.enrichmentData)
          ? (msg.lead.enrichmentData as Record<string, unknown>)
          : {};
      const leadCountry =
        typeof leadEd.country === "string"
          ? leadEd.country
          : typeof leadEd.countryCode === "string"
            ? leadEd.countryCode
            : null;
      const consentBasis =
        typeof leadEd.consentBasis === "string" ? leadEd.consentBasis : null;

      const audit = auditMessageService(
        msg.subject,
        healedBody,
        leadCountry,
        consentBasis,
        unsubscribeFooter,
      );
      if (!audit.blocked) {
        delete ed.complianceViolations;
        delete ed.complianceBlockedAt;
        await prisma.outreachMessage.update({
          where: { id: msg.id },
          data: {
            body: healedBody,
            deliveryState: DeliveryState.QUEUED,
            claimToken: null,
            complianceStatus: audit.violations.length > 0 ? "WARNED" : "PASSED",
            enrichmentData: ed as Prisma.InputJsonValue,
          },
        });
      }
    }
  }

  const approvedMessageWhere: Prisma.OutreachMessageWhereInput = {
    ...(onlyFollowUps ? { isFollowUp: true } : {}),
    lead: {
      campaignId,
      deletedAt: null,
      emailStatus: { notIn: BLOCKED_EMAIL_STATUSES },
      ...(campaign.catchAllPolicy === "SKIP" && { emailCatchAll: false }),
      AND: [
        { OR: [{ recommendedAction: null }, { recommendedAction: { not: "DISQUALIFY" } }] },
        {
          OR: [
            { replies: { none: {} } },
            { replies: { every: { intent: ReplyIntent.OUT_OF_OFFICE } } },
          ],
        },
      ],
    },
    approvalStatus: ApprovalStatus.APPROVED,
    deliveryState: DeliveryState.QUEUED,
    AND: [
      { OR: [{ complianceStatus: null }, { complianceStatus: { not: "BLOCKED" } }] },
      { OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }] },
    ],
  };

  const suppressions = await prisma.suppression.findMany({
    where: {
      OR: [
        { userId: campaign.createdById },
        ...(campaign.orgId ? [{ orgId: campaign.orgId }] : []),
      ],
    },
    select: { email: true, domain: true },
  });

  const suppressedEmails = new Set(
    suppressions.map((s) => s.email?.toLowerCase()).filter((e): e is string => Boolean(e))
  );
  const suppressedDomains = new Set(
    suppressions.map((s) => s.domain?.toLowerCase()).filter((d): d is string => Boolean(d))
  );

  const rawCandidatePool = await prisma.outreachMessage.findMany({
    where: approvedMessageWhere,
    select: {
      id: true,
      createdAt: true,
      subject: true,
      body: true,
      isFollowUp: true,
      followUpStep: true,
      version: true,
      leadId: true,
      lead: {
        select: {
          email: true,
          firstName: true,
          lastName: true,
          companyName: true,
          website: true,
          qualificationScore: true,
          emailVerified: true,
          emailVerifiedAddress: true,
          emailVerifiedAt: true,
          emailVerificationProvider: true,
          emailValidationStatus: true,
          emailCatchAll: true,
          signals: {
            select: { signalType: true, confidence: true, createdAt: true },
          },
        },
      },
    },
    orderBy: { createdAt: "asc" },
    take: rawBatchSize * CANDIDATE_POOL_MULTIPLIER,
  });

  const candidatePool: typeof rawCandidatePool = [];
  for (const msg of rawCandidatePool) {
    const leadEmail = msg.lead.email?.toLowerCase() ?? "";
    const leadDomain = leadEmail.includes("@") ? leadEmail.split("@")[1] : "";
    if (suppressedEmails.has(leadEmail) || (leadDomain && suppressedDomains.has(leadDomain))) {
      await transitionState(prisma, {
        model: "OutreachMessage",
        entityId: msg.id,
        expectedState: "QUEUED",
        expectedVersion: msg.version,
        nextState: "SUPPRESSED",
        authority: SYSTEM_SEND_AUTHORITY,
      }).catch(() => null);
      summary.suppressed++;
      continue;
    }
    candidatePool.push(msg);
  }

  if (candidatePool.length === 0) {
    const remaining = await prisma.outreachMessage.count({ where: approvedMessageWhere });

    if (remaining === 0) {
      const [leadCount, intentCount, pendingOutreachCount, pendingLinkedInSteps] = await Promise.all([
        prisma.lead.count({ where: { campaignId, deletedAt: null } }),
        prisma.sendIntent.count({ where: { campaignId, targetType: "OUTREACH_MESSAGE" } }),
        prisma.outreachMessage.count({
          where: {
            lead: { campaignId, deletedAt: null },
            deliveryState: { in: ["DRAFT", "QUEUED", "AUTHORIZED", "DISPATCHING", "SENDING"] },
          },
        }),
        prisma.leadStepStatus.count({
          where: {
            lead: { campaignId },
            status: { in: ["PENDING", "SCHEDULED", "EXECUTING"] },
          },
        }),
      ]);

      if (leadCount === 0 && intentCount === 0 && !isCompletedCampaign) {
        logger.warn({ campaignId }, "[send.agent] No leads found — marking campaign FAILED");
        if (campaign.status === "QUEUED") {
          const toSending = await transitionState(prisma, {
            model: "Campaign",
            entityId: campaignId,
            expectedState: "QUEUED",
            expectedVersion: campaign.version,
            nextState: "SENDING",
            authority: SYSTEM_SEND_AUTHORITY,
          });
          if (toSending.success) {
            await transitionState(prisma, {
              model: "Campaign",
              entityId: campaignId,
              expectedState: "SENDING",
              expectedVersion: toSending.newVersion,
              nextState: "FAILED",
              authority: SYSTEM_SEND_AUTHORITY,
            });
          }
        } else if (campaign.status === "SENDING") {
          await transitionState(prisma, {
            model: "Campaign",
            entityId: campaignId,
            expectedState: "SENDING",
            expectedVersion: campaign.version,
            nextState: "FAILED",
            authority: SYSTEM_SEND_AUTHORITY,
          });
        }
      } else if (pendingOutreachCount === 0 && pendingLinkedInSteps === 0) {
        await evaluateCampaignConvergence(campaignId, { tenantOrgId: campaign.orgId });
      }
    }

    return summary;
  }

  const scoredMessages = candidatePool
    .map((msg) => ({ msg, score: scoreMessageForSend(msg) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, rawBatchSize)
    .map((entry) => entry.msg);

  const mxCache = new Map<string, boolean>();
  let campaignVersion = campaign.version;
  let campaignStatus = campaign.status;
  let cumulativeOffsetMs = 0;

  for (let i = 0; i < scoredMessages.length; i++) {
    const message = scoredMessages[i];

    const latestCampaign = await prisma.campaign.findUnique({
      where: { id: campaignId },
      select: { status: true, version: true },
    });
    if (!latestCampaign || latestCampaign.status === "PAUSED" || latestCampaign.status === "CANCELED") {
      logger.info(
        { campaignId, status: latestCampaign?.status ?? "MISSING" },
        "[send.agent] Campaign paused or canceled — halting scheduling loop"
      );
      break;
    }
    campaignVersion = latestCampaign.version;
    campaignStatus = latestCampaign.status;

    const circuitResult = await checkBounceCircuitBreaker(campaignId);
    if (circuitResult === "blocked") {
      logger.warn(
        { campaignId },
        "[send.agent] Bounce circuit breaker triggered — halting scheduling loop"
      );
      break;
    }

    const storedEmail = message.lead.email;
    const email = normalizeEmailCandidate(storedEmail);

    if (!email) {
      await transitionState(prisma, {
        model: "OutreachMessage",
        entityId: message.id,
        expectedState: "QUEUED",
        expectedVersion: message.version,
        nextState: "SUPPRESSED",
        authority: SYSTEM_SEND_AUTHORITY,
      }).catch(() => null);

      await prisma.outreachMessage.update({
        where: { id: message.id },
        data: { lastError: "Recipient email is missing, invalid, or masked" },
      });

      summary.suppressed++;
      continue;
    }

    const dedupKey = `lead:contacted-today:${campaign.createdById}:${email}`;
    const alreadyContacted = await redis.get(dedupKey);

    if (alreadyContacted) {
      await prisma.outreachMessage.update({
        where: { id: message.id },
        data: { nextRetryAt: new Date(now.getTime() + 24 * 60 * 60 * 1000) },
      });
      summary.deferred++;
      continue;
    }

    const isCatchAllCandidate =
      message.lead.emailCatchAll || message.lead.emailValidationStatus === "CATCH_ALL";

    const hasFreshProof = hasFreshEmailVerificationProof({
      email,
      emailVerified: message.lead.emailVerified,
      emailVerifiedAddress: message.lead.emailVerifiedAddress,
      emailVerifiedAt: message.lead.emailVerifiedAt,
      emailVerificationProvider: message.lead.emailVerificationProvider,
      emailValidationStatus: message.lead.emailValidationStatus,
    }, now);

    if (!hasFreshProof && !isCatchAllCandidate) {
      const verification = await verifyEmailFn(email);

      // An injected legacy VALID result is not provider-backed proof.
      // INVALID remains a blocking result even without provider metadata.
      const verificationStatus: EmailVerificationStatus =
        verification.status === "INVALID"
          ? "INVALID"
          : verification.provider
            ? verification.status
            : "UNKNOWN";

      if (verificationStatus === "INVALID") {
        const invalidated = await prisma.lead.updateMany({
          where: { id: message.leadId, email: storedEmail! },
          data: {
            emailStatus: EmailStatus.INVALID,
            emailValidationStatus: "INVALID",
            emailVerified: false,
            emailVerifiedAddress: null,
            emailVerifiedAt: null,
            emailVerificationProvider: null,
            emailCatchAll: false,
          },
        });

        if (invalidated.count !== 1) {
          await prisma.outreachMessage.update({
            where: { id: message.id },
            data: {
              nextRetryAt: new Date(now.getTime() + 15 * 60 * 1000),
              lastError: "Recipient email changed during verification; retry required",
            },
          });
          summary.deferred++;
          continue;
        }

        await transitionState(prisma, {
          model: "OutreachMessage",
          entityId: message.id,
          expectedState: "QUEUED",
          expectedVersion: message.version,
          nextState: "SUPPRESSED",
          authority: SYSTEM_SEND_AUTHORITY,
        }).catch(() => null);

        await prisma.outreachMessage.update({
          where: { id: message.id },
          data: { lastError: "Email verification failed: INVALID" },
        });

        summary.failed++;
        continue;
      }

      if (verificationStatus === "CATCH_ALL") {
        const markedCatchAll = await prisma.lead.updateMany({
          where: { id: message.leadId, email: storedEmail! },
          data: {
            emailStatus: EmailStatus.FOUND,
            emailValidationStatus: "CATCH_ALL",
            emailVerified: false,
            emailVerifiedAddress: null,
            emailVerifiedAt: null,
            emailVerificationProvider: null,
            emailCatchAll: true,
          },
        });

        if (markedCatchAll.count !== 1) {
          await prisma.outreachMessage.update({
            where: { id: message.id },
            data: {
              nextRetryAt: new Date(now.getTime() + 15 * 60 * 1000),
              lastError: "Recipient email changed during verification; retry required",
            },
          });
          summary.deferred++;
          continue;
        }
      } else if (verificationStatus !== "VALID") {
        const pending = await prisma.lead.updateMany({
          where: { id: message.leadId, email: storedEmail! },
          data: {
            emailStatus: EmailStatus.PENDING_VERIFICATION,
            emailValidationStatus: verificationStatus,
            emailVerified: false,
            emailVerifiedAddress: null,
            emailVerifiedAt: null,
            emailVerificationProvider: null,
            emailCatchAll: false,
          },
        });

        await prisma.outreachMessage.update({
          where: { id: message.id },
          data: {
            nextRetryAt: new Date(now.getTime() + 15 * 60 * 1000),
            lastError: pending.count === 1
              ? `Email verification deferred: ${verificationStatus}`
              : "Recipient email changed during verification; retry required",
          },
        });

        summary.deferred++;
        continue;
      } else {
        const persistedProof = await prisma.lead.updateMany({
          where: { id: message.leadId, email: storedEmail! },
          data: {
            emailStatus: EmailStatus.FOUND,
            emailValidationStatus: "VALID",
            emailVerified: true,
            emailVerifiedAddress: email,
            emailVerifiedAt: now,
            emailVerificationProvider: verification.provider!,
            emailCatchAll: false,
          },
        });

        if (persistedProof.count !== 1) {
          await prisma.outreachMessage.update({
            where: { id: message.id },
            data: {
              nextRetryAt: new Date(now.getTime() + 15 * 60 * 1000),
              lastError: "Recipient email changed during verification; retry required",
            },
          });
          summary.deferred++;
          continue;
        }
      }
    }

    const recipientDomain = email.split("@")[1]?.toLowerCase() ?? "";
    if (recipientDomain) {
      const mxExists = await checkMxFn(recipientDomain, mxCache);

      if (!mxExists) {
        logger.warn(
          { messageId: message.id, email, recipientDomain },
          "[send.agent] No MX record for recipient domain — marking INVALID",
        );

        await transitionState(prisma, {
          model: "OutreachMessage",
          entityId: message.id,
          expectedState: "QUEUED",
          expectedVersion: message.version,
          nextState: "SUPPRESSED",
          authority: SYSTEM_SEND_AUTHORITY,
        }).catch(() => null);

        await prisma.$transaction([
          prisma.lead.update({
            where: { id: message.leadId },
            data: {
              emailStatus: EmailStatus.INVALID,
              emailValidationStatus: "INVALID",
              emailVerified: false,
              emailVerifiedAddress: null,
              emailVerifiedAt: null,
              emailVerificationProvider: null,
              emailCatchAll: false,
            },
          }),
          prisma.outreachMessage.update({
            where: { id: message.id },
            data: { lastError: "No MX record for recipient domain" },
          }),
        ]);

        summary.failed++;
        continue;
      }
    }

    const leadCtx: LeadVariableContext = {
      firstName: message.lead.firstName,
      lastName: message.lead.lastName,
      companyName: message.lead.companyName,
      website: message.lead.website,
    };
    const substitutedSubject = replaceTemplateVars(message.subject, leadCtx);
    const substitutedBody = replaceTemplateVars(message.body, leadCtx);

    const spamScore = scoreSpamRisk(`${substitutedSubject} ${substitutedBody}`);
    if (spamScore >= 3) {
      logger.warn(
        { messageId: message.id, spamScore },
        "[send.agent] Message flagged by spam keyword scorer — leaving queued for revision",
      );
      await prisma.outreachMessage.update({
        where: { id: message.id },
        data: { lastError: `Spam risk score ${spamScore}/20 — content needs revision` },
      });
      summary.skipped++;
      continue;
    }

    if (summary.authorized > 0) {
      cumulativeOffsetMs += computeStaggerMs(deps?.jitterRange);
      if (cumulativeOffsetMs >= remainingWindowMs) {
        logger.info(
          { campaignId, scheduled: summary.authorized, cumulativeOffsetMs, remainingWindowMs },
          "[send.agent] Reached send window boundary while staggering — remaining messages deferred"
        );
        summary.deferred += scoredMessages.length - i;
        break;
      }
    }

    const scheduledFor = new Date(now.getTime() + cumulativeOffsetMs);
    const operationId = `send:${campaignId}:${message.id}`;
    const idempotencyKey = buildSendIdempotencyKey(
      message.leadId,
      message.followUpStep ?? 1,
      message.id,
    );

    let authorizedThisMessage = false;
    let stopBatchOnCampaignQuota = false;

    const maxMailboxAttempts = activePool.length;
    for (let attempt = 0; attempt < maxMailboxAttempts; attempt++) {
      const availableSenders = activePool.filter((item) => item.remainingToday > 0);
      if (availableSenders.length === 0) break;

      const target = pickWeightedRandomMailbox(availableSenders);
      const authResult = await authorizeAndCreateSendIntent({
        operationId,
        organizationId: campaign.orgId,
        targetType: "OUTREACH_MESSAGE",
        outreachMessageId: message.id,
        leadId: message.leadId,
        campaignId,
        mailboxId: target.mailbox.id,
        idempotencyKey,
        sequenceStep: message.followUpStep ?? 1,
        expectedMessageVersion: message.version,
        scheduledFor,
        actorType: "SYSTEM",
        actorId: "autopilot-send-agent",
        allowCompletedCampaign: Boolean(message.isFollowUp || deps?.allowCompletedSequence),
      });

      if (authResult.success) {
        authorizedThisMessage = true;
        if (!authResult.alreadyExisted) {
          target.remainingToday = Math.max(0, target.remainingToday - 1);
          await redis.set(dedupKey, message.id, "EX", CROSS_CAMPAIGN_DEDUP_TTL, "NX");
          summary.authorized++;
          emitCampaignEvent({
            campaignId,
            type: "lead",
            jobName: "send-batch",
            label: "Scheduling Emails",
            email,
            leadStatus: "sending",
            detail: `Scheduled for ${email}`,
          });
        } else {
          summary.skipped++;
        }
        break;
      }

      if (
        authResult.reason.startsWith("MAILBOX_QUOTA_EXCEEDED") ||
        authResult.reason.startsWith("DOMAIN_QUOTA_EXCEEDED") ||
        authResult.reason.startsWith("MAILBOX_") ||
        authResult.reason.startsWith("DISPATCH_KILL_SWITCH_ACTIVE")
      ) {
        target.remainingToday = 0;
        continue;
      }

      if (authResult.reason.startsWith("CAMPAIGN_QUOTA_EXCEEDED")) {
        stopBatchOnCampaignQuota = true;
        break;
      }

      if (authResult.reason === "LEAD_EMAIL_VERIFICATION_REQUIRED") {
        await prisma.outreachMessage.update({
          where: { id: message.id },
          data: {
            nextRetryAt: new Date(now.getTime() + 15 * 60 * 1000),
            lastError: authResult.reason,
          },
        });
        summary.deferred++;
        break;
      }

      if (authResult.reason === "LEAD_EMAIL_CATCH_ALL_HELD") {
        await prisma.outreachMessage.update({
          where: { id: message.id },
          data: {
            nextRetryAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
            lastError: authResult.reason,
          },
        });
        summary.deferred++;
        break;
      }

      if (authResult.reason === "LEAD_EMAIL_CATCH_ALL_SKIPPED") {
        await transitionState(prisma, {
          model: "OutreachMessage",
          entityId: message.id,
          expectedState: "QUEUED",
          expectedVersion: message.version,
          nextState: "SUPPRESSED",
          authority: SYSTEM_SEND_AUTHORITY,
        }).catch(() => null);

        await prisma.outreachMessage.update({
          where: { id: message.id },
          data: { lastError: authResult.reason },
        });

        summary.suppressed++;
        break;
      }

      logger.warn(
        { campaignId, messageId: message.id, reason: authResult.reason },
        "[send.agent] Authorization skipped message",
      );
      summary.skipped++;
      break;
    }

    if (stopBatchOnCampaignQuota) {
      summary.deferred += scoredMessages.length - i;
      break;
    }

    if (!authorizedThisMessage && activePool.every((item) => item.remainingToday <= 0)) {
      summary.deferred += scoredMessages.length - i;
      break;
    }
  }

  if (summary.authorized > 0) {
    if (campaignStatus === "QUEUED") {
      await transitionState(prisma, {
        model: "Campaign",
        entityId: campaignId,
        expectedState: "QUEUED",
        expectedVersion: campaignVersion,
        nextState: "SENDING",
        authority: SYSTEM_SEND_AUTHORITY,
      }).catch((err) => {
        logger.warn({ campaignId, err }, "[send.agent] Campaign QUEUED -> SENDING transition skipped");
      });
    }

    await sweepOutboxFn().catch((err) => {
      logger.warn({ campaignId, err }, "[send.agent] Outbox relay sweep deferred to background poller");
    });
  }

  logger.info(
    {
      campaignId,
      authorized: summary.authorized,
      deferred: summary.deferred,
      suppressed: summary.suppressed,
      skipped: summary.skipped,
      failed: summary.failed,
      totalCampaignCapacityToday,
      rawBatchSize,
    },
    "[send.agent] Scheduling batch complete",
  );

  emitCampaignEvent({
    campaignId,
    type: "completed",
    jobName: "send-batch",
    label: "Scheduling Emails",
    detail: `${summary.authorized} scheduled, ${summary.deferred} deferred, ${summary.failed} failed`,
  });

  return summary;
}