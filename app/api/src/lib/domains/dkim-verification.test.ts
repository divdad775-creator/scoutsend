/**
 * dkim-verification.test.ts
 *
 * Unit tests for the DKIM verification helper.
 * DNS is mocked via the DnsResolver interface — no live network calls.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  parseDkimRecord,
  checkDkim,
  verifyDkimForDomain,
  checkSpf,
  checkDmarc,
  getParentDomain,
  isTransientDnsError,
  withDnsTimeout,
  DnsResolver,
  DkimVerificationResult,
  TRANSIENT_DNS_CODES,
  COMMON_DKIM_SELECTORS,
  DNS_LOOKUP_TIMEOUT_MS,
} from "./dkim-verification";

// ─── Mock resolver helpers ─────────────────────────────────────────────────────

/** Builds a resolver that resolves TXT with the given records */
function resolverOk(records: string[][]): DnsResolver {
  return { resolveTxt: () => Promise.resolve(records) };
}

/** Builds a resolver that rejects TXT with an error with the given code */
function resolverErr(code: string): DnsResolver {
  const err = Object.assign(new Error(`DNS error: ${code}`), { code });
  return { resolveTxt: () => Promise.reject(err) };
}

/** Builds a resolver that never resolves (simulates a real timeout) */
function resolverHang(): DnsResolver {
  return { resolveTxt: () => new Promise(() => { /* never */ }) };
}

/** Builds a resolver keyed by hostname for TXT and optionally CNAME lookups */
function resolverMap(
  txtMap: Record<string, string[][] | { error: string }>,
  cnameMap?: Record<string, string[]>
): DnsResolver {
  return {
    resolveTxt: (hostname: string) => {
      const normalised = hostname.trim().toLowerCase().replace(/\.+$/, "");
      const entry = txtMap[normalised];
      if (!entry) {
        const err = Object.assign(new Error("ENODATA"), { code: "ENODATA" });
        return Promise.reject(err);
      }
      if ("error" in entry) {
        const err = Object.assign(new Error(entry.error), { code: entry.error });
        return Promise.reject(err);
      }
      return Promise.resolve(entry);
    },
    resolveCname: cnameMap
      ? (hostname: string) => {
          const normalised = hostname.trim().toLowerCase().replace(/\.+$/, "");
          const entry = cnameMap[normalised];
          if (!entry) {
            const err = Object.assign(new Error("ENODATA"), { code: "ENODATA" });
            return Promise.reject(err);
          }
          return Promise.resolve(entry);
        }
      : undefined,
  };
}

// ─── parseDkimRecord ────────────────────────────────────────────────────────────

describe("parseDkimRecord", () => {
  test("1. Valid record with key returns valid=true and publicKey", () => {
    const result = parseDkimRecord("v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A");
    assert.equal(result.valid, true);
    assert.equal(result.publicKey, "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A");
  });

  test("2. Empty p= (Hostinger standby) returns valid=false", () => {
    const result = parseDkimRecord("v=DKIM1; p=");
    assert.equal(result.valid, false);
    assert.equal(result.publicKey, null);
  });

  test("3. Missing v=DKIM1 returns valid=false", () => {
    const result = parseDkimRecord("k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A");
    assert.equal(result.valid, false);
    assert.equal(result.publicKey, null);
  });

  test("4. Empty string returns valid=false", () => {
    const result = parseDkimRecord("");
    assert.equal(result.valid, false);
    assert.equal(result.publicKey, null);
  });

  test("5. Whitespace in public key is stripped and record is valid", () => {
    const result = parseDkimRecord("v=DKIM1; p=MIIBIj ANB");
    assert.equal(result.valid, true);
    assert.equal(result.publicKey, "MIIBIjANB");
  });

  test("6. No p= tag at all returns valid=false", () => {
    const result = parseDkimRecord("v=DKIM1; k=rsa");
    assert.equal(result.valid, false);
    assert.equal(result.publicKey, null);
  });

  test("v=DKIM1 is case-insensitive", () => {
    const result = parseDkimRecord("V=dkim1; p=AAAA");
    assert.equal(result.valid, true);
    assert.equal(result.publicKey, "AAAA");
  });
});

// ─── checkDkim ──────────────────────────────────────────────────────────────────

describe("checkDkim", () => {
  test("7. Single selector with valid TXT returns value=true with selector", async () => {
    const resolver = resolverMap({
      "default._domainkey.example.com": [["v=DKIM1; k=rsa; p=MIIBIjANB"]],
    });
    const result = await checkDkim("example.com", "default", resolver);
    assert.equal(result.value, true);
    assert.equal(result.checked, true);
    assert.equal(result.selector, "default");
    assert.equal(result.publicKey, "MIIBIjANB");
  });

  test("8. CNAME chain followed to valid TXT", async () => {
    const resolver = resolverMap(
      {
        // Initial hostname has no TXT — only CNAME
        // CNAME target has the TXT record
        "hostingermail-a.dkim.mail.hostinger.com": [["v=DKIM1; k=rsa; p=MIIBIjANB"]],
      },
      {
        "hostingermail-a._domainkey.example.com": ["hostingermail-a.dkim.mail.hostinger.com"],
      }
    );
    const result = await checkDkim("example.com", "hostingermail-a", resolver);
    assert.equal(result.value, true);
    assert.equal(result.checked, true);
    assert.equal(result.selector, "hostingermail-a");
    assert.equal(result.cnameTarget, "hostingermail-a.dkim.mail.hostinger.com");
  });

  test("9. Transient error (ETIMEOUT) returns value=null, checked=false", async () => {
    const resolver = resolverErr("ETIMEOUT");
    const result = await checkDkim("example.com", "default", resolver);
    assert.equal(result.value, null);
    assert.equal(result.checked, false);
    assert.equal(result.selector, null);
  });

  test("10. Transient error (EAI_AGAIN) returns value=null, checked=false", async () => {
    const resolver = resolverErr("EAI_AGAIN");
    const result = await checkDkim("example.com", "default", resolver);
    assert.equal(result.value, null);
    assert.equal(result.checked, false);
    assert.equal(result.selector, null);
  });

  test("11. ENODATA (non-transient) returns value=false, checked=true", async () => {
    const resolver = resolverErr("ENODATA");
    const result = await checkDkim("example.com", "default", resolver);
    assert.equal(result.value, false);
    assert.equal(result.checked, true);
    assert.equal(result.selector, null);
  });

  test("12. Empty domain returns value=false, checked=true", async () => {
    const resolver = resolverOk([["v=DKIM1; p=AAA"]]);
    const result = await checkDkim("", "default", resolver);
    assert.equal(result.value, false);
    assert.equal(result.checked, true);
  });

  test("12b. Empty selector returns value=false, checked=true", async () => {
    const resolver = resolverOk([["v=DKIM1; p=AAA"]]);
    const result = await checkDkim("example.com", "", resolver);
    assert.equal(result.value, false);
    assert.equal(result.checked, true);
  });
});

// ─── verifyDkimForDomain ────────────────────────────────────────────────────────

describe("verifyDkimForDomain", () => {
  test("13. Hostinger scenario: finds hostingermail-a as the valid selector", async () => {
    // hostingermail-a: valid DKIM key
    // hostingermail-b/c: empty p= (standby)
    // default and others: ENODATA
    const txtMap: Record<string, string[][] | { error: string }> = {
      "hostingermail-a._domainkey.example.com": [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]],
      "hostingermail-b._domainkey.example.com": [["v=DKIM1; p="]],
      "hostingermail-c._domainkey.example.com": [["v=DKIM1; p="]],
    };
    const resolver = resolverMap(txtMap);
    const result = await verifyDkimForDomain("example.com", null, resolver);
    assert.equal(result.value, true);
    assert.equal(result.checked, true);
    assert.equal(result.selector, "hostingermail-a");
  });

  test("14. Explicit non-default selector fails, falls back to common selectors", async () => {
    const txtMap: Record<string, string[][] | { error: string }> = {
      "google._domainkey.example.com": [["v=DKIM1; k=rsa; p=VALIDKEY"]],
    };
    const resolver = resolverMap(txtMap);
    // Explicit "custom-selector" fails, falls back and finds "google"
    const result = await verifyDkimForDomain("example.com", "custom-selector", resolver);
    assert.equal(result.value, true);
    assert.equal(result.checked, true);
    assert.equal(result.selector, "google");
  });

  test("15. All selectors fail returns value=false, checked=true", async () => {
    // Empty map — everything returns ENODATA
    const resolver = resolverMap({});
    const result = await verifyDkimForDomain("example.com", null, resolver);
    assert.equal(result.value, false);
    assert.equal(result.checked, true);
    assert.equal(result.selector, null);
  });

  test("16. All selectors transient returns value=null, checked=false", async () => {
    const resolver: DnsResolver = {
      resolveTxt: () => {
        const err = Object.assign(new Error("timeout"), { code: "ETIMEOUT" });
        return Promise.reject(err);
      },
    };
    const result = await verifyDkimForDomain("example.com", null, resolver);
    assert.equal(result.value, null);
    assert.equal(result.checked, false);
    assert.equal(result.selector, null);
  });

  test("17. configuredSelector=null probes all COMMON_DKIM_SELECTORS", async () => {
    // Only the last common selector (mail) has a valid record
    const lastSelector = COMMON_DKIM_SELECTORS[COMMON_DKIM_SELECTORS.length - 1];
    const txtMap: Record<string, string[][] | { error: string }> = {
      [`${lastSelector}._domainkey.example.com`]: [["v=DKIM1; p=KEYDATA"]],
    };
    const resolver = resolverMap(txtMap);
    const result = await verifyDkimForDomain("example.com", null, resolver);
    assert.equal(result.value, true);
    assert.equal(result.selector, lastSelector);
  });

  test("Explicit 'default' selector is treated as no-explicit and probes all", async () => {
    // The code treats explicit="default" the same as null (probes all COMMON_DKIM_SELECTORS)
    const txtMap: Record<string, string[][] | { error: string }> = {
      "google._domainkey.example.com": [["v=DKIM1; p=GOOGLEKEY"]],
    };
    const resolver = resolverMap(txtMap);
    const result = await verifyDkimForDomain("example.com", "default", resolver);
    assert.equal(result.value, true);
    assert.equal(result.selector, "google");
  });
});

// ─── isTransientDnsError ────────────────────────────────────────────────────────

describe("isTransientDnsError", () => {
  test("18. Each code in TRANSIENT_DNS_CODES returns true", () => {
    for (const code of TRANSIENT_DNS_CODES) {
      const err = Object.assign(new Error(code), { code });
      assert.equal(isTransientDnsError(err), true, `Expected ${code} to be transient`);
    }
  });

  test("19. ENODATA returns false", () => {
    const err = Object.assign(new Error("ENODATA"), { code: "ENODATA" });
    assert.equal(isTransientDnsError(err), false);
  });

  test("19b. ENOTFOUND returns false", () => {
    const err = Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    assert.equal(isTransientDnsError(err), false);
  });

  test("20. Non-error value returns false", () => {
    assert.equal(isTransientDnsError(null), false);
    assert.equal(isTransientDnsError(undefined), false);
    assert.equal(isTransientDnsError("not an error"), false);
    assert.equal(isTransientDnsError(42), false);
  });

  test("EAI_AGAIN is in TRANSIENT_DNS_CODES", () => {
    assert.equal(TRANSIENT_DNS_CODES.has("EAI_AGAIN"), true);
  });
});

// ─── getParentDomain ────────────────────────────────────────────────────────────

describe("getParentDomain", () => {
  test("21. sub.example.com returns example.com", () => {
    assert.equal(getParentDomain("sub.example.com"), "example.com");
  });

  test("22. example.com returns null (already the org domain)", () => {
    assert.equal(getParentDomain("example.com"), null);
  });

  test("23. deeply.nested.sub.example.com returns nested.sub.example.com", () => {
    assert.equal(getParentDomain("deeply.nested.sub.example.com"), "nested.sub.example.com");
  });
});

// ─── checkSpf ───────────────────────────────────────────────────────────────────

describe("checkSpf", () => {
  test("24. Valid SPF record returns value=true, checked=true", async () => {
    const resolver = resolverOk([["v=spf1 include:_spf.google.com ~all"]]);
    const result = await checkSpf("example.com", resolver);
    assert.equal(result.value, true);
    assert.equal(result.checked, true);
  });

  test("25. No SPF record returns value=false, checked=true", async () => {
    const resolver = resolverOk([["some-other-txt-record"]]);
    const result = await checkSpf("example.com", resolver);
    assert.equal(result.value, false);
    assert.equal(result.checked, true);
  });

  test("26. Transient error returns value=null, checked=false", async () => {
    const resolver = resolverErr("ETIMEOUT");
    const result = await checkSpf("example.com", resolver);
    assert.equal(result.value, null);
    assert.equal(result.checked, false);
  });

  test("Non-transient error returns value=false, checked=true", async () => {
    const resolver = resolverErr("ENODATA");
    const result = await checkSpf("example.com", resolver);
    assert.equal(result.value, false);
    assert.equal(result.checked, true);
  });
});

// ─── checkDmarc ─────────────────────────────────────────────────────────────────

describe("checkDmarc", () => {
  test("27. Valid DMARC record returns value=true, checked=true", async () => {
    const resolver = resolverMap({
      "_dmarc.example.com": [["v=DMARC1; p=none; rua=mailto:dmarc@example.com"]],
    });
    const result = await checkDmarc("example.com", resolver);
    assert.equal(result.value, true);
    assert.equal(result.checked, true);
  });

  test("28. Falls back to parent domain when subdomain DMARC fails", async () => {
    const resolver = resolverMap({
      // No DMARC for subdomain, but parent has it
      "_dmarc.example.com": [["v=DMARC1; p=reject"]],
    });
    const result = await checkDmarc("sub.example.com", resolver);
    assert.equal(result.value, true);
    assert.equal(result.checked, true);
  });

  test("No DMARC anywhere returns value=false", async () => {
    const resolver = resolverMap({});
    const result = await checkDmarc("example.com", resolver);
    assert.equal(result.value, false);
    assert.equal(result.checked, true);
  });
});

// ─── withDnsTimeout ─────────────────────────────────────────────────────────────

describe("withDnsTimeout", () => {
  test("Resolves when promise finishes before timeout", async () => {
    const result = await withDnsTimeout(Promise.resolve("ok"), 1000, "test");
    assert.equal(result, "ok");
  });

  test("Rejects with ETIMEOUT when promise exceeds timeout", async () => {
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve("late"), 5000));
    await assert.rejects(
      () => withDnsTimeout(slow, 50, "test"),
      (err: NodeJS.ErrnoException) => {
        assert.equal(err.code, "ETIMEOUT");
        assert.match(err.message, /timed out/);
        return true;
      }
    );
  });
});

