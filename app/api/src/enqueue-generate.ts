import { prisma } from "./lib/prisma";
import { emailGenerationQueue } from "./modules/gemini/campaign.queue";
import { evaluateEmailGenerationEligibility } from "./lib/email-verification";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function out(line: string): void {
  process.stdout.write(`${line}\n`);
}

async function main(): Promise<number> {
  const campaignId = arg("--campaign");
  if (!campaignId) {
    out("Usage: enqueue-generate.ts --campaign <id> [--dry-run]");
    return 1;
  }
  const dryRun = process.argv.includes("--dry-run");

  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { qualificationThreshold: true, catchAllPolicy: true, linkedInAccountId: true },
  });
  if (!campaign) {
    out("Campaign not found");
    return 1;
  }

  const candidates = await prisma.lead.findMany({
    where: {
      campaignId,
      deletedAt: null,
      emailStatus: "FOUND",
      recommendedAction: { not: "DISQUALIFY" },
      outreachMessages: { none: {} },
      qualificationScore: { gte: campaign.qualificationThreshold ?? 0.5 },
    },
    select: {
      email: true,
      emailStatus: true,
      emailVerified: true,
      emailVerifiedAddress: true,
      emailVerifiedAt: true,
      emailVerificationProvider: true,
      emailValidationStatus: true,
      emailCatchAll: true,
    },
  });

  const now = new Date();
  const eligible = candidates.filter(
    (lead) =>
      evaluateEmailGenerationEligibility({
        lead,
        isLinkedInCampaign: Boolean(campaign.linkedInAccountId),
        catchAllPolicy: campaign.catchAllPolicy,
        now,
      }).allowed,
  );
  out(`Scored FOUND leads without messages: ${candidates.length}, generation-eligible: ${eligible.length}`);
  if (dryRun || eligible.length === 0) return 0;

  await emailGenerationQueue.add(
    "run-generate",
    { campaignId },
    {
      jobId: `run-generate-${campaignId}-manual-${Date.now()}`,
      removeOnComplete: { age: 300 },
      removeOnFail: { age: 3600 },
    },
  );
  out("Enqueued run-generate");
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await emailGenerationQueue.close();
    await prisma.$disconnect();
    process.exit(process.exitCode ?? 0);
  });
