import { prisma } from "../prisma";
import { redis } from "../ioredis";
import { closeProbeQueues, enqueueEmailProbe } from "./email-probe.queue";

/**
 * Hands every lead stuck in PENDING_VERIFICATION (including ones whose retries are
 * "exhausted") to the probe fleet. The fleet answers through the normal verify-retry job.
 *
 *   probe:backfill                  all of them
 *   probe:backfill -- --limit 500   first 500
 *   probe:backfill -- --dry-run     count only
 */

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const limit = arg("--limit") ? Number(arg("--limit")) : Infinity;
  const pageSize = 500;

  let cursor: string | undefined;
  let seen = 0;
  let queued = 0;
  let failed = 0;

  while (seen < limit) {
    const leads = await prisma.lead.findMany({
      where: { emailStatus: "PENDING_VERIFICATION", email: { not: null }, deletedAt: null },
      select: { id: true, email: true, campaignId: true },
      orderBy: { id: "asc" },
      take: Math.min(pageSize, limit - seen),
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (leads.length === 0) break;
    cursor = leads[leads.length - 1].id;
    seen += leads.length;

    if (!dryRun) {
      for (const lead of leads) {
        try {
          await enqueueEmailProbe({
            email: lead.email as string,
            leadId: lead.id,
            campaignId: lead.campaignId ?? undefined,
            reason: "backfill",
            delayMs: Math.floor(Math.random() * 60_000), // spread the first wave
            dedupeKey: "backfill",
          });
          queued++;
        } catch {
          failed++;
        }
      }
      await sleep(200);
    }
  }

  // eslint-disable-next-line no-console
  console.log(dryRun ? `Would queue ${seen} leads.` : `Queued ${queued} of ${seen} leads (${failed} failed).`);
}

main()
  .catch((err) => {
    // eslint-disable-next-line no-console
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeProbeQueues();
    await prisma.$disconnect?.();
    redis.disconnect?.();
    process.exit(process.exitCode ?? 0);
  });
