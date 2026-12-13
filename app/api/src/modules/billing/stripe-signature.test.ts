import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { verifyStripeSignature } from "./stripe-signature";

const SECRET = "whsec_test_secret";
const NOW = 1_800_000_000;
const BODY = Buffer.from('{"id":"evt_1","type":"customer.subscription.updated"}');

function sign(timestamp: number, body: Buffer, secret: string = SECRET): string {
  return createHmac("sha256", secret).update(String(timestamp) + ".").update(body).digest("hex");
}

function verify(header: string, body: Buffer = BODY, nowSeconds: number = NOW) {
  return verifyStripeSignature({ rawBody: body, header, secret: SECRET, nowSeconds, toleranceSeconds: 300 });
}

describe("verifyStripeSignature", () => {
  it("accepts a valid signature inside the tolerance window", () => {
    assert.deepEqual(verify("t=" + NOW + ",v1=" + sign(NOW, BODY)), { ok: true });
    assert.deepEqual(verify("t=" + (NOW - 299) + ",v1=" + sign(NOW - 299, BODY)), { ok: true });
  });

  it("rejects a signature made with a different secret", () => {
    const result = verify("t=" + NOW + ",v1=" + sign(NOW, BODY, "whsec_other"));
    assert.deepEqual(result, { ok: false, error: "Invalid signature" });
  });

  it("rejects a tampered body", () => {
    const tampered = Buffer.from('{"id":"evt_1","type":"customer.subscription.deleted"}');
    const result = verify("t=" + NOW + ",v1=" + sign(NOW, BODY), tampered);
    assert.deepEqual(result, { ok: false, error: "Invalid signature" });
  });

  it("rejects stale and far-future timestamps", () => {
    const stale = verify("t=" + (NOW - 301) + ",v1=" + sign(NOW - 301, BODY));
    const future = verify("t=" + (NOW + 301) + ",v1=" + sign(NOW + 301, BODY));
    assert.deepEqual(stale, { ok: false, error: "Timestamp too old" });
    assert.deepEqual(future, { ok: false, error: "Timestamp too old" });
  });

  it("does not throw on short or non-hex signature values", () => {
    assert.deepEqual(verify("t=" + NOW + ",v1=abcd"), { ok: false, error: "Invalid signature" });
    assert.deepEqual(verify("t=" + NOW + ",v1=" + "zz".repeat(32)), { ok: false, error: "Invalid signature" });
  });

  it("accepts the header when any of several v1 signatures matches", () => {
    const header = "t=" + NOW + ",v1=" + sign(NOW, BODY, "whsec_old") + ",v1=" + sign(NOW, BODY);
    assert.deepEqual(verify(header), { ok: true });
  });

  it("rejects malformed headers", () => {
    const valid = sign(NOW, BODY);
    for (const header of ["", "v1=" + valid, "t=" + NOW, "t=abc,v1=" + valid, "t=,v1=" + valid, "garbage"]) {
      assert.deepEqual(verify(header), { ok: false, error: "Malformed stripe-signature" });
    }
  });
});
