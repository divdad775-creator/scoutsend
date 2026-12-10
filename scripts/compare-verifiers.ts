#!/usr/bin/env tsx
/**
 * Side-by-side email verifier comparison CLI.
 *
 * Usage:
 *   npx tsx scripts/compare-verifiers.ts alice@example.com bob@proton.me
 *   npx tsx scripts/compare-verifiers.ts --file addresses.txt
 *   npx tsx scripts/compare-verifiers.ts addresses.txt
 *
 * Calls each configured verifier adapter directly (without printing API keys or URLs)
 * and renders a table of `address x verifier -> STATUS (reason)`.
 */

import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { normalizeEmailCandidate } from "../app/api/src/lib/email-verification";
import {
  ALL_CHAIN_PROVIDERS,
  getDirectVerifierAdapters,
  type AdapterResult,
  type ChainProvider,
} from "../app/api/src/lib/mail/verifier-chain";

dotenv.config({ path: path.resolve(process.cwd(), ".env"), override: false });

function readEmailsFromFile(filePath: string): string[] {
  const raw = fs.readFileSync(path.resolve(process.cwd(), filePath), "utf8");
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function collectInputEmails(argv: string[]): string[] {
  const rawInputs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--file" || arg === "-f") {
      const next = argv[i + 1];
      if (!next) {
        console.error("Error: --file requires a path argument.");
        process.exit(1);
      }
      rawInputs.push(...readEmailsFromFile(next));
      i++;
      continue;
    }

    if (!arg.includes("@") && fs.existsSync(path.resolve(process.cwd(), arg))) {
      rawInputs.push(...readEmailsFromFile(arg));
      continue;
    }

    rawInputs.push(arg);
  }

  const seen = new Set<string>();
  const emails: string[] = [];
  for (const item of rawInputs) {
    const normalized = normalizeEmailCandidate(item) ?? item.trim();
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      emails.push(normalized);
    }
  }
  return emails;
}

function formatCell(result: AdapterResult): string {
  const tag = result.transient ? `${result.reason},transient` : result.reason;
  return `${result.status} (${tag})`;
}

function renderTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, col) =>
    Math.max(h.length, ...rows.map((r) => (r[col] ?? "").length)),
  );
  const sep = widths.map((w) => "-".repeat(w)).join("-+-");
  const fmtRow = (cols: string[]) =>
    cols.map((c, idx) => c.padEnd(widths[idx]!)).join(" | ");

  return [fmtRow(headers), sep, ...rows.map(fmtRow)].join("\n");
}

async function main(): Promise<void> {
  const emails = collectInputEmails(process.argv.slice(2));
  if (emails.length === 0) {
    console.error(
      "Usage: npx tsx scripts/compare-verifiers.ts [--file <path>] <email1> [email2 ...]",
    );
    process.exit(1);
  }

  const adapters = getDirectVerifierAdapters();
  const configured = adapters.filter((a) => a.isConfigured());
  const unconfigured: ChainProvider[] = ALL_CHAIN_PROVIDERS.filter(
    (p) => !configured.some((a) => a.provider === p),
  );

  console.log(
    `Configured verifiers: ${configured.length > 0 ? configured.map((a) => a.provider).join(", ") : "(none)"}`,
  );
  if (unconfigured.length > 0) {
    console.log(`Skipped (not configured): ${unconfigured.join(", ")}`);
  }
  console.log("");

  if (configured.length === 0) {
    console.error("No mailbox verifiers are configured in the environment.");
    process.exit(1);
  }

  const rows: string[][] = [];

  for (const email of emails) {
    const results = await Promise.all(
      configured.map(async (adapter): Promise<AdapterResult> => {
        try {
          return await adapter.verify(email);
        } catch (err) {
          return {
            status: "UNKNOWN",
            transient: true,
            reason: err instanceof Error ? err.name : "error",
          };
        }
      }),
    );

    rows.push([email, ...results.map(formatCell)]);
  }

  console.log(renderTable(["EMAIL", ...configured.map((a) => a.provider)], rows));
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(
      "Comparison failed:",
      err instanceof Error ? err.name : "unexpected_error",
    );
    process.exit(1);
  });

