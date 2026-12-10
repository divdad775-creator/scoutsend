/**
 * Pure presentation & pagination helpers for the Campaign Leads view.
 */

export function getPaginationWindow(
  currentPage: number,
  totalPages: number,
  windowSize = 5
): number[] {
  if (totalPages <= 1) return [];
  const safeSize = Math.max(1, Math.min(windowSize, totalPages));
  const half = Math.floor(safeSize / 2);
  let start = Math.max(1, currentPage - half);
  const end = Math.min(totalPages, start + safeSize - 1);
  if (end - start + 1 < safeSize) {
    start = Math.max(1, end - safeSize + 1);
  }
  const pages: number[] = [];
  for (let p = start; p <= end; p++) pages.push(p);
  return pages;
}

export function getPaginationRangeLabel(
  page: number,
  limit: number,
  visibleCount: number,
  total: number
): string {
  if (total === 0 || visibleCount === 0) return "Showing 0 leads";
  const safePage = Math.max(1, page);
  const start = (safePage - 1) * limit + 1;
  const end = Math.min(total, start + visibleCount - 1);
  return `Showing ${start}–${end} of ${total} leads`;
}

export function formatWebsiteDomain(
  rawUrl: string | null | undefined
): { display: string; href: string } | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  if (/^(javascript|data|vbscript):/i.test(trimmed)) return null;

  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const host = parsed.hostname.replace(/^www\./i, "");
    if (!host) return null;
    return {
      display: host,
      href: parsed.toString(),
    };
  } catch {
    return null;
  }
}

export interface LeadIdentityInput {
  id?: string;
  firstName?: string | null;
  lastName?: string | null;
  companyName: string;
  title?: string | null;
}

export function resolveLeadIdentity(lead: LeadIdentityInput): {
  isCompanyOnly: boolean;
  primaryName: string;
  secondaryLine: string;
  initials: string;
} {
  const first = lead.firstName?.trim() ?? "";
  const last = lead.lastName?.trim() ?? "";
  const company = lead.companyName?.trim() || "";
  const title = lead.title?.trim() || "";

  if (first || last) {
    const primaryName = [first, last].filter(Boolean).join(" ");
    const secondaryLine = [title, company].filter(Boolean).join(" · ");
    const initials = last && first
      ? `${first[0]}${last[0]}`.toUpperCase()
      : (primaryName[0] ?? "?").toUpperCase();
    return {
      isCompanyOnly: false,
      primaryName,
      secondaryLine,
      initials,
    };
  }

  const primaryName = company || "Unknown company";
  const secondaryLine = title ? `${title} · Needs contact` : "Needs contact";
  return {
    isCompanyOnly: true,
    primaryName,
    secondaryLine,
    initials: (primaryName[0] ?? "?").toUpperCase(),
  };
}

const AVATAR_TONES = [
  "bg-sky-500/15 text-sky-300 border-sky-500/25",
  "bg-violet-500/15 text-violet-300 border-violet-500/25",
  "bg-emerald-500/15 text-emerald-300 border-emerald-500/25",
  "bg-amber-500/15 text-amber-300 border-amber-500/25",
  "bg-rose-500/15 text-rose-300 border-rose-500/25",
  "bg-indigo-500/15 text-indigo-300 border-indigo-500/25",
];

export function getAvatarToneClass(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return AVATAR_TONES[hash % AVATAR_TONES.length];
}

export type EmailTrustKind =
  | "verified"
  | "bounced"
  | "invalid"
  | "suppressed"
  | "pending"
  | "unverified"
  | "missing";

export interface EmailTrustMeta {
  kind: EmailTrustKind;
  label: string;
  pillClass: string;
  dotClass: string;
}

export function getEmailTrustMeta(lead: {
  email?: string | null;
  emailStatus?: string | null;
  emailValidationStatus?: string | null;
  emailVerified?: boolean;
  emailVerifiedAddress?: string | null;
}): EmailTrustMeta {
  const email = lead.email?.trim() ?? "";
  if (!email) {
    return {
      kind: "missing",
      label: "Missing email",
      pillClass: "bg-[var(--surface-2)] text-[var(--text-muted)] border-[var(--border)]",
      dotClass: "bg-[var(--text-muted)]",
    };
  }

  const status = (lead.emailStatus ?? "").toUpperCase();
  const validation = (lead.emailValidationStatus ?? "").toUpperCase();

  if (status === "BOUNCED" || validation === "BOUNCED") {
    return {
      kind: "bounced",
      label: "Bounced",
      pillClass: "bg-red-500/12 text-red-400 border-red-500/25",
      dotClass: "bg-red-400",
    };
  }
  if (status === "INVALID" || validation === "INVALID") {
    return {
      kind: "invalid",
      label: "Invalid",
      pillClass: "bg-red-500/12 text-red-400 border-red-500/25",
      dotClass: "bg-red-400",
    };
  }
  if (status === "SUPPRESSED") {
    return {
      kind: "suppressed",
      label: "Suppressed",
      pillClass: "bg-amber-500/12 text-amber-400 border-amber-500/25",
      dotClass: "bg-amber-400",
    };
  }
  const verifiedMatches =
    !lead.emailVerifiedAddress ||
    lead.emailVerifiedAddress.trim().toLowerCase() === email.toLowerCase();
  if (lead.emailVerified && verifiedMatches) {
    return {
      kind: "verified",
      label: "Verified email",
      pillClass: "bg-emerald-500/12 text-emerald-400 border-emerald-500/25",
      dotClass: "bg-emerald-400",
    };
  }
  if (status === "PENDING" || status === "PENDING_VERIFICATION") {
    return {
      kind: "pending",
      label: "Verifying email",
      pillClass: "bg-amber-500/12 text-amber-400 border-amber-500/25",
      dotClass: "bg-amber-400",
    };
  }
  return {
    kind: "unverified",
    label: "Unverified email",
    pillClass: "bg-[var(--surface-2)] text-[var(--text-muted)] border-[var(--border)]",
    dotClass: "bg-zinc-400",
  };
}

