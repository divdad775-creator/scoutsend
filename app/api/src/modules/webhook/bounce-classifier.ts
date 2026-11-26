export type BounceKind = "HARD" | "SOFT" | "UNKNOWN";

export interface BounceEvidence {
    bounceType?: string | null;
    bounceSubType?: string | null;
    statusCode?: string | number | null;
    diagnosticCode?: string | null;
}

const PERMANENT_BOUNCE_TYPES = new Set([
    "hard",
    "hardbounce",
    "permanent",
    "permanentbounce",
    "permanentfailure",
]);

const TRANSIENT_BOUNCE_TYPES = new Set([
    "soft",
    "softbounce",
    "transient",
    "temporary",
    "temporaryfailure",
    "deferred",
]);

const SOFT_BOUNCE_PATTERNS = [
    /\b4\d{2}\b/i,
    /\b4\.\d{1,3}\.\d{1,3}\b/i,
    /mailbox.{0,30}(?:full|over quota|storage)/i,
    /quota.{0,30}(?:exceeded|full|over)/i,
    /temporarily.{0,30}(?:unavailable|deferred|rejected)/i,
    /try.{0,30}again/i,
    /too many connections/i,
    /message deferred/i,
    /insufficient system storage/i,
];

const HARD_BOUNCE_PATTERNS = [
    /\b5\.1\.(?:1|3)\b/i,
    /\b5\.2\.1\b/i,
    /\bno\s+such\s+(?:user|mailbox|recipient)\b/i,
    /\bnosuchuser\b/i,
    /\bdisableduser\b/i,
    /\b(?:user|recipient|mailbox|email address)\b.{0,40}\b(?:unknown|does not exist|not found|invalid)\b/i,
    /\baccount\b.{0,30}\b(?:inactive|disabled|suspended|terminated)\b/i,
    /\binvalid\b.{0,20}\b(?:email address|address|recipient|mailbox)\b/i,
    /\b(?:email address|recipient|mailbox)\b.{0,20}\b(?:invalid|does not exist|not found)\b/i,
];

const POLICY_REJECTION_PATTERN = /\b5\.7\.\d{1,3}\b/i;

function normalizeBounceType(value: string | null | undefined): string {
    return (value ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "");
}

export function classifyBounceEvidence(
    evidence: BounceEvidence,
): BounceKind {
    const providerTypes = [
        normalizeBounceType(evidence.bounceType),
        normalizeBounceType(evidence.bounceSubType),
    ].filter(Boolean);

    const diagnostic = [
        evidence.statusCode == null ? "" : String(evidence.statusCode),
        evidence.diagnosticCode ?? "",
    ].join("\n");

    // Temporary evidence must never cause permanent recipient suppression.
    if (
        providerTypes.some((type) => TRANSIENT_BOUNCE_TYPES.has(type)) ||
        SOFT_BOUNCE_PATTERNS.some((pattern) => pattern.test(diagnostic))
    ) {
        return "SOFT";
    }

    // Policy/authentication/reputation rejections are not proof of an invalid
    // recipient, even when the provider labels the overall bounce permanent.
    if (POLICY_REJECTION_PATTERN.test(diagnostic)) {
        return "UNKNOWN";
    }

    if (providerTypes.some((type) => PERMANENT_BOUNCE_TYPES.has(type))) {
        return "HARD";
    }

    if (HARD_BOUNCE_PATTERNS.some((pattern) => pattern.test(diagnostic))) {
        return "HARD";
    }

    // Generic 5xx responses (550, 551, 554, etc.) are deliberately unknown.
    return "UNKNOWN";
}
