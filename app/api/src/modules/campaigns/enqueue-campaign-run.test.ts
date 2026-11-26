/**
 * enqueueCampaignRun — unit tests that exercise the **production** core logic.
 *
 * These tests import and call `_enqueueCampaignRunCore` from the production
 * module, injecting fake Redis, Queue, Prisma, and logger dependencies.
 * No implementation is copied — every assertion exercises the real code path.
 *
 * Run with:
 *   node --import tsx --test app/api/src/modules/campaigns/enqueue-campaign-run.test.ts
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { Channel, StepTrigger } from "@prisma/client";

import {
  _enqueueCampaignRunCore,
  LIVE_STATES,
  TERMINAL_STATES,
  type EnqueueDeps,
  type EnqueueRedis,
  type EnqueueQueue,
  type EnqueuePrisma,
  type EnqueueJob,
  type EnqueueLogger,
  type EnqueueResult,
} from "./enqueue-campaign-run";

// Also import the real validateSequenceSteps for integration tests
import { validateSequenceSteps } from "../sequences/sequence.service";
import { upsertSequenceSchema } from "../sequences/sequence.schema";

// ---------------------------------------------------------------------------
// Fake builders
// ---------------------------------------------------------------------------

function makeJob(id: string, state: string, data: Record<string, unknown> = {}): EnqueueJob {
  return {
    id,
    data,
    async getState() { return state; },
    async remove() { /* no-op; overridden per test */ },
  };
}

function makeRedis(initialLocks: Record<string, string> = {}): EnqueueRedis & { store: Map<string, string>; evalCalls: Array<{ script: string; args: (string | number)[] }> } {
  const store = new Map<string, string>(Object.entries(initialLocks));
  const evalCalls: Array<{ script: string; args: (string | number)[] }> = [];

  return {
    store,
    evalCalls,
    async set(key, val, _ex, _ttl, _nx) {
      if (store.has(key)) return null; // NX semantics
      store.set(key, val);
      return "OK";
    },
    async eval(script, _numKeys, ...args) {
      evalCalls.push({ script: String(script), args: args as (string | number)[] });
      const key = String(args[0]);
      const token = String(args[1]);

      // Detect release script (contains 'del')
      if (String(script).includes("del")) {
        if (store.get(key) === token) {
          store.delete(key);
          return 1;
        }
        return 0;
      }
      // Detect extend script (contains 'pexpire')
      if (String(script).includes("pexpire")) {
        if (store.get(key) === token) {
          return 1; // extended
        }
        return 0;
      }
      return 0;
    },
  };
}

function makeQueue(existingJobs: Map<string, EnqueueJob | null> = new Map()): EnqueueQueue & {
  jobs: Map<string, EnqueueJob | null>;
  addedJobs: Array<{ name: string; data: Record<string, unknown>; opts: Record<string, unknown> }>;
} {
  const jobs = new Map(existingJobs);
  const addedJobs: Array<{ name: string; data: Record<string, unknown>; opts: Record<string, unknown> }> = [];

  return {
    jobs,
    addedJobs,
    async getJob(id) {
      return jobs.get(id) ?? null;
    },
    async add(name, data, opts) {
      addedJobs.push({ name, data, opts });
      const jobId = opts.jobId as string;
      const newJob = makeJob(jobId, "waiting", { ...data });
      jobs.set(jobId, newJob);
      return newJob;
    },
  };
}

interface StepRow {
  stepIndex: number;
  channel: Channel;
  trigger?: StepTrigger | null;
  delayDays: number;
  messageTemplate?: string | null;
  subjectTemplate?: string | null;
}

function makePrisma(steps: StepRow[] = []): EnqueuePrisma {
  return {
    sequenceStep: {
      async findMany() {
        return steps.map((s) => ({
          stepIndex: s.stepIndex,
          channel: s.channel,
          trigger: s.trigger ?? null,
          delayDays: s.delayDays,
          messageTemplate: s.messageTemplate ?? null,
          subjectTemplate: s.subjectTemplate ?? null,
        }));
      },
    },
  };
}

const silentLogger: EnqueueLogger = {
  info() {},
  warn() {},
};

/** A minimal valid EMAIL sequence step (step 0, no delay). */
const VALID_EMAIL_STEP: StepRow = {
  stepIndex: 0,
  channel: "EMAIL" as Channel,
  trigger: "AFTER_DELAY" as StepTrigger,
  delayDays: 0,
  messageTemplate: "Hello {{firstName}}, this is our outreach.",
  subjectTemplate: "Quick intro from our team",
};

/** Build default deps, allowing per-test overrides. */
function makeDeps(overrides: Partial<EnqueueDeps> & {
  steps?: StepRow[];
  existingJobs?: Map<string, EnqueueJob | null>;
  initialLocks?: Record<string, string>;
} = {}): EnqueueDeps & {
  _redis: ReturnType<typeof makeRedis>;
  _queue: ReturnType<typeof makeQueue>;
} {
  const r = overrides.redis
    ? undefined
    : makeRedis(overrides.initialLocks ?? {});
  const q = overrides.queue
    ? undefined
    : makeQueue(overrides.existingJobs ?? new Map());

  const deps: EnqueueDeps & { _redis: any; _queue: any } = {
    redis: (overrides.redis ?? r)!,
    queue: (overrides.queue ?? q)!,
    prisma: overrides.prisma ?? makePrisma(overrides.steps ?? [VALID_EMAIL_STEP]),
    logger: overrides.logger ?? silentLogger,
    validateSequenceSteps: overrides.validateSequenceSteps ?? validateSequenceSteps,
    generateToken: overrides.generateToken,
    _redis: r ?? null,
    _queue: q ?? null,
  };

  return deps;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function assertConflict(err: unknown): asserts err is Error & { statusCode: number } {
  assert.ok(err instanceof Error);
  assert.equal((err as Error & { statusCode: number }).statusCode, 409);
}

function assertValidation(err: unknown): asserts err is Error & { statusCode: number } {
  assert.ok(err instanceof Error);
  assert.equal((err as Error & { statusCode: number }).statusCode, 422);
}

// ===========================================================================
// 1. PRODUCTION HELPER BEHAVIOR — job state inspection
// ===========================================================================

describe("Production _enqueueCampaignRunCore — job state inspection", () => {
  for (const liveState of LIVE_STATES) {
    test(`existing ${liveState} job → 409 ConflictError, no new job added`, async () => {
      const campaignId = `camp-live-${liveState}`;
      const jobId = `run-pipeline-${campaignId}`;
      const existing = makeJob(jobId, liveState);

      const deps = makeDeps({
        existingJobs: new Map([[jobId, existing]]),
      });

      await assert.rejects(
        () => _enqueueCampaignRunCore(campaignId, "user-1", deps),
        (err) => { assertConflict(err); return true; },
      );
      assert.equal(deps._queue.addedJobs.length, 0);
    });
  }

  test("existing failed job → removed, then new job enqueued successfully", async () => {
    const campaignId = "camp-failed";
    const jobId = `run-pipeline-${campaignId}`;
    let removeCalled = false;

    const deps = makeDeps();
    const failedJob: EnqueueJob = {
      id: jobId,
      data: {},
      async getState() { return "failed"; },
      async remove() {
        removeCalled = true;
        deps._queue.jobs.delete(jobId); // simulate BullMQ removing it
      },
    };
    deps._queue.jobs.set(jobId, failedJob);

    const result = await _enqueueCampaignRunCore(campaignId, "user-1", deps);

    assert.ok(removeCalled, "remove() must be called on the failed job");
    assert.equal(deps._queue.addedJobs.length, 1);
    assert.equal(result.jobId, jobId);
    assert.equal(result.state, "waiting");
    assert.ok(result.enqueueToken, "must return enqueueToken");
  });

  test("existing completed job → removed, then new job enqueued successfully", async () => {
    const campaignId = "camp-completed";
    const jobId = `run-pipeline-${campaignId}`;
    let removeCalled = false;

    const deps = makeDeps();
    const completedJob: EnqueueJob = {
      id: jobId,
      data: {},
      async getState() { return "completed"; },
      async remove() {
        removeCalled = true;
        deps._queue.jobs.delete(jobId);
      },
    };
    deps._queue.jobs.set(jobId, completedJob);

    const result = await _enqueueCampaignRunCore(campaignId, "user-1", deps);

    assert.ok(removeCalled);
    assert.equal(deps._queue.addedJobs.length, 1);
    assert.equal(result.jobId, jobId);
  });

  test("unknown job state → fail-closed with 409", async () => {
    const campaignId = "camp-unknown";
    const jobId = `run-pipeline-${campaignId}`;
    const unknownJob = makeJob(jobId, "mystery-state");

    const deps = makeDeps({
      existingJobs: new Map([[jobId, unknownJob]]),
    });

    await assert.rejects(
      () => _enqueueCampaignRunCore(campaignId, "user-1", deps),
      (err) => {
        assertConflict(err);
        assert.match((err as Error).message, /unexpected state/i);
        return true;
      },
    );
    assert.equal(deps._queue.addedJobs.length, 0);
  });

  test("no existing job → enqueues cleanly with correct deterministic jobId", async () => {
    const campaignId = "camp-fresh";
    const deps = makeDeps();

    const result = await _enqueueCampaignRunCore(campaignId, "user-1", deps);

    assert.equal(result.jobId, `run-pipeline-${campaignId}`);
    assert.equal(result.state, "waiting");
    assert.equal(deps._queue.addedJobs.length, 1);
    assert.equal(
      (deps._queue.addedJobs[0]!.opts as { jobId: string }).jobId,
      `run-pipeline-${campaignId}`,
    );
  });
});

// ===========================================================================
// 2. ENQUEUE TOKEN VERIFICATION
// ===========================================================================

describe("Production _enqueueCampaignRunCore — enqueueToken verification", () => {
  test("enqueueToken is embedded in the job payload", async () => {
    const campaignId = "camp-token-embed";
    const deps = makeDeps();

    const result = await _enqueueCampaignRunCore(campaignId, "user-1", deps);

    const addedData = deps._queue.addedJobs[0]!.data;
    assert.ok(addedData.enqueueToken, "enqueueToken must be in job payload");
    assert.equal(addedData.enqueueToken, result.enqueueToken);
  });

  test("mismatching enqueueToken on stored job → 409 ConflictError", async () => {
    const campaignId = "camp-token-mismatch";
    const jobId = `run-pipeline-${campaignId}`;

    // Build a queue where add() stores a job but with a WRONG token in .data
    const deps = makeDeps();
    const origAdd = deps._queue.add.bind(deps._queue);
    deps._queue.add = async (name: string, data: Record<string, unknown>, opts: Record<string, unknown>) => {
      // Call real add, then tamper with the stored job's data to simulate
      // a competing request that overwrote our job
      const job = await origAdd(name, data, opts);
      const storedJob = deps._queue.jobs.get(jobId);
      if (storedJob) {
        storedJob.data = { ...storedJob.data, enqueueToken: "someone-elses-token" };
      }
      return job;
    };

    await assert.rejects(
      () => _enqueueCampaignRunCore(campaignId, "user-1", deps),
      (err) => {
        assertConflict(err);
        assert.match((err as Error).message, /does not match/i);
        return true;
      },
    );
  });

  test("job disappears after add → 409 ConflictError", async () => {
    const campaignId = "camp-vanish";
    const jobId = `run-pipeline-${campaignId}`;

    const deps = makeDeps();
    const origAdd = deps._queue.add.bind(deps._queue);
    deps._queue.add = async (name: string, data: Record<string, unknown>, opts: Record<string, unknown>) => {
      const job = await origAdd(name, data, opts);
      // Simulate the job vanishing immediately after add
      deps._queue.jobs.delete(jobId);
      return job;
    };

    await assert.rejects(
      () => _enqueueCampaignRunCore(campaignId, "user-1", deps),
      (err) => {
        assertConflict(err);
        return true;
      },
    );
  });
});

// ===========================================================================
// 3. SEQUENCE VALIDATION — using the real validateSequenceSteps
// ===========================================================================

describe("Production _enqueueCampaignRunCore — real validateSequenceSteps integration", () => {
  test("template-free EMAIL step passes schema validation and enqueues", async () => {
    const step = {
      ...VALID_EMAIL_STEP,
      messageTemplate: null,
      subjectTemplate: null,
    };

    const parsed = upsertSequenceSchema.safeParse({
      steps: [step],
      expectedUpdatedAt: new Date().toISOString(),
    });

    assert.equal(parsed.success, true);

    const deps = makeDeps({ steps: [step] });
    const result = await _enqueueCampaignRunCore("camp-ai-copy", "user-1", deps);

    assert.equal(result.state, "waiting");
    assert.equal(deps._queue.addedJobs.length, 1);
  });

  test("LinkedIn message steps still require message content", () => {
    const error = validateSequenceSteps([{
      stepIndex: 0,
      channel: "LINKEDIN_MESSAGE" as Channel,
      trigger: "AFTER_DELAY" as StepTrigger,
      delayDays: 0,
    }]);

    assert.match(error ?? "", /messageTemplate/i);
  });

  test("first step with nonzero delay → 422 before enqueue", async () => {
    const deps = makeDeps({
      steps: [{ ...VALID_EMAIL_STEP, delayDays: 3 }],
    });

    await assert.rejects(
      () => _enqueueCampaignRunCore("camp-delay", "user-1", deps),
      (err) => {
        assertValidation(err);
        assert.match((err as Error).message, /delay/i);
        return true;
      },
    );
    assert.equal(deps._queue.addedJobs.length, 0);
  });

  test("empty sequence → 422 before enqueue", async () => {
    const deps = makeDeps({ steps: [] });

    await assert.rejects(
      () => _enqueueCampaignRunCore("camp-empty", "user-1", deps),
      (err) => {
        assertValidation(err);
        assert.match((err as Error).message, /at least one step/i);
        return true;
      },
    );
    assert.equal(deps._queue.addedJobs.length, 0);
  });

  test("unclosed merge tag → 422 before enqueue", async () => {
    const deps = makeDeps({
      steps: [{ ...VALID_EMAIL_STEP, messageTemplate: "Hello {{firstName" }],
    });

    await assert.rejects(
      () => _enqueueCampaignRunCore("camp-merge", "user-1", deps),
      (err) => {
        assertValidation(err);
        assert.match((err as Error).message, /merge tag/i);
        return true;
      },
    );
  });

  test("valid multi-step sequence passes validation and enqueues", async () => {
    const deps = makeDeps({
      steps: [
        VALID_EMAIL_STEP,
        {
          stepIndex: 1,
          channel: "EMAIL" as Channel,
          trigger: "ON_NO_REPLY" as StepTrigger,
          delayDays: 3,
          messageTemplate: "Following up on my previous message.",
          subjectTemplate: "Re: Quick intro",
        },
      ],
    });

    const result = await _enqueueCampaignRunCore("camp-multi", "user-1", deps);
    assert.equal(result.state, "waiting");
    assert.equal(deps._queue.addedJobs.length, 1);
  });
});

// ===========================================================================
// 4. REDIS LOCK SEMANTICS
// ===========================================================================

describe("Production _enqueueCampaignRunCore — Redis lock lifecycle", () => {
  test("concurrent enqueue → second call gets 409 (lock already held)", async () => {
    const campaignId = "camp-concurrent";
    const deps = makeDeps({
      initialLocks: { [`lock:campaign-enqueue:${campaignId}`]: "another-token" },
    });

    await assert.rejects(
      () => _enqueueCampaignRunCore(campaignId, "user-1", deps),
      (err) => {
        assertConflict(err);
        assert.match((err as Error).message, /in progress/i);
        return true;
      },
    );
  });

  test("lock is released after successful enqueue", async () => {
    const campaignId = "camp-release-ok";
    const deps = makeDeps();

    await _enqueueCampaignRunCore(campaignId, "user-1", deps);

    assert.equal(
      deps._redis.store.has(`lock:campaign-enqueue:${campaignId}`),
      false,
      "lock must be released after success",
    );
  });

  test("lock is released even on validation failure", async () => {
    const campaignId = "camp-release-err";
    const deps = makeDeps({ steps: [] }); // empty → validation error

    await assert.rejects(
      () => _enqueueCampaignRunCore(campaignId, "user-1", deps),
    );

    assert.equal(
      deps._redis.store.has(`lock:campaign-enqueue:${campaignId}`),
      false,
      "lock must be released even on error",
    );
  });

  test("lock release does NOT delete another request's lock token (Lua CAS)", async () => {
    const campaignId = "camp-cas";
    const otherToken = "other-request-token";

    // Build a redis that lets our request acquire the lock, but by the time
    // we release, the lock holds a different token (simulating another request
    // re-acquiring it after our lock naturally expired).
    const r = makeRedis();
    const deps = makeDeps({ redis: r });
    deps._redis = r;

    // After add(), replace the lock value to simulate the race
    const origAdd = deps._queue.add.bind(deps._queue);
    deps._queue.add = async (name: string, data: Record<string, unknown>, opts: Record<string, unknown>) => {
      const result = await origAdd(name, data, opts);
      // Simulate: our lock expired, another request re-acquired it
      r.store.set(`lock:campaign-enqueue:${campaignId}`, otherToken);
      return result;
    };

    await _enqueueCampaignRunCore(campaignId, "user-1", deps);

    // The other request's lock must still be in Redis
    assert.equal(
      r.store.get(`lock:campaign-enqueue:${campaignId}`),
      otherToken,
      "must NOT delete another request's lock token",
    );
  });

  test("lock is extended during enqueue operations", async () => {
    const campaignId = "camp-extend";
    const deps = makeDeps();

    await _enqueueCampaignRunCore(campaignId, "user-1", deps);

    // The core calls eval with the extend script at least once
    const extendCalls = deps._redis.evalCalls.filter(
      (c) => c.script.includes("pexpire"),
    );
    assert.ok(
      extendCalls.length >= 1,
      `expected at least 1 lock extend call, got ${extendCalls.length}`,
    );
  });

  test("lock key is lock:campaign-enqueue:, not lock:campaign-launch:", async () => {
    const campaignId = "camp-key-check";
    const deps = makeDeps();

    await _enqueueCampaignRunCore(campaignId, "user-1", deps);

    // Release call should use the correct key
    const releaseCalls = deps._redis.evalCalls.filter(
      (c) => c.script.includes("del"),
    );
    assert.ok(releaseCalls.length >= 1);
    const releaseKey = releaseCalls[releaseCalls.length - 1]!.args[0];
    assert.equal(releaseKey, `lock:campaign-enqueue:${campaignId}`);
    // Must NOT be the worker-side key
    assert.notEqual(releaseKey, `lock:campaign-launch:${campaignId}`);
  });
});

// ===========================================================================
// 5. TERMINAL JOB REMOVAL CANNOT LEAVE STALE STATE
// ===========================================================================

describe("Production _enqueueCampaignRunCore — terminal job removal edge cases", () => {
  test("failed job removal that doesn't actually clear → 409 (verify-gone check)", async () => {
    const campaignId = "camp-stuck-remove";
    const jobId = `run-pipeline-${campaignId}`;

    // A job where remove() is a no-op (doesn't delete from queue)
    const stubbornJob: EnqueueJob = {
      id: jobId,
      data: {},
      async getState() { return "failed"; },
      async remove() { /* intentionally does nothing */ },
    };

    const deps = makeDeps({
      existingJobs: new Map([[jobId, stubbornJob]]),
    });

    await assert.rejects(
      () => _enqueueCampaignRunCore(campaignId, "user-1", deps),
      (err) => {
        assertConflict(err);
        assert.match((err as Error).message, /Could not remove/i);
        return true;
      },
    );
    assert.equal(deps._queue.addedJobs.length, 0);
  });
});

// ===========================================================================
// 6. DETERMINISTIC JOB ID
// ===========================================================================

describe("Production _enqueueCampaignRunCore — deterministic job ID", () => {
  test("job ID is always run-pipeline-<campaignId>", async () => {
    const campaignId = "camp-det-id";
    const deps = makeDeps();

    const result = await _enqueueCampaignRunCore(campaignId, "user-1", deps);

    assert.equal(result.jobId, `run-pipeline-${campaignId}`);
    assert.equal(
      (deps._queue.addedJobs[0]!.opts as { jobId: string }).jobId,
      `run-pipeline-${campaignId}`,
    );
  });
});
