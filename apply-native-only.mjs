// One-shot: node apply-native-only.mjs   (run from the repo root, ~/aisales/web)
// - copies native-verifier*.ts (next to this script) into app/api/src/lib/mail/
// - validates EVERY edit in memory; writes nothing unless all of them match exactly once
// - removes ZeroBounce/NeverBounce verification code, wires in the self-hosted SMTP verifier
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));
const self = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
const patch = self.slice(self.indexOf("/*PATCH") + 7, self.lastIndexOf("PATCH*/")).split("\n");

const MAIL_DIR = "app/api/src/lib/mail";
const NEW_FILES = ["native-verifier.ts", "native-verifier.test.ts", "native-verifier.factory.ts"];

// ---------- parse ----------
const ops = [];
for (let i = 0; i < patch.length; ) {
  const line = patch[i];
  if (line.startsWith("@@@ FILE ")) {
    const file = line.slice(9).trim();
    if (patch[++i] !== "<<<<<<< OLD") throw new Error("expected <<<<<<< OLD after " + file);
    i++;
    const oldL = [];
    while (patch[i] !== "=======") oldL.push(patch[i++]);
    i++;
    const newL = [];
    while (patch[i] !== ">>>>>>> NEW") newL.push(patch[i++]);
    i++;
    ops.push({ kind: "replace", file, oldL, newL });
  } else if (line.startsWith("@@@ RANGE ")) {
    const file = line.slice(10).trim();
    const start = patch[++i].replace(/^START> /, "");
    const end = patch[++i].replace(/^END> /, "");
    if (patch[++i] !== "<<<<<<< NEW") throw new Error("expected <<<<<<< NEW in RANGE " + file);
    i++;
    const newL = [];
    while (patch[i] !== ">>>>>>> NEW") newL.push(patch[i++]);
    i++;
    ops.push({ kind: "range", file, start, end, newL });
  } else if (line.startsWith("@@@ SUBST ")) {
    const file = line.slice(10).trim();
    const from = patch[++i].replace(/^FROM> /, "");
    const to = patch[++i].replace(/^TO> /, "");
    i++;
    ops.push({ kind: "subst", file, from, to });
  } else if (line.startsWith("@@@ IMPORT ")) {
    ops.push({ kind: "import", file: line.slice(11).trim(), text: patch[i + 1] });
    i += 2;
  } else if (line.startsWith("@@@ UNUSED ")) {
    const [, , file, ...names] = line.split(/\s+/);
    ops.push({ kind: "unused", file, names });
    i++;
  } else i++;
}

// ---------- apply in memory ----------
const files = new Map();
const load = (f) => {
  if (!files.has(f)) {
    const p = path.resolve(f);
    if (!fs.existsSync(p)) throw new Error("missing file: " + f);
    const text = fs.readFileSync(p, "utf8");
    if (text.includes("native-verifier.factory")) {
      throw new Error(f + " already contains native-verifier wiring. If you applied the earlier patch, run: git checkout -- " + f);
    }
    files.set(f, text.split("\n"));
  }
  return files.get(f);
};

const errors = [];
const log = [];
const findAll = (content, want) => {
  const hits = [];
  for (let k = 0; k + want.length <= content.length; k++) {
    let ok = true;
    for (let j = 0; j < want.length; j++) if (content[k + j].trim() !== want[j].trim()) { ok = false; break; }
    if (ok) hits.push(k);
  }
  return hits;
};

for (const f of NEW_FILES) {
  if (!fs.existsSync(path.join(here, f))) errors.push("missing next to script: " + f);
}

ops.forEach((op, n) => {
  const tag = "#" + (n + 1) + " " + op.kind + " " + op.file;
  try {
    const content = load(op.file);

    if (op.kind === "replace") {
      const hits = findAll(content, op.oldL);
      if (hits.length !== 1) throw new Error("expected 1 match, found " + hits.length + " (first line: " + op.oldL[0].trim() + ")");
      content.splice(hits[0], op.oldL.length, ...op.newL);
      log.push(tag + " @" + (hits[0] + 1));
    } else if (op.kind === "range") {
      const s = findAll(content, [op.start]);
      if (s.length !== 1) throw new Error("START matched " + s.length + " times: " + op.start.trim());
      let e = -1;
      for (let k = s[0] + 1; k < content.length; k++) if (content[k].trim() === op.end.trim()) { e = k; break; }
      if (e < 0) throw new Error("END not found after START: " + op.end.trim());
      content.splice(s[0], e - s[0], ...op.newL);
      log.push(tag + " @" + (s[0] + 1) + " (" + (e - s[0]) + " lines replaced)");
    } else if (op.kind === "subst") {
      const text = content.join("\n");
      const count = text.split(op.from).length - 1;
      if (count !== 1) throw new Error("substring matched " + count + " times: " + op.from);
      files.set(op.file, text.replace(op.from, () => op.to).split("\n"));
      log.push(tag);
    } else if (op.kind === "import") {
      let last = -1;
      for (let k = 0; k < content.length; k++) {
        const t = content[k];
        if (/^(export|const|let|function|async function|interface|type|class)\b/.test(t)) break;
        if (/^import\b.*;\s*$/.test(t) || /^\}\s*from\s+["'].+["'];?\s*$/.test(t)) last = k;
      }
      if (last < 0) throw new Error("could not locate import block");
      content.splice(last + 1, 0, op.text);
      log.push(tag);
    } else if (op.kind === "unused") {
      for (const name of op.names) {
        const re = new RegExp("\\b" + name + "\\b", "g");
        const count = (content.join("\n").match(re) || []).length;
        if (count !== 1) { log.push(tag + " skipped " + name + " (still referenced " + count + "x)"); continue; }
        const idx = content.findIndex((l) => l.trim() === name + "," || l.trim() === name);
        if (idx >= 0) content.splice(idx, 1);
        else {
          const j = content.findIndex((l) => l.startsWith("import") && re.test(l));
          if (j < 0) { log.push(tag + " could not remove " + name); continue; }
          content[j] = content[j].replace(new RegExp("\\b" + name + "\\s*,\\s*"), "").replace(new RegExp(",\\s*" + name + "\\b"), "");
        }
        log.push(tag + " removed unused import " + name);
      }
    }
  } catch (e) {
    errors.push(tag + ": " + e.message);
  }
});

if (errors.length) {
  console.error("NOTHING WRITTEN. Problems:\n - " + errors.join("\n - "));
  process.exit(1);
}

// ---------- write ----------
for (const f of NEW_FILES) fs.copyFileSync(path.join(here, f), path.join(MAIL_DIR, f));
for (const [f, content] of files) fs.writeFileSync(path.resolve(f), content.join("\n"));
console.log(log.join("\n"));
console.log("\nApplied " + ops.length + " edits and copied " + NEW_FILES.length + " files. Review with: git diff");

// ---------- follow-ups ----------
for (const sp of ["prisma/schema.prisma", "app/api/prisma/schema.prisma"]) {
  if (!fs.existsSync(sp)) continue;
  const schema = fs.readFileSync(sp, "utf8");
  for (const m of schema.matchAll(/enum\s+(\w+)\s*\{([^}]*)\}/g)) {
    if (m[2].includes("ZEROBOUNCE") && !m[2].includes("SMTP_PROBE")) {
      console.log("\nACTION NEEDED: enum " + m[1] + " in " + sp + " lacks SMTP_PROBE. Add it, then: pnpm prisma migrate dev --name add_smtp_probe_provider");
    }
  }
}
try {
  const out = execSync(
    "grep -RIn --include='*.ts' --exclude-dir=node_modules --exclude-dir=.next -E 'ZEROBOUNCE_API_KEY|NEVERBOUNCE_API_KEY|api.zerobounce|api.neverbounce' app || true",
    { encoding: "utf8" },
  );
  console.log("\nRemaining third-party verifier references (not auto-edited):\n" + (out || "  none"));
} catch {}

/*PATCH
@@@ FILE app/api/src/lib/email-verification.ts
<<<<<<< OLD
export type EmailVerificationProvider = "ZEROBOUNCE" | "NEVERBOUNCE" | "HUNTER";
=======
export type EmailVerificationProvider =
  | "ZEROBOUNCE"
  | "NEVERBOUNCE"
  | "HUNTER"
  | "SMTP_PROBE";
>>>>>>> NEW

@@@ FILE app/api/src/lib/email-verification.ts
<<<<<<< OLD
    proof.emailVerificationProvider !== "NEVERBOUNCE" &&
    proof.emailVerificationProvider !== "HUNTER"
=======
    proof.emailVerificationProvider !== "NEVERBOUNCE" &&
    proof.emailVerificationProvider !== "HUNTER" &&
    proof.emailVerificationProvider !== "SMTP_PROBE"
>>>>>>> NEW

@@@ IMPORT app/api/src/modules/gemini/email-enrichment.agent.ts
import { isNativeVerifierEnabled, verifyEmailNative } from "../../lib/mail/native-verifier.factory";

@@@ FILE app/api/src/modules/gemini/email-enrichment.agent.ts
<<<<<<< OLD
        provider: "ZEROBOUNCE" | "NEVERBOUNCE";
=======
        provider: "SMTP_PROBE";
>>>>>>> NEW

@@@ RANGE app/api/src/modules/gemini/email-enrichment.agent.ts
START> async function verifyEmailZerobounce(email: string): Promise<EmailVerificationOutcome> {
END> const inFlightCompanyScrapes = new Map<string, Promise<void>>();
<<<<<<< NEW
async function verifyEmailNativeOutcome(email: string): Promise<EmailVerificationOutcome> {
    if (!isNativeVerifierEnabled()) return { kind: "not_configured" };

    const r = await verifyEmailNative(email);

    switch (r.status) {
        case "VALID":
            return { kind: "verified", verified: true, catchAll: false, provider: "SMTP_PROBE" };
        case "CATCH_ALL":
            return { kind: "verified", verified: false, catchAll: true, provider: "SMTP_PROBE" };
        case "INVALID":
            return { kind: "blocked" };
        case "RISKY":
            return { kind: "unverified", status: "RISKY" };
        default:
            return r.transient
                ? { kind: "transient_failure", reason: "smtp_probe:" + r.reason }
                : { kind: "unverified", status: "UNKNOWN" };
    }
}

async function verifyEmailWithMailboxProvider(
    email: string,
): Promise<EmailVerificationOutcome> {
    return verifyEmailNativeOutcome(email);
}

>>>>>>> NEW

@@@ RANGE app/api/src/modules/gemini/email-enrichment.agent.ts
START> const hasMailboxVerifierConfigured = Boolean(
END> // Domain MX lookup can reject non-receiving domains (`INVALID`), but a
<<<<<<< NEW
    // Mailbox verification is fully self-hosted (SMTP probe + random control address).
    if (requireVerifiedEmail && isNativeVerifierEnabled()) {
        const outcome = await verifyEmailWithMailboxProvider(email);

        if (outcome.kind === "verified") {
            await saveFoundEmail({
                leadId,
                email,
                source,
                verified: outcome.verified,
                catchAll: outcome.catchAll,
                campaignId,
                verificationProvider: outcome.provider,
                verificationAddress: outcome.verified ? email : undefined,
                verificationAt: outcome.verified ? new Date() : undefined,
                validationStatus: outcome.verified ? "VALID" : outcome.catchAll ? "CATCH_ALL" : undefined,
                expectedCurrentStatus,
            });
            return { verified: outcome.verified, catchAll: outcome.catchAll };
        }

        if (outcome.kind === "unverified") {
            await saveFoundEmail({
                leadId,
                email,
                source,
                verified: false,
                catchAll: false,
                campaignId,
                validationStatus: outcome.status,
                expectedCurrentStatus,
            });
            return { verified: false, catchAll: false };
        }

        if (outcome.kind === "blocked") {
            await markEmailNotFound(leadId, expectedCurrentStatus);
            return { verified: false, catchAll: false };
        }

        if (outcome.kind === "transient_failure") {
            await markPendingVerification({
                leadId,
                email,
                source,
                campaignId,
                reason: outcome.reason,
                expectedCurrentStatus,
            });
            return { verified: false, catchAll: false };
        }
    }

>>>>>>> NEW

@@@ FILE app/api/src/modules/gemini/email-enrichment.agent.ts
<<<<<<< OLD
        qualificationScore,
        recommendedAction,
        qualificationThreshold,
        requireVerifiedEmail = true,
        budgetTracker,
    } = params;
=======
        requireVerifiedEmail = true,
    } = params;
>>>>>>> NEW

@@@ SUBST app/api/src/modules/gemini/email-enrichment.agent.ts
FROM> if (!process.env.ZEROBOUNCE_API_KEY && !process.env.NEVERBOUNCE_API_KEY) {
TO> if (!isNativeVerifierEnabled()) {

@@@ SUBST app/api/src/modules/gemini/email-enrichment.agent.ts
FROM> Neither ZEROBOUNCE_API_KEY nor NEVERBOUNCE_API_KEY is set
TO> Native SMTP verifier is not enabled (EMAIL_PROBE_ENABLED, EMAIL_PROBE_EHLO_DOMAIN, EMAIL_PROBE_MAIL_FROM)

@@@ IMPORT app/api/src/modules/gemini/send.agent.ts
import { isNativeVerifierEnabled, verifyEmailNative } from "../../lib/mail/native-verifier.factory";

@@@ RANGE app/api/src/modules/gemini/send.agent.ts
START> async function verifyEmailAddress(email: string): Promise<SendEmailVerificationResult> {
END> export interface SendAgentDeps {
<<<<<<< NEW
async function verifyEmailAddress(email: string): Promise<SendEmailVerificationResult> {
  const normalizedEmail = normalizeEmailCandidate(email);
  if (!normalizedEmail) return { status: "INVALID", provider: null };

  if (isNativeVerifierEnabled()) {
    const native = await verifyEmailNative(normalizedEmail);
    if (native.status !== "UNKNOWN") {
      return { status: native.status, provider: "SMTP_PROBE" };
    }
  }

  return { status: "UNKNOWN", provider: null };
}

>>>>>>> NEW

@@@ UNUSED app/api/src/modules/gemini/email-enrichment.agent.ts parseNeverBounceResult parseZeroBounceStatus
@@@ UNUSED app/api/src/modules/gemini/send.agent.ts parseNeverBounceResult parseZeroBounceStatus
PATCH*/

