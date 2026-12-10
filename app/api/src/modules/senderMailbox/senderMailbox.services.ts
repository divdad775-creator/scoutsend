import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { NotFoundError, ForbiddenError, ConflictError } from "../../lib/errors";
import { HttpError } from "../../lib/errors/http-error";
import { logger } from "../../lib/logger";
import { createMailProvider, MailboxCredentials } from "../../lib/mail";
import { redis } from "../../lib/ioredis";
import {
  checkSpf,
  verifyDkimForDomain,
  checkDmarc,
  defaultDnsResolver,
  DnsResolver,
  DnsFieldResult,
  DkimVerificationResult,
} from "../../lib/domains/dkim-verification";

import {
  createSenderMailboxSchema,
  getSenderMailboxesQuerySchema,
  updateSenderMailboxSchema,
} from "./senderMailbox.schema";
import { decryptMailboxCredentials, encryptJson } from "../../lib/mail/crypto";


async function getMailboxOrThrow(id: string, userId: string, orgId?: string) {
  const mailbox = await prisma.senderMailbox.findUnique({ where: { id } });
  if (!mailbox) throw new NotFoundError("Sender mailbox");
  if (mailbox.orgId && orgId && mailbox.orgId === orgId) return mailbox;
  if (mailbox.createdById !== userId) throw new ForbiddenError();
  return mailbox;
}


function createProviderForMailbox(mailboxId: string, creds: MailboxCredentials) {
  return createMailProvider(creds, {
    outlook:
      creds.type === "OUTLOOK"
        ? {
          mailboxId,
          redis,
          onTokenRotation: async (refreshToken) => {
            await prisma.senderMailbox.update({
              where: { id: mailboxId },
              data: {
                credentials: encryptJson({
                  ...creds,
                  refreshToken,
                }),
              },
            });
          },
        }
        : undefined,
  });
}

export async function createSenderMailbox(
  data: z.infer<typeof createSenderMailboxSchema>,
  createdById: string,
  orgId?: string
) {
  const provider = createMailProvider(data.credentials as MailboxCredentials);
  const ok = await provider.verify();
  if (!ok) {
    throw new HttpError(
      422,
      "Mailbox verification failed",
      "MAILBOX_VERIFY_FAILED",
      "Could not connect to the mailbox with the provided credentials. Please check your settings and try again."
    );
  }

  const sendingDomain = data.emailAddress.split("@")[1]?.toLowerCase();
  const existingDomain = sendingDomain
    ? await prisma.senderDomain.findFirst({
      where: {
        domain: sendingDomain,
        ...(orgId ? { OR: [{ orgId }, { createdById }] } : { createdById }),
      },
      select: {
        dkimSelector: true,
        spfValid: true,
        dkimValid: true,
        dmarcValid: true,
        dnsCheckedAt: true,
      },
    })
    : null;

  const effectiveDkimSelector =
    data.dkimSelector && data.dkimSelector !== "default"
      ? data.dkimSelector
      : existingDomain?.dkimSelector ?? data.dkimSelector;

  try {
    return await prisma.senderMailbox.create({
      data: {
        label: data.label,
        emailAddress: data.emailAddress,
        providerType: data.credentials.type,
        credentials: encryptJson(data.credentials),
        dailyLimit: data.dailyLimit,
        baseDailyLimit: data.dailyLimit,
        warmupEnabled: data.warmupEnabled,
        warmupStartedAt: data.warmupEnabled ? new Date() : null,
        ...(effectiveDkimSelector ? { dkimSelector: effectiveDkimSelector } : {}),
        ...(existingDomain
          ? {
            spfValid: existingDomain.spfValid,
            dkimValid: existingDomain.dkimValid,
            dmarcValid: existingDomain.dmarcValid,
            dnsCheckedAt: existingDomain.dnsCheckedAt,
          }
          : {}),
        createdById,
        orgId,
      },
    });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      throw new ConflictError(
        `A mailbox with the address ${data.emailAddress} is already registered to your account`
      );
    }
    throw err;
  }
}

export async function getSenderMailboxes(
  query: z.infer<typeof getSenderMailboxesQuerySchema>,
  userId: string,
  orgId?: string
) {
  const { page, limit, providerType, health } = query;
  const skip = (page - 1) * limit;

  const where: Prisma.SenderMailboxWhereInput = {
    ...(orgId ? { OR: [{ orgId }, { createdById: userId }] } : { createdById: userId }),
    ...(providerType && { providerType }),
    ...(health && { health }),
  };

  const [mailboxes, total] = await prisma.$transaction([
    prisma.senderMailbox.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
      select: {
        id: true,
        label: true,
        emailAddress: true,
        providerType: true,
        dailyLimit: true,
        currentSent: true,
        totalSent: true,
        warmupEnabled: true,
        health: true,
        bounceRate: true,
        complaintRate: true,
        reputationScore: true,
        lastReplyCheckedAt: true,
        createdAt: true,
        updatedAt: true,
        calendlyToken: true,
        _count: { select: { campaigns: true } },
      },
    }),
    prisma.senderMailbox.count({ where }),
  ]);

  return {
    data: mailboxes.map(({ calendlyToken, ...m }) => ({
      ...m,
      calendlyConnected: calendlyToken !== null,
    })),
    meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
}

export async function getSenderMailboxById(id: string, userId: string, orgId?: string) {
  await getMailboxOrThrow(id, userId, orgId);

  return prisma.senderMailbox.findUnique({
    where: { id },
    select: {
      id: true,
      label: true,
      emailAddress: true,
      providerType: true,
      dailyLimit: true,
      currentSent: true,
      totalSent: true,
      warmupEnabled: true,
      health: true,
      bounceRate: true,
      complaintRate: true,
      reputationScore: true,
      lastReplyCheckedAt: true,
      createdAt: true,
      updatedAt: true,
      calendlyToken: true,
      campaigns: {
        orderBy: { createdAt: "desc" },
        select: { id: true, name: true, status: true, dailySendLimit: true },
      },
      _count: { select: { campaigns: true } },
    },
  }).then((mailbox) => {
    if (!mailbox) return null;
    const { calendlyToken, ...rest } = mailbox;
    return { ...rest, calendlyConnected: calendlyToken !== null };
  });
}

export async function updateSenderMailbox(
  id: string,
  userId: string,
  data: z.infer<typeof updateSenderMailboxSchema>,
  orgId?: string
) {
  await getMailboxOrThrow(id, userId, orgId);

  const updateData: Prisma.SenderMailboxUpdateInput = {};
  if (data.label !== undefined) updateData.label = data.label;
  if (data.dailyLimit !== undefined) {
    updateData.dailyLimit = data.dailyLimit;
    updateData.baseDailyLimit = data.dailyLimit;
  }
  if (data.warmupEnabled !== undefined) {
    updateData.warmupEnabled = data.warmupEnabled;
    updateData.warmupStartedAt = data.warmupEnabled ? new Date() : null;
  }
  if (data.dkimSelector !== undefined) {
    updateData.dkimSelector = data.dkimSelector;
  }
  if (data.credentials !== undefined) {
    const provider = createMailProvider(data.credentials as MailboxCredentials);
    const ok = await provider.verify();
    if (!ok) {
      throw new Error("Could not connect to the mailbox with the updated credentials.");
    }
    updateData.credentials = encryptJson(data.credentials);
    updateData.providerType = data.credentials.type;
  }

  return prisma.senderMailbox.update({ where: { id }, data: updateData });
}

export async function deleteSenderMailbox(id: string, userId: string, orgId?: string) {
  await getMailboxOrThrow(id, userId, orgId);

  const active = await prisma.campaign.count({
    where: {
      senderMailboxId: id,
      status: { in: ["RESEARCHING", "GENERATING", "REVIEW", "QUEUED", "SENDING"] },
    },
  });

  if (active > 0) {
    throw new Error("Cannot delete a mailbox with active campaigns");
  }

  return prisma.senderMailbox.delete({ where: { id } });
}

export async function verifyMailboxConnection(id: string, userId: string, orgId?: string) {
  const mailbox = await getMailboxOrThrow(id, userId, orgId);
  const creds = decryptMailboxCredentials<MailboxCredentials>(mailbox.credentials, `mailbox:${mailbox.id}`);
  const provider = createProviderForMailbox(id, creds);
  const ok = await provider.verify();
  return { connected: ok };
}

export async function resetMailboxDailyCount(id: string, userId: string, orgId?: string) {
  await getMailboxOrThrow(id, userId, orgId);
  return prisma.senderMailbox.update({ where: { id }, data: { currentSent: 0 } });
}

export type DnsVerifiableMailbox = {
  id: string;
  emailAddress: string;
  dkimSelector: string | null;
  spfValid: boolean | null;
  dkimValid: boolean | null;
  dmarcValid: boolean | null;
  orgId: string | null;
  createdById: string;
};

export interface MailboxDnsPersistence {
  findDomainByName(domain: string): Promise<{
    id: string;
    dkimSelector: string | null;
    spfValid: boolean | null;
    dkimValid: boolean | null;
    dmarcValid: boolean | null;
    orgId: string | null;
    createdById: string;
  } | null>;
  updateMailboxDns(id: string, data: Prisma.SenderMailboxUpdateInput): Promise<unknown>;
  updateDomainDns(id: string, data: Prisma.SenderDomainUpdateInput): Promise<unknown>;
}

const defaultMailboxDnsPersistence: MailboxDnsPersistence = {
  findDomainByName: (domain) =>
    prisma.senderDomain.findUnique({
      where: { domain },
      select: {
        id: true,
        dkimSelector: true,
        spfValid: true,
        dkimValid: true,
        dmarcValid: true,
        orgId: true,
        createdById: true,
      },
    }),
  updateMailboxDns: (id, data) =>
    prisma.senderMailbox.update({ where: { id }, data }),
  updateDomainDns: (id, data) =>
    prisma.senderDomain.update({ where: { id }, data }),
};

export async function runMailboxDnsVerification(
  mailbox: DnsVerifiableMailbox,
  resolver: DnsResolver = defaultDnsResolver,
  persistence: MailboxDnsPersistence = defaultMailboxDnsPersistence
) {
  const sendingDomain = mailbox.emailAddress.split("@")[1]?.toLowerCase();

  if (!sendingDomain) {
    throw new Error(
      `SenderMailbox ${mailbox.id} has an invalid emailAddress — cannot extract domain for DNS verification`
    );
  }

  const domainRecord = await persistence.findDomainByName(sendingDomain);
  const canUpdateDomainRecord =
    !!domainRecord &&
    ((domainRecord.orgId && mailbox.orgId && domainRecord.orgId === mailbox.orgId) ||
      (!domainRecord.orgId && !mailbox.orgId && domainRecord.createdById === mailbox.createdById) ||
      (domainRecord.createdById === mailbox.createdById &&
        (!domainRecord.orgId || !mailbox.orgId)));

  // Prefer an explicit non-"default" selector configured on the mailbox, or inherit from domain
  const preferredSelector =
    mailbox.dkimSelector && mailbox.dkimSelector !== "default"
      ? mailbox.dkimSelector
      : (canUpdateDomainRecord ? domainRecord.dkimSelector : null) ?? mailbox.dkimSelector;

  const [spfResult, dkimResult, dmarcResult] = await Promise.allSettled([
    checkSpf(sendingDomain, resolver),
    verifyDkimForDomain(sendingDomain, preferredSelector, resolver),
    checkDmarc(sendingDomain, resolver),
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
    logger.error({ err: spfResult.reason, sendingDomain, record: "SPF" }, "[mailbox.dns] unexpected lookup failure");
  }
  if (dkimResult.status === "rejected") {
    logger.error({ err: dkimResult.reason, sendingDomain, record: "DKIM" }, "[mailbox.dns] unexpected lookup failure");
  }
  if (dmarcResult.status === "rejected") {
    logger.error({ err: dmarcResult.reason, sendingDomain, record: "DMARC" }, "[mailbox.dns] unexpected lookup failure");
  }

  const dnsCheckedAt = new Date();
  const discoveredSelector = dkim.value === true && dkim.selector ? dkim.selector : null;

  await persistence.updateMailboxDns(mailbox.id, {
    dnsCheckedAt,
    ...(spf.value !== null && { spfValid: spf.value }),
    ...(dkim.value !== null && { dkimValid: dkim.value }),
    ...(dmarc.value !== null && { dmarcValid: dmarc.value }),
    ...(discoveredSelector && { dkimSelector: discoveredSelector }),
  });

  if (canUpdateDomainRecord && domainRecord) {
    await persistence.updateDomainDns(domainRecord.id, {
      dnsCheckedAt,
      ...(spf.value !== null && { spfValid: spf.value }),
      ...(dkim.value !== null && { dkimValid: dkim.value }),
      ...(dmarc.value !== null && { dmarcValid: dmarc.value }),
      ...(discoveredSelector && { dkimSelector: discoveredSelector }),
      ...(dkim.value !== null && {
        dkimPublicKey: dkim.value === true ? (dkim.publicKey ?? null) : null,
      }),
    });
  }

  return {
    sendingDomain,
    spfValid: spf.value ?? mailbox.spfValid ?? (canUpdateDomainRecord ? domainRecord?.spfValid : null) ?? false,
    dkimValid: dkim.value ?? mailbox.dkimValid ?? (canUpdateDomainRecord ? domainRecord?.dkimValid : null) ?? false,
    dmarcValid: dmarc.value ?? mailbox.dmarcValid ?? (canUpdateDomainRecord ? domainRecord?.dmarcValid : null) ?? false,
    dkimSelector: discoveredSelector ?? preferredSelector ?? null,
    dnsCheckedAt,
    inconclusive: {
      spf: !spf.checked,
      dkim: !dkim.checked,
      dmarc: !dmarc.checked,
    },
  };
}

export async function verifyMailboxDns(
  id: string,
  userId: string,
  orgId?: string
) {
  const mailbox = userId === "SYSTEM"
    ? await prisma.senderMailbox.findUnique({ where: { id } })
    : await getMailboxOrThrow(id, userId, orgId);

  if (!mailbox) throw new NotFoundError("Sender mailbox");

  return runMailboxDnsVerification(mailbox);
}