/**
 * One-shot diagnostic script for verifying Proton / Postfix SMTP behavior
 * from a host with open outbound TCP port 25 and configured probe identity.
 *
 * Usage (from ~/aisales/web):
 *   npx tsx scripts/probe-proton.ts
 *
 * Wraps `probeRcptWithFailover` inside `NativeEmailVerifier` so each case
 * runs in a single verifier pass (no duplicate probe + verifier connections,
 * and no Redis cache writes).
 */
import "dotenv/config";
import { probeRcptWithFailover, type SmtpProbeResult } from "../app/api/src/lib/mail/smtp.probe";
import {
  NativeEmailVerifier,
  shouldCacheVerificationResult,
} from "../app/api/src/lib/mail/native-verifier";

async function main(): Promise<void> {
  const ehloDomain = process.env.EMAIL_PROBE_EHLO_DOMAIN;
  const mailFrom = process.env.EMAIL_PROBE_MAIL_FROM;
  const port = process.env.EMAIL_PROBE_PORT
    ? Number(process.env.EMAIL_PROBE_PORT)
    : undefined;

  if (!ehloDomain || !mailFrom) {
    console.error(
      "Missing EMAIL_PROBE_EHLO_DOMAIN or EMAIL_PROBE_MAIL_FROM in environment.",
    );
    process.exit(1);
  }

  const targetEmail = process.argv[2] || "kennethdavid256@proton.me";
  const domain = targetEmail.split("@")[1] || "proton.me";

  const cases = [
    {
      label: `1. Real address (${targetEmail})`,
      rcptTo: targetEmail,
      from: mailFrom,
    },
    {
      label: `2. Nonexistent address (zz-nonexistent-9f4c2a1b@${domain})`,
      rcptTo: `zz-nonexistent-9f4c2a1b@${domain}`,
      from: mailFrom,
    },
    {
      label: "3. Bad MAIL FROM (nonexistent sender domain)",
      rcptTo: targetEmail,
      from: "check@nonexistent-probe-domain-99999.invalid",
    },
  ];

  for (const c of cases) {
    const rawCalls: Array<{ rcptTo: string; result: SmtpProbeResult }> = [];
    const verifier = new NativeEmailVerifier(
      { ehloDomain, mailFrom: c.from, port },
      {
        probe: async (opts) => {
          const result = await probeRcptWithFailover(opts);
          rawCalls.push({ rcptTo: opts.rcptTo, result });
          return result;
        },
      },
    );

    const verdict = await verifier.verify(c.rcptTo);

    console.log(`\n=== ${c.label} ===`);
    for (const call of rawCalls) {
      console.log(`  smtp.probe (${call.rcptTo}):`, {
        mxHost: call.result.mxHost,
        stage: call.result.stage,
        code: call.result.code,
        status: call.result.status,
        transient: call.result.transient,
        tlsUsed: call.result.tlsUsed,
        message: call.result.message,
      });
    }
    console.log("  verifier:", {
      ...verdict,
      shouldCache: shouldCacheVerificationResult(verdict),
    });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

