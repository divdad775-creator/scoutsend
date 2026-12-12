import { Queue } from "bullmq";
import IORedis from "ioredis";

const DEFAULT_QUEUES = [
  "audit-logs",
  "campaign-maintenance",
  "campaign-orchestration",
  "campaign-realtime",
  "campaign-send",
  "company-scrape",
  "crm-sync",
  "delivery-webhook",
  "email-enrichment",
  "email-generate",
  "email-verification",
  "lead-research",
  "lead-score",
  "lead-signal-accelerate",
  "learning-process",
  "linkedin-outreach",
  "mail-poll",
  "seed-warmup",
];

const expected = process.env.EXPECTED_QUEUES
  ? process.env.EXPECTED_QUEUES.split(",").map((name) => name.trim()).filter(Boolean)
  : DEFAULT_QUEUES;

if (!process.env.REDIS_URL) {
  console.error("REDIS_URL is not set");
  process.exit(2);
}

const connection = new IORedis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
const missing = [];

try {
  for (const name of expected) {
    const queue = new Queue(name, { connection });
    try {
      if ((await queue.getWorkers()).length === 0) missing.push(name);
    } finally {
      await queue.close();
    }
  }
} catch (error) {
  console.error("worker check failed:", error instanceof Error ? error.message : error);
  connection.disconnect();
  process.exit(2);
}

connection.disconnect();

if (missing.length > 0) {
  console.error(`NO WORKER for: ${missing.join(", ")}`);
  process.exit(1);
}

console.log(`ok: ${expected.length} queues have a worker`);

if (process.env.HEARTBEAT_URL) {
  try {
    await fetch(process.env.HEARTBEAT_URL);
  } catch (error) {
    console.error("heartbeat ping failed:", error instanceof Error ? error.message : error);
  }
}
