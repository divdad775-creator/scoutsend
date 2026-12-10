import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatWebsiteDomain,
  getAvatarToneClass,
  getEmailTrustMeta,
  getPaginationRangeLabel,
  getPaginationWindow,
  resolveLeadIdentity,
} from "./leads-view";

describe("getPaginationWindow", () => {
  it("hides window when totalPages <= 1", () => {
    assert.deepEqual(getPaginationWindow(1, 0), []);
    assert.deepEqual(getPaginationWindow(1, 1), []);
  });

  it("centers a 5-page window around page 6 of 9", () => {
    assert.deepEqual(getPaginationWindow(6, 9), [4, 5, 6, 7, 8]);
  });

  it("clamps window cleanly at start and end boundaries", () => {
    assert.deepEqual(getPaginationWindow(1, 9), [1, 2, 3, 4, 5]);
    assert.deepEqual(getPaginationWindow(2, 9), [1, 2, 3, 4, 5]);
    assert.deepEqual(getPaginationWindow(8, 9), [5, 6, 7, 8, 9]);
    assert.deepEqual(getPaginationWindow(9, 9), [5, 6, 7, 8, 9]);
    assert.deepEqual(getPaginationWindow(2, 3), [1, 2, 3]);
  });
});

describe("getPaginationRangeLabel", () => {
  it("formats accurate page ranges and empty totals", () => {
    assert.equal(getPaginationRangeLabel(1, 20, 0, 0), "Showing 0 leads");
    assert.equal(getPaginationRangeLabel(1, 20, 20, 169), "Showing 1–20 of 169 leads");
    assert.equal(getPaginationRangeLabel(6, 20, 20, 169), "Showing 101–120 of 169 leads");
    assert.equal(getPaginationRangeLabel(9, 20, 9, 169), "Showing 161–169 of 169 leads");
  });
});

describe("formatWebsiteDomain", () => {
  it("strips protocol and www while preserving safe https href", () => {
    assert.deepEqual(formatWebsiteDomain("https://www.coro.net/pricing"), {
      display: "coro.net",
      href: "https://www.coro.net/pricing",
    });
    assert.deepEqual(formatWebsiteDomain("acme.io"), {
      display: "acme.io",
      href: "https://acme.io/",
    });
  });

  it("rejects empty or unsafe URLs", () => {
    assert.equal(formatWebsiteDomain(null), null);
    assert.equal(formatWebsiteDomain("   "), null);
    assert.equal(formatWebsiteDomain("javascript:alert(1)"), null);
  });
});

describe("resolveLeadIdentity", () => {
  it("formats person leads with two-letter initials and role · company secondary line", () => {
    const res = resolveLeadIdentity({
      firstName: "Gilad",
      lastName: "Raam",
      companyName: "Coro",
      title: "VP Marketing",
    });

    assert.equal(res.isCompanyOnly, false);
    assert.equal(res.primaryName, "Gilad Raam");
    assert.equal(res.secondaryLine, "VP Marketing · Coro");
    assert.equal(res.initials, "GR");
  });

  it("marks company-only leads cleanly without inventing a contact name", () => {
    const res = resolveLeadIdentity({
      firstName: null,
      lastName: null,
      companyName: "Securonix",
      title: null,
    });

    assert.equal(res.isCompanyOnly, true);
    assert.equal(res.primaryName, "Securonix");
    assert.equal(res.secondaryLine, "Needs contact");
  });
});

describe("getEmailTrustMeta and avatar tones", () => {
  it("identifies verified vs bounced vs missing email states", () => {
    assert.equal(getEmailTrustMeta({ email: null }).kind, "missing");
    assert.equal(getEmailTrustMeta({ email: "a@b.com", emailVerified: true }).kind, "verified");
    assert.equal(getEmailTrustMeta({ email: "a@b.com", emailStatus: "BOUNCED", emailVerified: true }).kind, "bounced");
    assert.equal(
      getEmailTrustMeta({
        email: "new@b.com",
        emailVerified: true,
        emailVerifiedAddress: "old@b.com",
      }).kind,
      "unverified"
    );
  });

  it("returns deterministic Tailwind tone classes for lead seeds", () => {
    const toneA = getAvatarToneClass("lead_123");
    const toneB = getAvatarToneClass("lead_123");
    assert.equal(toneA, toneB);
    assert.ok(toneA.includes("bg-"));
  });
});

