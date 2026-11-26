export const EMAIL_VERIFICATION_MAX_AGE_MS =
  30 * 24 * 60 * 60 * 1000;

export type EmailVerificationProvider = "ZEROBOUNCE" | "NEVERBOUNCE" | "HUNTER";

export type EmailVerificationStatus =
  | "UNKNOWN"
  | "VALID"
  | "INVALID"
  | "RISKY"
  | "CATCH_ALL";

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

  if (
    proof.emailVerificationProvider !== "ZEROBOUNCE" &&
    proof.emailVerificationProvider !== "NEVERBOUNCE" &&
    proof.emailVerificationProvider !== "HUNTER"
  ) {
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
