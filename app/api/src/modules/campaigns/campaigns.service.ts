import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { z } from "zod";
import { NotFoundError, ForbiddenError, ValidationError, ConflictError } from "../../lib/errors";
import { HttpError } from "../../lib/errors/http-error";
import {
  createCampaignSchema,
  updateCampaignSchema,
} from "./campaign.schema";
import { enqueueCampaignRun } from "./enqueue-campaign-run";
import { validateSequenceSteps } from "../sequences/sequence.service";
import { verifySenderDomainDnsInternal } from "../senderDomain/senderDomain.services";
import { verifyMailboxDns } from "../senderMailbox/senderMailbox.services";
import { hasConfiguredEmailMailbox } from "../../lib/send/campaign-mailbox-pool";
import {
  countCampaignEstimatedDelivered,
  formatDeliveredLabel,
} from "../../lib/message/estimated-delivery";
import { logger } from "../../lib/logger";

async function resolveMailboxIds(
  db: Prisma.TransactionClient,
  ids: string[],
  orgId: string,
  userId: string
): Promise<string[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return unique;
  const usable = await db.senderMailbox.findMany({
    where: {
      id: { in: unique },
      health: { notIn: ["BLOCKED"] },
      OR: [{ orgId }, { createdById: userId }],
    },
    select: { id: true },
  });
  if (usable.length !== unique.length) {
    throw new HttpError(
      422,
      "Invalid sender mailbox selection",
      "INVALID_SENDER_MAILBOX",
      "One or more selected mailboxes are unavailable or blocked."
    );
  }
  return unique;
}

export async function createCampaign(
  data: z.infer<typeof createCampaignSchema>,
  createdById: string,
  orgId: string
) {
  const { provenStats, requireVerifiedEmailForGeneration, senderMailboxIds, ...rest } = data;
  const mailboxIds = senderMailboxIds
    ? await resolveMailboxIds(prisma, senderMailboxIds, orgId, createdById)
    : null;
  return prisma.campaign.create({
    data: {
      ...rest,
      ...(mailboxIds && {
        senderMailboxId: mailboxIds[0] ?? null,
        senderMailboxes: { connect: mailboxIds.map((id) => ({ id })) },
      }),
      requireVerifiedEmailForGeneration:
        requireVerifiedEmailForGeneration ?? true,
      createdById,
      orgId,
      ...(provenStats !== undefined && {
        provenStats: provenStats === null ? Prisma.DbNull : (provenStats as Prisma.InputJsonValue),
      }),
    },
  });
}

export async function getCampaigns(orgId: string) {
  return prisma.campaign.findMany({
    where: {
      orgId,
      deletedAt: null,
    },
    orderBy: {
      createdAt: "desc",
    },
    select: {
      id: true,
      name: true,
      status: true,
      createdAt: true,
      updatedAt: true,
      createdById: true,
      deletedAt: true,
      dailySendLimit: true,
      outreachApprovalMode: true,
      autoSendRepliesEnabled: true,
      targetIndustry: true,
      targetRegion: true,
      senderDomain: {
        select: {
          domain: true,
        },
      },
      leads: {
        where: { deletedAt: null },
        select: {
          id: true,
        },
      },
      queueJobs: {
        where: { status: "FAILED" },
        orderBy: { updatedAt: "desc" },
        take: 1,
        select: { errorMessage: true, result: true },
      },
    },
  });
}

// FIX 6: filter soft-deleted leads in count and paginated include
export async function getCampaignById(
  id: string,
  orgId: string,
  leadsPage: number = 1,
  leadsLimit: number = 50
) {
  const skip = (leadsPage - 1) * leadsLimit;

  return prisma.campaign.findFirst({
    where: {
      id,
      orgId,
      deletedAt: null,
    },
    include: {
      _count: {
        select: {
          leads: { where: { deletedAt: null } },
        },
      },
      leads: {
        where: { deletedAt: null },
        skip,
        take: leadsLimit,
        orderBy: { qualificationScore: "desc" },
        select: { id: true },
      },

      senderMailbox: {
        select: {
          emailAddress: true,
          label: true,
        },
      },
      senderMailboxes: { select: { id: true, emailAddress: true, label: true } },
      senderDomain: {
        select: {
          domain: true,
        },
      },
      queueJobs: {
        where: { status: "FAILED" },
        orderBy: { updatedAt: "desc" },
        take: 1,
        select: {
          errorMessage: true,
          result: true,
        },
      },
    },
  });
}

export async function updateCampaign(
  id: string,
  orgId: string,
  userId: string,
  data: z.infer<typeof updateCampaignSchema>
) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.campaign.findFirst({
      where: { id, orgId, deletedAt: null },
      select: { id: true },
    });

    if (!existing) {
      const exists = await tx.campaign.findUnique({
        where: { id },
        select: { id: true, deletedAt: true },
      });

      if (exists && !exists.deletedAt) {
        throw new ForbiddenError();
      }
      throw new NotFoundError("Campaign");
    }

    const { provenStats, senderMailboxIds, ...rest } = data;
    const mailboxIds = senderMailboxIds
      ? await resolveMailboxIds(tx, senderMailboxIds, orgId, userId)
      : null;
    return tx.campaign.update({
      where: { id },
      data: {
        ...rest,
        ...(mailboxIds && {
          senderMailboxId: mailboxIds[0] ?? null,
          senderMailboxes: { set: mailboxIds.map((id) => ({ id })) },
        }),
        ...(provenStats !== undefined && {
          provenStats: provenStats === null ? Prisma.DbNull : (provenStats as Prisma.InputJsonValue),
        }),
      } as Prisma.CampaignUpdateInput,
    });
  });
}

export async function deleteCampaign(
  id: string,
  orgId: string
) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.campaign.findFirst({
      where: { id, orgId, deletedAt: null },
      select: { id: true },
    });

    if (!existing) {
      const exists = await tx.campaign.findUnique({
        where: { id },
        select: { id: true, deletedAt: true },
      });

      if (exists && !exists.deletedAt) {
        throw new ForbiddenError();
      }
      throw new NotFoundError("Campaign");
    }

    return tx.campaign.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  });
}

// FIX 8: reinstate sender guard before queueing pipeline
export async function runCampaign(id: string, orgId: string, userId: string) {
  const campaign = await prisma.campaign.findFirst({
    where: { id, orgId, createdById: userId, deletedAt: null },
    select: {
      id: true,
      status: true,
      name: true,
      senderMailboxId: true,
      senderMailboxes: { select: { id: true } },
      senderDomainId: true,
      linkedInAccountId: true,
    },
  });

  if (!campaign) {
    const exists = await prisma.campaign.findFirst({
      where: { id, orgId, deletedAt: null },
      select: { id: true },
    });
    if (exists) throw new ForbiddenError();
    throw new NotFoundError("Campaign");
  }

  const runnableStatuses = ["DRAFT", "FAILED"];
  if (!runnableStatuses.includes(campaign.status)) {
    const err = new Error(
      campaign.status === "PAUSED"
        ? "This campaign is paused. Use Resume to continue where it left off."
        : "This campaign is already running or completed."
    );
    (err as NodeJS.ErrnoException).code = "NOT_RUNNABLE";
    throw err;
  }

  const leadCount = await prisma.lead.count({
    where: { campaignId: id, deletedAt: null },
  });
  if (leadCount === 0) {
    throw new ValidationError(
      `Campaign "${campaign.name}" needs at least one lead before launching.`
    );
  }

  if (
    !hasConfiguredEmailMailbox(campaign) &&
    !campaign.senderDomainId &&
    !campaign.linkedInAccountId
  ) {
    throw new ValidationError(
      `Connect a sending mailbox, domain, or LinkedIn account before launching "${campaign.name}".`
    );
  }

  const { jobId, state } = await enqueueCampaignRun(id, userId);

  return { campaignId: id, jobId, state, status: campaign.status };
}

const PAUSABLE_STATUSES = ["RESEARCHING", "GENERATING", "REVIEW", "QUEUED", "SENDING"] as const;


export async function pauseCampaign(id: string, orgId: string): Promise<{ campaignId: string; status: string }> {
  return prisma.$transaction(async (tx) => {
    const campaign = await tx.campaign.findFirst({
      where: { id, orgId, status: { in: [...PAUSABLE_STATUSES] }, deletedAt: null },
      select: { id: true, status: true },
    });

    if (!campaign) {
      const exists = await tx.campaign.findFirst({
        where: { id, deletedAt: null },
        select: { id: true, orgId: true, status: true },
      });
      if (!exists) throw new NotFoundError("Campaign");
      if (exists.orgId !== orgId) throw new ForbiddenError();
      throw new ConflictError(`Campaign cannot be paused from status "${exists.status}"`);
    }

    await tx.campaign.update({
      where: { id },
      data: { status: "PAUSED", previousStatus: campaign.status },
    });

    return { campaignId: id, status: "PAUSED" };
  });
}

// FIX 7: null guard for previousStatus — refuses to resume without a recorded prior state
export async function resumeCampaign(
  id: string,
  orgId: string
): Promise<{ campaignId: string; status: string }> {
  const campaign = await prisma.campaign.findFirst({
    where: { id, orgId, status: "PAUSED", deletedAt: null },
    select: { id: true, previousStatus: true },
  });

  if (!campaign) {
    const exists = await prisma.campaign.findFirst({
      where: { id, deletedAt: null },
      select: { id: true, orgId: true, status: true },
    });
    if (!exists) throw new NotFoundError("Campaign");
    if (exists.orgId !== orgId) throw new ForbiddenError();
    throw new ConflictError(`Campaign cannot be resumed from status "${exists.status}"`);
  }

  if (!campaign.previousStatus) {
    throw new ConflictError(
      "Campaign has no previous status recorded — cannot resume safely. Re-run the campaign from DRAFT."
    );
  }

  const updated = await prisma.campaign.updateMany({
    where: { id, orgId, status: "PAUSED", deletedAt: null },
    data: { status: campaign.previousStatus, previousStatus: null },
  });

  if (updated.count === 0) {
    throw new ConflictError("Campaign resume conflict — another request may have already resumed it");
  }

  return { campaignId: id, status: campaign.previousStatus };
}

// FIX 15: replace 7 correlated subqueries with two GROUP BY aggregations + soft-delete filter
export async function getCampaignPipelineStats(campaignId: string, orgId: string) {
  const campaign = await prisma.campaign.findFirst({
    where: { id: campaignId, orgId, deletedAt: null },
    select: { id: true },
  });
  if (!campaign) {
    const exists = await prisma.campaign.findUnique({
      where: { id: campaignId },
      select: { id: true, deletedAt: true },
    });
    if (exists && !exists.deletedAt) throw new ForbiddenError();
    throw new NotFoundError("Campaign");
  }

  type DeliveryRow = { state: string; cnt: bigint };
  type ApprovalRow = { status: string; cnt: bigint };

  const now = new Date();
  const [leadsTotal, deliveryRows, approvalRows, activeJob, emailsEstimatedDelivered] = await Promise.all([
    prisma.lead.count({ where: { campaignId, deletedAt: null } }),
    prisma.$queryRaw<DeliveryRow[]>`
      SELECT om."deliveryState" AS state, COUNT(*) AS cnt
      FROM "OutreachMessage" om
      JOIN "Lead" l ON l.id = om."leadId"
      WHERE l."campaignId" = ${campaignId}
        AND l."deletedAt" IS NULL
      GROUP BY om."deliveryState"
    `,
    prisma.$queryRaw<ApprovalRow[]>`
      SELECT om."approvalStatus" AS status, COUNT(*) AS cnt
      FROM "OutreachMessage" om
      JOIN "Lead" l ON l.id = om."leadId"
      WHERE l."campaignId" = ${campaignId}
        AND l."deletedAt" IS NULL
      GROUP BY om."approvalStatus"
    `,
    prisma.queueJob.findFirst({
      where: { campaignId, status: "ACTIVE" },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        queueName: true,
        jobType: true,
        status: true,
        attempts: true,
        errorMessage: true,
        createdAt: true,
        updatedAt: true,
      },
    }),
    countCampaignEstimatedDelivered(prisma, campaignId, now),
  ]);

  const d = new Map(deliveryRows.map((r) => [r.state, Number(r.cnt)]));
  const a = new Map(approvalRows.map((r) => [r.status, Number(r.cnt)]));

  const emailsSent =
    (d.get("SENT") ?? 0) +
    (d.get("DELIVERED") ?? 0) +
    (d.get("OPENED") ?? 0) +
    (d.get("REPLIED") ?? 0);

  const emailsOpened = (d.get("OPENED") ?? 0) + (d.get("REPLIED") ?? 0);
  const confirmedDelivered =
    (d.get("DELIVERED") ?? 0) +
    (d.get("OPENED") ?? 0) +
    (d.get("REPLIED") ?? 0);
  const emailsDelivered = confirmedDelivered + emailsEstimatedDelivered;

  return {
    leadsTotal,
    messagesGenerated:
      (a.get("APPROVED") ?? 0) +
      (a.get("PENDING") ?? 0) +
      (a.get("REJECTED") ?? 0),
    messagesApproved: a.get("APPROVED") ?? 0,
    messagesPending: a.get("PENDING") ?? 0,
    messagesRejected: a.get("REJECTED") ?? 0,
    emailsQueued: d.get("QUEUED") ?? 0,
    emailsSent,
    emailsDelivered,
    emailsEstimatedDelivered,
    emailsDeliveredLabel: formatDeliveredLabel(emailsEstimatedDelivered),
    emailsOpened,
    emailsReplied: d.get("REPLIED") ?? 0,
    emailsBounced: d.get("BOUNCED") ?? 0,
    activeJob: activeJob ?? null,
  };
}

export async function getCampaignPreflight(id: string, orgId: string) {
  const campaign = await prisma.campaign.findFirst({
    where: { id, orgId, deletedAt: null },
    select: {
      id: true,
      senderMailboxId: true,
      senderDomainId: true,
      linkedInAccountId: true,
      senderMailbox: {
        select: {
          id: true,
          health: true,
          emailAddress: true,
          spfValid: true,
          dkimValid: true,
          dmarcValid: true,
          dkimSelector: true,
          dnsCheckedAt: true,
        }
      },
      senderMailboxes: {
        select: {
          id: true,
          health: true,
          emailAddress: true,
          spfValid: true,
          dkimValid: true,
          dmarcValid: true,
          dkimSelector: true,
          dnsCheckedAt: true,
        }
      },
      senderDomain: {
        select: {
          id: true,
          health: true,
          domain: true,
          spfValid: true,
          dkimValid: true,
          dmarcValid: true,
          dkimSelector: true,
          dkimPublicKey: true,
          dnsCheckedAt: true,
        }
      },
      linkedInAccount: {
        select: {
          id: true,
          name: true,
        }
      }
    }
  });

  if (!campaign) {
    throw new NotFoundError("Campaign");
  }

  const [leadCount, sequenceSteps] = await Promise.all([
    prisma.lead.count({ where: { campaignId: id, deletedAt: null } }),
    prisma.sequenceStep.findMany({
      where: { campaignId: id },
      orderBy: { stepIndex: "asc" },
      select: {
        stepIndex: true,
        channel: true,
        trigger: true,
        delayDays: true,
        subjectTemplate: true,
        messageTemplate: true,
      },
    }),
  ]);

  const sequenceError = validateSequenceSteps(sequenceSteps);

  // If cached DNS state on the domain or mailbox is missing, invalid, or still using the
  // default selector / missing dkimPublicKey, run live DNS verification so preflight reflects
  // current DNS state and persists the discovered selector + public key to PostgreSQL.
  const DNS_STALE_MS = 24 * 60 * 60 * 1000;
  let domainDns = campaign.senderDomain
    ? {
      spfValid: !!campaign.senderDomain.spfValid,
      dkimValid: !!campaign.senderDomain.dkimValid,
      dmarcValid: !!campaign.senderDomain.dmarcValid,
      dkimSelector: campaign.senderDomain.dkimSelector,
    }
    : null;

  const configuredMailboxes = (() => {
    const seen = new Set<string>();
    const list: NonNullable<typeof campaign.senderMailbox>[] = [];
    for (const mb of [campaign.senderMailbox, ...(campaign.senderMailboxes ?? [])]) {
      if (mb && !seen.has(mb.id)) {
        seen.add(mb.id);
        list.push(mb);
      }
    }
    return list;
  })();
  const primaryMailbox = campaign.senderMailbox ?? configuredMailboxes[0] ?? null;

  let mailboxDns = primaryMailbox
    ? {
      spfValid: !!primaryMailbox.spfValid,
      dkimValid: !!primaryMailbox.dkimValid,
      dmarcValid: !!primaryMailbox.dmarcValid,
      dkimSelector: primaryMailbox.dkimSelector,
    }
    : null;

  if (campaign.senderDomain) {
    const isStale =
      !campaign.senderDomain.dnsCheckedAt ||
      Date.now() - new Date(campaign.senderDomain.dnsCheckedAt).getTime() > DNS_STALE_MS;
    const needsDomainRefresh =
      isStale ||
      !campaign.senderDomain.spfValid ||
      !campaign.senderDomain.dkimValid ||
      !campaign.senderDomain.dmarcValid ||
      !campaign.senderDomain.dkimSelector ||
      campaign.senderDomain.dkimSelector === "default" ||
      !campaign.senderDomain.dkimPublicKey ||
      (primaryMailbox &&
        (!primaryMailbox.dkimSelector ||
          primaryMailbox.dkimSelector === "default" ||
          primaryMailbox.dkimSelector !== campaign.senderDomain.dkimSelector ||
          !primaryMailbox.dkimValid));

    if (needsDomainRefresh) {
      try {
        const live = await verifySenderDomainDnsInternal(campaign.senderDomain.id);
        domainDns = {
          spfValid: live.spfValid,
          dkimValid: live.dkimValid,
          dmarcValid: live.dmarcValid,
          dkimSelector: live.dkimSelector,
        };
        if (mailboxDns) {
          mailboxDns = {
            spfValid: live.spfValid,
            dkimValid: live.dkimValid,
            dmarcValid: live.dmarcValid,
            dkimSelector: live.dkimSelector,
          };
        }
      } catch (err) {
        logger.warn({ err, campaignId: id, domainId: campaign.senderDomain.id }, "[preflight] Live domain DNS refresh failed; falling back to cached state");
      }
    }
  } else if (primaryMailbox) {
    const isStale =
      !primaryMailbox.dnsCheckedAt ||
      Date.now() - new Date(primaryMailbox.dnsCheckedAt).getTime() > DNS_STALE_MS;
    const needsMailboxRefresh =
      isStale ||
      !primaryMailbox.spfValid ||
      !primaryMailbox.dkimValid ||
      !primaryMailbox.dmarcValid ||
      !primaryMailbox.dkimSelector ||
      primaryMailbox.dkimSelector === "default";

    if (needsMailboxRefresh) {
      try {
        const live = await verifyMailboxDns(primaryMailbox.id, "SYSTEM");
        mailboxDns = {
          spfValid: live.spfValid,
          dkimValid: live.dkimValid,
          dmarcValid: live.dmarcValid,
          dkimSelector: live.dkimSelector,
        };
      } catch (err) {
        logger.warn({ err, campaignId: id, mailboxId: primaryMailbox.id }, "[preflight] Live mailbox DNS refresh failed; falling back to cached state");
      }
    }
  }

  const hasMailboxPool = configuredMailboxes.length > 0;
  const checks = {
    leads: {
      valid: leadCount > 0,
      count: leadCount,
    },
    sequence: {
      valid: sequenceError === null,
      count: sequenceSteps.length,
      error: sequenceError,
    },
    sender: {
      configured: !!(hasMailboxPool || campaign.senderDomainId || campaign.linkedInAccountId),
      type: hasMailboxPool ? "mailbox" : campaign.senderDomainId ? "domain" : campaign.linkedInAccountId ? "linkedin" : "none",
      valid: false,
      details: null as Record<string, unknown> | null,
    },
    dns: {
      valid: false,
      spf: false,
      dkim: false,
      dmarc: false,
    }
  };

  if (primaryMailbox) {
    const eligibleMailboxes = configuredMailboxes.filter(
      (mb) => mb.health === "HEALTHY" || mb.health === "WARNING",
    );
    const displayMailbox = eligibleMailboxes[0] ?? primaryMailbox;
    const healthOk = eligibleMailboxes.length > 0;
    checks.sender.valid = healthOk;
    checks.sender.details = {
      id: displayMailbox.id,
      email: displayMailbox.emailAddress,
      health: displayMailbox.health,
      poolSize: configuredMailboxes.length,
    };
    const effectiveDns = domainDns ?? mailboxDns;
    if (effectiveDns) {
      checks.dns.spf = !!effectiveDns.spfValid;
      checks.dns.dkim = !!effectiveDns.dkimValid;
      checks.dns.dmarc = !!effectiveDns.dmarcValid;
      checks.dns.valid = checks.dns.spf && checks.dns.dkim && checks.dns.dmarc;
    }
  } else if (campaign.senderDomain && domainDns) {
    const domain = campaign.senderDomain;
    const healthOk = domain.health === "HEALTHY" || domain.health === "WARNING";
    checks.sender.valid = healthOk;
    checks.sender.details = { id: domain.id, domain: domain.domain, health: domain.health };
    checks.dns.spf = !!domainDns.spfValid;
    checks.dns.dkim = !!domainDns.dkimValid;
    checks.dns.dmarc = !!domainDns.dmarcValid;
    checks.dns.valid = checks.dns.spf && checks.dns.dkim && checks.dns.dmarc;
  } else if (campaign.linkedInAccount) {
    checks.sender.valid = true;
    checks.sender.details = { id: campaign.linkedInAccount.id, name: campaign.linkedInAccount.name, health: "HEALTHY" };
    checks.dns.valid = true;
  }

  const ready = checks.leads.valid && checks.sequence.valid && checks.sender.valid && checks.dns.valid;

  return { ready, checks };
}