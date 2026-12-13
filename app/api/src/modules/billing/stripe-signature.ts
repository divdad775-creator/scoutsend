import { createHmac, timingSafeEqual } from "node:crypto";

export type StripeSignatureResult = { ok: true } | { ok: false; error: string };

export function verifyStripeSignature(input: {
  rawBody: Buffer;
  header: string;
  secret: string;
  nowSeconds: number;
  toleranceSeconds: number;
}): StripeSignatureResult {
  let timestamp: string | null = null;
  const candidates: string[] = [];

  for (const part of input.header.split(",")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key === "t") timestamp = value;
    else if (key === "v1") candidates.push(value);
  }

  if (timestamp === null || !/^\d+$/.test(timestamp) || candidates.length === 0) {
    return { ok: false, error: "Malformed stripe-signature" };
  }

  const expected = createHmac("sha256", input.secret)
    .update(timestamp + ".")
    .update(input.rawBody)
    .digest();

  const matched = candidates.some((candidate) => {
    if (candidate.length !== expected.length * 2 || !/^[0-9a-fA-F]+$/.test(candidate)) return false;
    return timingSafeEqual(Buffer.from(candidate, "hex"), expected);
  });

  if (!matched) return { ok: false, error: "Invalid signature" };

  const drift = Math.abs(input.nowSeconds - Number(timestamp));
  if (drift > input.toleranceSeconds) return { ok: false, error: "Timestamp too old" };

  return { ok: true };
}
