import assert from "node:assert/strict";
import test from "node:test";
import { parseEmailAwesomeCallback, parseStored } from "./emailawesome-results";

test("unit: EmailAwesome results round-trip from webhook body through the stored form", () => {
  const callback = parseEmailAwesomeCallback({
    id: "v1",
    status: "COMPLETE",
    email_address: "a@b.co",
    email_address_status: "VALID",
  });
  assert.deepEqual(callback, { id: "v1", email: "a@b.co", status: "VALID" });
  assert.deepEqual(parseStored(JSON.stringify(callback)), callback);
});

test("unit: EmailAwesome stored-result parser rejects malformed values", () => {
  assert.equal(parseStored("not json"), null);
  assert.equal(parseStored("null"), null);
  assert.equal(parseStored(JSON.stringify({ id: "v1" })), null);
  assert.equal(parseStored(JSON.stringify({ id: "", email: "a@b.co", status: "VALID" })), null);
});
