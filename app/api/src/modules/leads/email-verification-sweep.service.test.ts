import assert from "node:assert/strict";
import test from "node:test";
import {
  claimLeadForVerification,
  findSweepCandidates,
  type SweepDb,
} from "./email-verification-sweep.service";

function fakeDb() {
  const calls: { findMany: unknown[]; updateMany: unknown[] } = { findMany: [], updateMany: [] };
  const db = {
    lead: {
      findMany: async (args: unknown) => {
        calls.findMany.push(args);
        return [{ id: "lead_1" }];
      },
      updateMany: async (args: unknown) => {
        calls.updateMany.push(args);
        return { count: 1 };
      },
    },
  } as unknown as SweepDb;
  return { db, calls };
}

test("findSweepCandidates queries oldest-first with the caller's where and limit", async () => {
  const { db, calls } = fakeDb();
  const where = { deletedAt: null };
  const rows = await findSweepCandidates(where, 40, db);
  assert.equal(rows.length, 1);
  const args = calls.findMany[0] as Record<string, any>;
  assert.equal(args.where, where);
  assert.equal(args.take, 40);
  assert.deepEqual(args.orderBy, { createdAt: "asc" });
  assert.equal(args.select.id, true);
  assert.equal(args.select.campaign.select.qualificationThreshold, true);
});

test("claimLeadForVerification scopes the update to the lead AND the eligibility filter", async () => {
  const { db, calls } = fakeDb();
  const res = await claimLeadForVerification("lead_9", { deletedAt: null }, "PENDING_VERIFICATION", db);
  assert.equal(res.count, 1);
  const args = calls.updateMany[0] as Record<string, any>;
  assert.deepEqual(args.where, { id: "lead_9", deletedAt: null });
  assert.deepEqual(args.data, { emailStatus: "PENDING_VERIFICATION" });
});

test("the caller's where cannot override the lead id", async () => {
  const { db, calls } = fakeDb();
  await claimLeadForVerification("lead_9", { deletedAt: null }, "PENDING_VERIFICATION", db);
  const args = calls.updateMany[0] as Record<string, any>;
  assert.equal(args.where.id, "lead_9");
});
