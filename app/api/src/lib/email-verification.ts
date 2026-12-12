export const EMAIL_VERIFICATION_MAX_AGE_MS =
  30 * 24 * 60 * 60 * 1000;

export type EmailVerificationProvider =
  | "ZEROBOUNCE"
  | "NEVERBOUNCE"
  | "HUNTER"
  | "SMTP_PROBE"
  | "MAILS_SO"
  | "EMAILAWESOME";

export type EmailVerificationStatus =
  | "UNKNOWN"
  | "VALID"
  | "INVALID"
  | "RISKY"
  | "CATCH_ALL";

export type CatchAllHandlingPolicy = "SKIP" | "HOLD" | "SEND";

export type UnknownEmailPolicy = "HOLD" | "SEND";

export function isKnownEmailVerificationProvider(
  value: unknown,
): value is EmailVerificationProvider {
  return (
    value === "ZEROBOUNCE" ||
    value === "NEVERBOUNCE" ||
    value === "HUNTER" ||
    value === "SMTP_PROBE" ||
    value === "MAILS_SO" ||
    value === "EMAILAWESOME"
  );
}

export function isUnknownSendEnabled(): boolean {
  return process.env.UNKNOWN_EMAIL_POLICY?.trim().toUpperCase() === "SEND";
}

/** Max share of a campaign's daily capacity that may go to UNKNOWN addresses. */
export function getUnknownEmailMaxShare(): number {
  const raw = Number(process.env.UNKNOWN_EMAIL_MAX_SHARE);
  return Number.isFinite(raw) && raw > 0 && raw <= 1 ? raw : 0.2;
}

/** Minimum 14-day UNKNOWN send sample before the bounce circuit breaker evaluates. */
export function getUnknownEmailBreakerMinSample(): number {
  const raw = Number(process.env.UNKNOWN_EMAIL_BREAKER_MIN_SAMPLE);
  return Number.isInteger(raw) && raw >= 1 ? raw : 30;
}

/** Maximum allowed 14-day bounce rate for UNKNOWN sends before tripping the breaker. */
export function getUnknownEmailBreakerMaxRate(): number {
  const raw = Number(process.env.UNKNOWN_EMAIL_BREAKER_MAX_RATE);
  return Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : 0.05;
}

const ROLE_LOCAL_PARTS = new Set([
  "info",
  "sales",
  "admin",
  "support",
  "contact",
  "hello",
  "office",
  "team",
  "help",
  "billing",
  "accounts",
  "hr",
  "jobs",
  "careers",
  "marketing",
  "press",
  "enquiries",
  "inquiries",
  "service",
  "webmaster",
  "postmaster",
  "abuse",
  "noreply",
  "no-reply",
  "no.reply",
]);

export function isRoleAddress(email: string | null | undefined): boolean {
  const normalized = normalizeEmailCandidate(email);
  if (!normalized) return false;
  const rawLocalPart = normalized.split("@")[0] ?? "";
  const baseLocalPart = rawLocalPart.split("+")[0] ?? "";
  return ROLE_LOCAL_PARTS.has(rawLocalPart) || ROLE_LOCAL_PARTS.has(baseLocalPart);
}

export function isUnknownSendAllowed(lead: {
  email: string | null;
  emailValidationStatus?: string | null;
  emailVerificationProvider?: string | null;
}): boolean {
  return (
    isUnknownSendEnabled() &&
    (lead.emailValidationStatus ?? "UNKNOWN") === "UNKNOWN" &&
    isKnownEmailVerificationProvider(lead.emailVerificationProvider) &&
    !isRoleAddress(lead.email)
  );
}

/** Spread into Prisma `OR: [...]` lists. Empty unless the policy is SEND. */
export function unknownSendWhereClauses(): Array<{
  emailValidationStatus: "UNKNOWN";
  emailVerificationProvider: { not: null };
}> {
  return isUnknownSendEnabled()
    ? [
        {
          emailValidationStatus: "UNKNOWN",
          emailVerificationProvider: { not: null },
        },
      ]
    : [];
}

/**
 * Normalizes a qualification score from either the `[0, 1]` unit scale
 * (e.g. `0.56` -> `56`, `1.0` -> `100`) or the `[0, 100]` percentage scale
 * onto a single canonical `0–100` scale. Returns `null` for missing, negative,
 * or non-finite inputs.
 */
export function normalizeQualificationScoreTo100(
  value: unknown,
): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }

  if (value === 0) return 0;
  if (value <= 1) {
    return Number((value * 100).toFixed(4));
  }

  return Math.min(100, Number(value.toFixed(4)));
}

/**
 * Normalizes a campaign qualification threshold (`0–1` or `0–100`) onto the
 * canonical `0–100` scale, falling back to `defaultThreshold100` (default `50`).
 */
export function normalizeQualificationThresholdTo100(
  value: unknown,
  defaultThreshold100 = 50,
): number {
  const normalized = normalizeQualificationScoreTo100(value);
  if (normalized === null) return defaultThreshold100;
  return normalized;
}

/**
 * Normalize an email candidate and reject obvious redaction/masking.
 * Domain MX availability is deliberately not treated as mailbox verification.
 */
export function normalizeEmailCandidate(value: unknown): string | null {
  if (typeof value !== "string") return null;

  const email = value.trim().toLowerCase();
  const parts = email.split("@");

  if (parts.length !== 2) return null;

  const [localPart, domain] = parts;

  if (!localPart || !domain || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return null;
  }

  // Asterisks and ellipses in prospect data commonly represent redaction.
  // They must never be sent as though they were a real mailbox.
  if (
    localPart.includes("*") ||
    localPart.includes("...") ||
    localPart.includes("…") ||
    /\[(?:redacted|hidden|masked)\]/i.test(localPart)
  ) {
    return null;
  }

  return email;
}

/**
 * Only ZeroBounce's explicit "valid" response establishes validity.
 * Unknown or newly introduced provider statuses fail closed.
 */
export function parseZeroBounceStatus(value: unknown): EmailVerificationStatus {
  if (typeof value !== "string") return "UNKNOWN";

  switch (value.trim().toLowerCase()) {
    case "valid":
      return "VALID";

    case "catch-all":
    case "catchall":
      return "CATCH_ALL";

    case "invalid":
    case "spamtrap":
    case "abuse":
    case "do_not_mail":
      return "INVALID";

    case "risky":
      return "RISKY";

    default:
      return "UNKNOWN";
  }
}

/**
 * Only NeverBounce's explicit "valid" response establishes validity.
 */
export function parseNeverBounceResult(value: unknown): EmailVerificationStatus {
  if (typeof value !== "string") return "UNKNOWN";

  switch (value.trim().toLowerCase()) {
    case "valid":
      return "VALID";

    case "catchall":
    case "catch-all":
      return "CATCH_ALL";

    case "invalid":
    case "disposable":
      return "INVALID";

    case "risky":
      return "RISKY";

    default:
      return "UNKNOWN";
  }
}

export const EMAIL_VERIFICATION_ATTEMPT_MAX_AGE_MS =
  6 * 60 * 60 * 1000;

export interface EmailVerificationAttemptEvidence {
  email: string | null;
  emailVerificationAttemptedAddress: string | null;
  emailVerificationAttemptedAt: Date | string | null;
  emailVerificationProvider: string | null;
  emailValidationStatus: string | null;
}

/**
 * Reuses only a recent, provider-backed UNKNOWN/RISKY result for the exact
 * current email address. This is attempt history, never positive proof.
 */
export function hasRecentEmailVerificationAttempt(
  attempt: EmailVerificationAttemptEvidence,
  now: Date = new Date(),
): boolean {
  if (
    attempt.emailValidationStatus !== "UNKNOWN" &&
    attempt.emailValidationStatus !== "RISKY"
  ) {
    return false;
  }

  if (!isKnownEmailVerificationProvider(attempt.emailVerificationProvider)) {
    return false;
  }

  const currentEmail = normalizeEmailCandidate(attempt.email);
  const attemptedEmail = normalizeEmailCandidate(
    attempt.emailVerificationAttemptedAddress,
  );

  if (!currentEmail || !attemptedEmail || currentEmail !== attemptedEmail) {
    return false;
  }

  if (!attempt.emailVerificationAttemptedAt) return false;

  const attemptedAt =
    attempt.emailVerificationAttemptedAt instanceof Date
      ? attempt.emailVerificationAttemptedAt.getTime()
      : Date.parse(attempt.emailVerificationAttemptedAt);

  if (!Number.isFinite(attemptedAt)) return false;

  const ageMs = now.getTime() - attemptedAt;

  return ageMs >= 0 && ageMs <= EMAIL_VERIFICATION_ATTEMPT_MAX_AGE_MS;
}

export interface EmailVerificationProof {
  email: string | null;
  emailVerified: boolean;
  emailVerifiedAddress: string | null;
  emailVerifiedAt: Date | string | null;
  emailVerificationProvider: string | null;
  emailValidationStatus: string;
}

/**
 * A proof is trusted only for the exact current address, an explicit provider,
 * a VALID status, and a check no older than the configured freshness window.
 */
export function hasFreshEmailVerificationProof(
  proof: EmailVerificationProof,
  now: Date = new Date(),
): boolean {
  if (!proof.emailVerified || proof.emailValidationStatus !== "VALID") {
    return false;
  }

  const currentEmail = normalizeEmailCandidate(proof.email);
  const verifiedEmail = normalizeEmailCandidate(proof.emailVerifiedAddress);

  if (!currentEmail || !verifiedEmail || currentEmail !== verifiedEmail) {
    return false;
  }

  if (!isKnownEmailVerificationProvider(proof.emailVerificationProvider)) {
    return false;
  }

  if (!proof.emailVerifiedAt) return false;

  const verifiedAt =
    proof.emailVerifiedAt instanceof Date
      ? proof.emailVerifiedAt.getTime()
      : Date.parse(proof.emailVerifiedAt);

  if (!Number.isFinite(verifiedAt)) return false;

  const ageMs = now.getTime() - verifiedAt;

  return ageMs >= 0 && ageMs <= EMAIL_VERIFICATION_MAX_AGE_MS;
}

/**
 * Parses Hunter Email Finder / Verifier status strings conservatively.
 * Only `"valid"` establishes `VALID`; `"accept_all"` establishes `CATCH_ALL`;
 * `"invalid"` and `"disposable"` fail closed as `INVALID`; everything else
 * (`"unknown"`, `"webmail"`, unexpected strings) remains `UNKNOWN`.
 */
export function parseHunterVerificationStatus(
  value: unknown,
): EmailVerificationStatus {
  if (typeof value !== "string") return "UNKNOWN";

  switch (value.trim().toLowerCase()) {
    case "valid":
      return "VALID";

    case "accept_all":
    case "accept-all":
    case "catch_all":
    case "catch-all":
      return "CATCH_ALL";

    case "invalid":
    case "disposable":
      return "INVALID";

    case "risky":
      return "RISKY";

    default:
      return "UNKNOWN";
  }
}

/**
 * True ONLY when a mailbox-verification provider determined that the domain is
 * catch-all (`emailValidationStatus === "CATCH_ALL"` or explicit `emailCatchAll === true`
 * without a contradicting `INVALID`/`RISKY` status).
 *
 * Crucially, an MX-only lookup (`emailValidationStatus === "UNKNOWN"`, `emailCatchAll === false`)
 * returns `false` here AND `false` for `hasFreshEmailVerificationProof`, so MX-only
 * addresses are treated as unverified rather than proven non-catch-all.
 */
export function isExplicitCatchAllResult(lead: {
  emailCatchAll?: boolean | null;
  emailValidationStatus?: string | null;
}): boolean {
  if (
    lead.emailValidationStatus === "INVALID" ||
    lead.emailValidationStatus === "RISKY" ||
    lead.emailValidationStatus === "VALID"
  ) {
    return false;
  }

  return (
    lead.emailValidationStatus === "CATCH_ALL" || lead.emailCatchAll === true
  );
}

export type EmailGenerationEligibilityReasonCode =
  | "LINKEDIN_CAMPAIGN"
  | "ALLOWED_VERIFIED"
  | "ALLOWED_CATCH_ALL"
  | "ALLOWED_UNVERIFIED_UNKNOWN"
  | "EMAIL_INVALID"
  | "EMAIL_UNVERIFIED"
  | "EMAIL_CATCH_ALL_SKIPPED"
  | "EMAIL_CATCH_ALL_HELD";

export interface EmailGenerationEligibilityDecision {
  allowed: boolean;
  reasonCode: EmailGenerationEligibilityReasonCode;
  message: string;
}

/**
 * Authoritative email eligibility check before outreach or sequence message generation.
 *
 * Email campaigns require verified email by default (not optionally):
 * - Rejects missing, malformed, masked, non-FOUND, or INVALID emails.
 * - Applies `catchAllPolicy` (`SKIP`, `HOLD`, `SEND`) ONLY when an explicit
 *   catch-all result exists (`isExplicitCatchAllResult`).
 * - Requires `hasFreshEmailVerificationProof` for all non-catch-all addresses,
 *   unless `UNKNOWN_EMAIL_POLICY=SEND` explicitly permits a provider-probed
 *   inconclusive `UNKNOWN` non-role address (`isUnknownSendAllowed`).
 */
export function evaluateEmailGenerationEligibility(params: {
  lead: {
    email: string | null;
    emailStatus?: string | null;
    emailVerified?: boolean | null;
    emailVerifiedAddress?: string | null;
    emailVerifiedAt?: Date | string | null;
    emailVerificationProvider?: string | null;
    emailValidationStatus?: string | null;
    emailCatchAll?: boolean | null;
  };
  isLinkedInCampaign: boolean;
  catchAllPolicy?: string | null;
  now?: Date;
}): EmailGenerationEligibilityDecision {
  if (params.isLinkedInCampaign) {
    return {
      allowed: true,
      reasonCode: "LINKEDIN_CAMPAIGN",
      message: "LinkedIn campaign does not require email verification",
    };
  }

  const normalizedEmail = normalizeEmailCandidate(params.lead.email);
  if (
    !normalizedEmail ||
    params.lead.emailStatus !== "FOUND" ||
    params.lead.emailValidationStatus === "INVALID"
  ) {
    return {
      allowed: false,
      reasonCode: "EMAIL_INVALID",
      message: "Lead does not have a valid found email",
    };
  }

  if (isExplicitCatchAllResult(params.lead)) {
    const policy = params.catchAllPolicy ?? "SKIP";
    if (policy === "SEND") {
      return {
        allowed: true,
        reasonCode: "ALLOWED_CATCH_ALL",
        message: "Explicit catch-all mailbox permitted by campaign SEND policy",
      };
    }
    if (policy === "HOLD") {
      return {
        allowed: false,
        reasonCode: "EMAIL_CATCH_ALL_HELD",
        message: "Catch-all mailbox held by campaign policy",
      };
    }
    return {
      allowed: false,
      reasonCode: "EMAIL_CATCH_ALL_SKIPPED",
      message: "Catch-all mailbox skipped by campaign policy",
    };
  }

  const hasProof = hasFreshEmailVerificationProof(
    {
      email: normalizedEmail,
      emailVerified: params.lead.emailVerified === true,
      emailVerifiedAddress: params.lead.emailVerifiedAddress ?? null,
      emailVerifiedAt: params.lead.emailVerifiedAt ?? null,
      emailVerificationProvider: params.lead.emailVerificationProvider ?? null,
      emailValidationStatus: params.lead.emailValidationStatus ?? "UNKNOWN",
    },
    params.now ?? new Date(),
  );

  if (!hasProof) {
    if (isUnknownSendAllowed(params.lead)) {
      return {
        allowed: true,
        reasonCode: "ALLOWED_UNVERIFIED_UNKNOWN",
        message: "Mailbox could not be verified; allowed by UNKNOWN_EMAIL_POLICY=SEND",
      };
    }
    return {
      allowed: false,
      reasonCode: "EMAIL_UNVERIFIED",
      message:
        "Email campaign requires fresh provider-backed mailbox verification before message generation",
    };
  }

  return {
    allowed: true,
    reasonCode: "ALLOWED_VERIFIED",
    message: "Fresh provider-backed mailbox verification proof present",
  };
}

export type SendTimeEmailEligibilityReasonCode =
  | "ALLOWED_VERIFIED"
  | "ALLOWED_CATCH_ALL"
  | "ALLOWED_UNVERIFIED_UNKNOWN"
  | "LEAD_EMAIL_INVALID"
  | "LEAD_EMAIL_VERIFICATION_REQUIRED"
  | "LEAD_EMAIL_CATCH_ALL_SKIPPED"
  | "LEAD_EMAIL_CATCH_ALL_HELD";

export interface SendTimeEmailEligibilityDecision {
  allowed: boolean;
  reasonCode: SendTimeEmailEligibilityReasonCode;
}

/**
 * Fail-closed send-time email verification check shared across
 * `outbound-authorization.service.ts` and `eligibility.service.ts`.
 *
 * `UNKNOWN` (unless provider-probed and allowed by `UNKNOWN_EMAIL_POLICY=SEND`),
 * `RISKY`, `REVEALED`, MX-only records, missing provider attribution,
 * mismatched addresses, and expired verification proofs all fail closed.
 */
export function evaluateSendTimeEmailEligibility(params: {
  lead: {
    email: string | null;
    emailVerified?: boolean | null;
    emailVerifiedAddress?: string | null;
    emailVerifiedAt?: Date | string | null;
    emailVerificationProvider?: string | null;
    emailValidationStatus?: string | null;
    emailCatchAll?: boolean | null;
  };
  catchAllPolicy?: string | null;
  now?: Date;
}): SendTimeEmailEligibilityDecision {
  const normalizedEmail = normalizeEmailCandidate(params.lead.email);
  if (!normalizedEmail || params.lead.emailValidationStatus === "INVALID") {
    return {
      allowed: false,
      reasonCode: "LEAD_EMAIL_INVALID",
    };
  }

  if (isExplicitCatchAllResult(params.lead)) {
    const policy = params.catchAllPolicy ?? "SKIP";
    if (policy === "SEND") {
      return {
        allowed: true,
        reasonCode: "ALLOWED_CATCH_ALL",
      };
    }
    return {
      allowed: false,
      reasonCode:
        policy === "HOLD"
          ? "LEAD_EMAIL_CATCH_ALL_HELD"
          : "LEAD_EMAIL_CATCH_ALL_SKIPPED",
    };
  }

  const hasFreshProof = hasFreshEmailVerificationProof(
    {
      email: normalizedEmail,
      emailVerified: params.lead.emailVerified === true,
      emailVerifiedAddress: params.lead.emailVerifiedAddress ?? null,
      emailVerifiedAt: params.lead.emailVerifiedAt ?? null,
      emailVerificationProvider: params.lead.emailVerificationProvider ?? null,
      emailValidationStatus: params.lead.emailValidationStatus ?? "UNKNOWN",
    },
    params.now ?? new Date(),
  );

  if (!hasFreshProof && isUnknownSendAllowed(params.lead)) {
    return {
      allowed: true,
      reasonCode: "ALLOWED_UNVERIFIED_UNKNOWN",
    };
  }

  if (!hasFreshProof) {
    return {
      allowed: false,
      reasonCode: "LEAD_EMAIL_VERIFICATION_REQUIRED",
    };
  }

  return {
    allowed: true,
    reasonCode: "ALLOWED_VERIFIED",
  };
}
