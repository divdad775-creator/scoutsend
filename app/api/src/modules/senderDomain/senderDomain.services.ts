import { z } from "zod";
import { Prisma, OrgRole } from "@prisma/client";

import { prisma } from "../../lib/prisma";
import {
  NotFoundError,
  ForbiddenError,
  ConflictError,
} from "../../lib/errors";
import { logger } from "../../lib/logger";
import {
  DNS_LOOKUP_TIMEOUT_MS,
  TRANSIENT_DNS_CODES,
  COMMON_DKIM_SELECTORS,
  DnsResolver,
  DnsFieldResult,
  DkimVerificationResult,
  defaultDnsResolver,
  isTransientDnsError,
  withDnsTimeout,
  getParentDomain,
  checkSpf,
  checkDkim,
  verifyDkimForDomain,
  checkDmarc,
} from "../../lib/domains/dkim-verification";

import {
  createSenderDomainSchema,
  updateSenderDomainSchema,
  getSenderDomainsQuerySchema,
} from "./senderDomain.schema";

export {
  DNS_LOOKUP_TIMEOUT_MS,
  TRANSIENT_DNS_CODES,
  COMMON_DKIM_SELECTORS,
  isTransientDnsError,
  withDnsTimeout,
  getParentDomain,
  checkSpf,
  checkDkim,
  verifyDkimForDomain,
  checkDmarc,
};
export type { DnsResolver, DnsFieldResult, DkimVerificationResult };

// ─── Role constants ───────────────────────────────────────────────────────────
const WRITE_ROLES: OrgRole[] = [OrgRole.OWNER, OrgRole.ADMIN, OrgRole.MEMBER];
const DELETE_ROLES: OrgRole[] = [OrgRole.OWNER, OrgRole.ADMIN];

// ─── Prisma include ───────────────────────────────────────────────────────────
const DOMAIN_INCLUDE = {
  _count: {
    select: {
      campaigns: true,
    },
  },
} satisfies Prisma.SenderDomainInclude;

// ─── Internal types ───────────────────────────────────────────────────────────
export type DnsVerifiableDomain = {
  id: string;
  domain: string;
  dkimSelector: string | null;
  spfValid: boolean | null;
  dkimValid: boolean | null;
  dmarcValid: boolean | null;
  orgId?: string | null;
  createdById?: string;
};

// ─── Authorization ────────────────────────────────────────────────────────────
async function getDomainOrThrow(
  id: string,
  userId: string,
  orgId?: string,
  requiredRoles: OrgRole[] = WRITE_ROLES
) {
  const domain = await prisma.senderDomain.findUnique({
    where: { id },
  });

  if (!domain) {
    throw new NotFoundError("Sender domain");
  }

  // Organization-owned domain
  if (domain.orgId) {
    if (orgId && domain.orgId !== orgId) {
      throw new ForbiddenError();
    }

    const membership = await prisma.organizationMember.findUnique({
      where: {
        orgId_userId: {
          orgId: domain.orgId,
          userId,
        },
      },
      select: { role: true },
    });

    if (!membership || !requiredRoles.includes(membership.role)) {
      throw new ForbiddenError();
    }

    return domain;
  }

  // Personal domain (orgId === null)
  if (domain.createdById !== userId) {
    throw new ForbiddenError();
  }

  return domain;
}

// ─── CRUD ─────────────────────────────────────────────────────────────────────
export async function createSenderDomain(
  data: z.infer<typeof createSenderDomainSchema>,
  createdById: string,
  orgId?: string
) {
  try {
    return await prisma.senderDomain.create({
      data: {
        ...data,
        createdById,
        orgId,
      },
      include: DOMAIN_INCLUDE,
    });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      throw new ConflictError(
        `Domain ${data.domain} is already registered`
      );
    }
    throw err;
  }
}

export async function getSenderDomains(
  query: z.infer<typeof getSenderDomainsQuerySchema>,
  userId: string,
  orgId?: string
) {
  const { health, warmupEnabled, page, limit } = query;
  const skip = (page - 1) * limit;

  const where: Prisma.SenderDomainWhereInput = {
    OR: [
      ...(orgId ? [{ orgId }] : []),
      {
        orgId: null,
        createdById: userId,
      },
    ],
    ...(health && { health }),
    ...(warmupEnabled !== undefined && { warmupEnabled }),
  };

  const [domains, total] = await prisma.$transaction([
    prisma.senderDomain.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
      include: DOMAIN_INCLUDE,
    }),
    prisma.senderDomain.count({ where }),
  ]);

  return {
    data: domains,
    meta: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  };
}

export async function getSenderDomainById(
  id: string,
  userId: string,
  orgId?: string
) {
  await getDomainOrThrow(id, userId, orgId);

  return prisma.senderDomain.findUnique({
    where: { id },
    include: {
      campaigns: {
        orderBy: { createdAt: "desc" },
        take: 50,
        select: {
          id: true,
          name: true,
          status: true,
          dailySendLimit: true,
        },
      },
      deliverabilityEvents: {
        orderBy: { createdAt: "desc" },
        take: 50,
        select: {
          id: true,
          type: true,
          severity: true,
          metadata: true,
          createdAt: true,
        },
      },
      _count: {
        select: { campaigns: true },
      },
    },
  });
}

export async function updateSenderDomain(
  id: string,
  userId: string,
  data: z.infer<typeof updateSenderDomainSchema>,
  orgId?: string
) {
  await getDomainOrThrow(id, userId, orgId);

  return prisma.senderDomain.update({
    where: { id },
    data,
    include: DOMAIN_INCLUDE,
  });
}

export async function deleteSenderDomain(
  id: string,
  userId: string,
  orgId?: string
) {
  await getDomainOrThrow(id, userId, orgId, DELETE_ROLES);

  const activeCampaigns = await prisma.campaign.count({
    where: {
      senderDomainId: id,
      status: {
        in: [
          "RESEARCHING",
          "GENERATING",
          "REVIEW",
          "QUEUED",
          "SENDING",
          "PAUSED",
        ],
      },
    },
  });

  if (activeCampaigns > 0) {
    throw new ConflictError(
      "Cannot delete a domain with active campaigns"
    );
  }

  return prisma.senderDomain.delete({ where: { id } });
}

export async function resetDailyCount(
  id: string,
  userId: string,
  orgId?: string
) {
  await getDomainOrThrow(id, userId, orgId);

  return prisma.senderDomain.update({
    where: { id },
    data: {
      currentSent: 0,
      lastResetAt: new Date(),
    },
  });
}

export interface DomainDnsPersistence {
  updateDomainDns(id: string, data: Prisma.SenderDomainUpdateInput): Promise<unknown>;
  syncMatchingMailboxesDns(
    domain: { domain: string; orgId?: string | null; createdById?: string },
    data: Prisma.SenderMailboxUpdateManyMutationInput
  ): Promise<unknown>;
}

const defaultDomainDnsPersistence: DomainDnsPersistence = {
  updateDomainDns: (id, data) =>
    prisma.senderDomain.update({ where: { id }, data }),
  syncMatchingMailboxesDns: (domain, data) => {
    const scopeClauses: Prisma.SenderMailboxWhereInput[] = [];
    if (domain.orgId) scopeClauses.push({ orgId: domain.orgId });
    if (domain.createdById) scopeClauses.push({ createdById: domain.createdById });
    const scopeWhere: Prisma.SenderMailboxWhereInput =
      scopeClauses.length > 0 ? { OR: scopeClauses } : { orgId: null };
    return prisma.senderMailbox.updateMany({
      where: {
        ...scopeWhere,
        emailAddress: { endsWith: `@${domain.domain}`, mode: "insensitive" },
      },
      data,
    });
  },
};

// ─── Verification orchestration ───────────────────────────────────────────────
export async function runDnsVerification(
  domain: DnsVerifiableDomain,
  resolver: DnsResolver = defaultDnsResolver,
  persistence: DomainDnsPersistence = defaultDomainDnsPersistence
) {
  const [spfResult, dkimResult, dmarcResult] = await Promise.allSettled([
    checkSpf(domain.domain, resolver),
    verifyDkimForDomain(domain.domain, domain.dkimSelector, resolver),
    checkDmarc(domain.domain, resolver),
  ]);

  const fallback: DnsFieldResult = { value: null, checked: false };
  const dkimFallback: DkimVerificationResult = {
    value: null,
    checked: false,
    selector: null,
  };

  const spf = spfResult.status === "fulfilled" ? spfResult.value : fallback;
  const dkim = dkimResult.status === "fulfilled" ? dkimResult.value : dkimFallback;
  const dmarc = dmarcResult.status === "fulfilled" ? dmarcResult.value : fallback;

  if (spfResult.status === "rejected") {
    logger.error({ err: spfResult.reason, domain: domain.domain, record: "SPF" }, "[dns] unexpected lookup failure");
  }

  if (dkimResult.status === "rejected") {
    logger.error({ err: dkimResult.reason, domain: domain.domain, record: "DKIM" }, "[dns] unexpected lookup failure");
  }

  if (dmarcResult.status === "rejected") {
    logger.error({ err: dmarcResult.reason, domain: domain.domain, record: "DMARC" }, "[dns] unexpected lookup failure");
  }

  const dnsCheckedAt = new Date();
  const discoveredSelector = dkim.value === true && dkim.selector ? dkim.selector : null;
  const discoveredPublicKey = dkim.value === true && dkim.publicKey ? dkim.publicKey : null;

  const updateData: Prisma.SenderDomainUpdateInput = {
    dnsCheckedAt,
    ...(spf.value !== null && { spfValid: spf.value }),
    ...(dkim.value !== null && { dkimValid: dkim.value }),
    ...(dmarc.value !== null && { dmarcValid: dmarc.value }),
    ...(discoveredSelector && { dkimSelector: discoveredSelector }),
    ...(dkim.value !== null && { dkimPublicKey: discoveredPublicKey }),
  };

  await persistence.updateDomainDns(domain.id, updateData);

  const mailboxUpdateData: Prisma.SenderMailboxUpdateManyMutationInput = {
    dnsCheckedAt,
    ...(spf.value !== null && { spfValid: spf.value }),
    ...(dkim.value !== null && { dkimValid: dkim.value }),
    ...(dmarc.value !== null && { dmarcValid: dmarc.value }),
    ...(discoveredSelector && { dkimSelector: discoveredSelector }),
  };
  await persistence.syncMatchingMailboxesDns(domain, mailboxUpdateData);

  return {
    spfValid: spf.value ?? domain.spfValid ?? false,
    dkimValid: dkim.value ?? domain.dkimValid ?? false,
    dmarcValid: dmarc.value ?? domain.dmarcValid ?? false,
    dkimSelector: discoveredSelector ?? domain.dkimSelector ?? null,
    dkimPublicKey: discoveredPublicKey,
    dnsCheckedAt,
    inconclusive: {
      spf: !spf.checked,
      dkim: !dkim.checked,
      dmarc: !dmarc.checked,
    },
  };
}

// ─── Public DNS verification entry points ─────────────────────────────────────

/** User-triggered verification — enforces full ownership check unless SYSTEM. */
export async function verifySenderDomainDns(
  id: string,
  userId: string,
  orgId?: string
) {
  const domain =
    userId === "SYSTEM"
      ? await prisma.senderDomain.findUnique({ where: { id } })
      : await getDomainOrThrow(id, userId, orgId);
  if (!domain) throw new NotFoundError("Sender domain");
  return runDnsVerification(domain);
}

/** Internal/backend-triggered verification — bypasses ownership check. */
export async function verifySenderDomainDnsInternal(id: string) {
  const domain = await prisma.senderDomain.findUnique({ where: { id } });
  if (!domain) throw new NotFoundError("Sender domain");
  return runDnsVerification(domain);
}

/** Read cached DNS status without performing a live lookup. */
export async function getCachedDnsStatus(id: string) {
  const domain = await prisma.senderDomain.findUnique({
    where: { id },
    select: {
      spfValid: true,
      dkimValid: true,
      dmarcValid: true,
      dnsCheckedAt: true,
    },
  });

  if (!domain) throw new NotFoundError("Sender domain");
  return domain;
}