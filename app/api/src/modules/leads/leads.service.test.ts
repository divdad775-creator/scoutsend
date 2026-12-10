import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getLeadsQuerySchema } from "./leads.schema";
import { buildLeadWhereClause } from "./leads.service";

describe("getLeadsQuerySchema quick-filter parsing", () => {
  it("parses boolean string flags and scoreGt cleanly", () => {
    const parsed = getLeadsQuerySchema.parse({
      campaignId: "cmp_1",
      page: "2",
      hasEmail: "true",
      scoreGt: "70",
      inSequence: "true",
      replied: "false",
    });

    assert.equal(parsed.campaignId, "cmp_1");
    assert.equal(parsed.page, 2);
    assert.equal(parsed.hasEmail, true);
    assert.equal(parsed.scoreGt, 70);
    assert.equal(parsed.inSequence, true);
    assert.equal(parsed.replied, false);
  });

  it("treats invalid boolean strings as undefined", () => {
    const parsed = getLeadsQuerySchema.parse({
      hasEmail: "maybe",
      inSequence: "",
      replied: "1",
    });

    assert.equal(parsed.hasEmail, undefined);
    assert.equal(parsed.inSequence, undefined);
    assert.equal(parsed.replied, undefined);
  });
});

describe("buildLeadWhereClause", () => {
  it("combines search and multiple OR-based quick filters inside AND without overwriting search", () => {
    const query = getLeadsQuerySchema.parse({
      campaignId: "cmp_1",
      search: "acme",
      hasEmail: "false",
      inSequence: "true",
      replied: "true",
      scoreGt: "70",
    });

    const where = buildLeadWhereClause(query);

    assert.equal(where.deletedAt, null);
    assert.equal(where.campaignId, "cmp_1");
    assert.deepEqual(where.qualificationScore, { gt: 0.7 });
    assert.equal(where.OR, undefined);
    assert.ok(Array.isArray(where.AND));
    assert.equal(where.AND.length, 4);
  });

  it("handles hasEmail=true by requiring non-null and non-empty email", () => {
    const query = getLeadsQuerySchema.parse({
      campaignId: "cmp_1",
      hasEmail: "true",
    });

    const where = buildLeadWhereClause(query);

    assert.deepEqual(where.AND, [
      {
        email: { not: null },
        NOT: { email: "" },
      },
    ]);
  });

  it("accepts 0-1 fractional scoreGt without double-dividing", () => {
    const query = getLeadsQuerySchema.parse({
      scoreGt: "0.85",
    });

    const where = buildLeadWhereClause(query);
    assert.deepEqual(where.qualificationScore, { gt: 0.85 });
  });
});

