import assert from "node:assert/strict";
import test from "node:test";
import {
  claimFoundLead,
  findActiveCampaignsForVerification,
  findLeadsNeedingVerification,
  findVerificationState,
  restorePendingToFound,
  type VerifyDb,
} from "./verify-existing-leads.service";

function fakeDb() {
  const calls: Record<string, any[]> = {
    leadFindMany: [],
    leadFindUnique: [],
    leadUpdateMany: [],
    campaignFindMany: [],
  };
  const db = {
    lead: {
      findMany: async (a: unknown) => (calls.leadFindMany.push(a), []),
      findUnique: async (a: unknown) => (calls.leadFindUnique.push(a), { emailStatus: "FOUND", enrichmentData: null }),
      updateMany: async (a: unknown) => (calls.leadUpdateMany.push(a), { count: 1 }),
    },
    campaign: {
      findMany: async (a: unknown) => (calls.campaignFindMany.push(a), []),
    },
  } as unknown as VerifyDb;
  return { db, calls };
}

test("campaign query: only active, non-LinkedIn, not deleted", async () => {
  const { db, calls } = fakeDb();
  await findActiveCampaignsForVerification(db);
  const a = calls.campaignFindMany[0];
  assert.equal(a.where.deletedAt, null);
  assert.equal(a.where.linkedInAccountId, null);
  assert.deepEqual(a.where.status.in, ["RESEARCHING", "GENERATING", "REVIEW", "QUEUED", "SENDING"]);
  assert.deepEqual(a.orderBy, { updatedAt: "asc" });
});

test("lead query keeps the eligibility filter, ordering and limit", async () => {
  const { db, calls } = fakeDb();
  const staleBefore = new Date("2026-01-01T00:00:00Z");
  await findLeadsNeedingVerification({ campaignId: "c1", qualificationThreshold: 0.7, staleBefore, take: 12 }, db);
  const a = calls.leadFindMany[0];
  assert.equal(a.where.campaignId, "c1");
  assert.deepEqual(a.where.qualificationScore, { gte: 0.7 });
  assert.deepEqual(a.where.recommendedAction, { not: "DISQUALIFY" });
  assert.deepEqual(a.where.outreachMessages, { none: {} });
  assert.deepEqual(a.where.OR, [
    { emailStatus: "FOUND", emailVerificationProvider: null },
    { emailStatus: "PENDING_VERIFICATION", updatedAt: { lt: staleBefore } },
  ]);
  assert.deepEqual(a.orderBy, [{ qualificationScore: "desc" }, { id: "asc" }]);
  assert.equal(a.take, 12);
});

test("claim only takes unverified FOUND leads; restore only undoes PENDING_VERIFICATION", async () => {
  const { db, calls } = fakeDb();
  assert.equal((await claimFoundLead("l1", db)).count, 1);
  await restorePendingToFound("l1", db);
  assert.deepEqual(calls.leadUpdateMany[0], {
    where: { id: "l1", emailStatus: "FOUND", emailVerificationProvider: null },
    data: { emailStatus: "PENDING_VERIFICATION" },
  });
  assert.deepEqual(calls.leadUpdateMany[1], {
    where: { id: "l1", emailStatus: "PENDING_VERIFICATION" },
    data: { emailStatus: "FOUND" },
  });
});

test("state lookup selects only status and enrichment data", async () => {
  const { db, calls } = fakeDb();
  await findVerificationState("l9", db);
  assert.deepEqual(calls.leadFindUnique[0], {
    where: { id: "l9" },
    select: { emailStatus: true, enrichmentData: true },
  });
});
