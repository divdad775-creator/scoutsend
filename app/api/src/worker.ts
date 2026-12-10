import "dotenv/config";

import { logger } from "./lib/logger";
import { validateSecrets } from "./lib/secrets.validator";
import { startPostmasterWorker } from "./modules/Deliverybilityevents/postmaster.worker";
import { startCampaignScheduler } from "./modules/gemini/campaign.scheduler";
import { wireProcessShutdown } from "./modules/gemini/worker-runtime";

import "./modules/webhook/delivery.worker";
import "./modules/crm/crm-sync.worker";
import "./modules/gemini/workers";
import "../../../packages/queue/src/audit.worker";

validateSecrets();
wireProcessShutdown();

startPostmasterWorker();

const SCHEDULER_RETRY_BASE_MS = 5_000;
const SCHEDULER_RETRY_MAX_MS = 60_000;

let shuttingDown = false;
process.once("SIGINT", () => {
  shuttingDown = true;
});
process.once("SIGTERM", () => {
  shuttingDown = true;
});

async function startSchedulerWithRetry(): Promise<void> {
  let attempt = 0;
  while (!shuttingDown) {
    try {
      await startCampaignScheduler();
      logger.info({ attempt }, "[worker] Campaign scheduler started");
      return;
    } catch (err) {
      attempt += 1;
      const delayMs = Math.min(
        SCHEDULER_RETRY_BASE_MS * 2 ** (attempt - 1),
        SCHEDULER_RETRY_MAX_MS,
      );
      logger.error({ err, attempt, delayMs }, "[worker] Campaign scheduler failed to start, retrying");
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs).unref();
      });
    }
  }
}

void startSchedulerWithRetry();

logger.info("[worker] Standalone BullMQ worker process initialized");

process.on("unhandledRejection", (reason) => {
  logger.error({ reason }, "[worker] Unhandled promise rejection");
});

process.on("uncaughtException", (err) => {
  logger.error({ err }, "[worker] Uncaught exception");
  process.exit(1);
});
