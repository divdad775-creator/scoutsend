"use client";

import React, { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { isTechnicalLeak, sanitizeUserMessage } from "@/lib/user-error";

export interface SenderRequiredModalProps {
    open: boolean;
    campaignId?: string;
    campaignName?: string;
    errorMessage?: string | null;
    onClose: () => void;
}

type PreflightCondition = "NO_SENDER_CONFIGURED" | "SENDER_UNHEALTHY" | "NO_LEADS" | "NO_SEQUENCE" | "DNS_RECORD_MISSING" | "UNKNOWN";

const CONDITION_CONFIG: Record<PreflightCondition, {
    badge: string;
    title: string;
    description: (name: string) => string;
    icon: "mail" | "leads" | "sequence" | "dns" | "warning";
    actions: { label: string; description: string; href: string; color: string }[];
}> = {
    NO_SENDER_CONFIGURED: {
        badge: "Sender Required",
        title: "No Sender Configured",
        description: (name) => `Campaign "${name}" has no sender configured. Set a sender domain, mailbox, or LinkedIn account before running.`,
        icon: "mail",
        actions: [
            { label: "Connect Sender Domain", description: "Authorize custom domain with SPF, DKIM & DMARC.", href: "/dashboard/domains", color: "indigo" },
            { label: "Configure Mailbox", description: "Connect Google, Outlook, or SMTP sending mailbox.", href: "/dashboard/mailboxes", color: "emerald" },
            { label: "Connect LinkedIn Account", description: "Link social profile for social selling & InMail.", href: "/dashboard/linkedin-accounts", color: "sky" },
        ],
    },
    SENDER_UNHEALTHY: {
        badge: "Sender Issue",
        title: "Sender Connection Needs Attention",
        description: (name) => `The sender mailbox assigned to "${name}" is not healthy. It may need re-authentication or its connection may have expired.`,
        icon: "warning",
        actions: [
            { label: "Check Mailbox Connection", description: "Re-authenticate or verify your sending mailbox.", href: "/dashboard/mailboxes", color: "amber" },
        ],
    },
    NO_LEADS: {
        badge: "Leads Required",
        title: "Add Leads to Campaign",
        description: (name) => `Campaign "${name}" needs at least one lead before launching.`,
        icon: "leads",
        actions: [],
    },
    NO_SEQUENCE: {
        badge: "Sequence Required",
        title: "Add Email Sequence Steps",
        description: (name) => `Campaign "${name}" has no email sequence steps. Add at least one step before launching.`,
        icon: "sequence",
        actions: [],
    },
    DNS_RECORD_MISSING: {
        badge: "DNS Issue",
        title: "Fix Domain Authentication",
        description: (name) => `The sending domain for "${name}" has DNS authentication issues. Verify your SPF, DKIM, and DMARC records.`,
        icon: "dns",
        actions: [
            { label: "Review Domain Settings", description: "Check and fix SPF, DKIM & DMARC records.", href: "/dashboard/domains", color: "indigo" },
        ],
    },
    UNKNOWN: {
        badge: "Error",
        title: "Campaign Cannot Start",
        description: (name) => `Campaign "${name}" encountered an issue. Review the details below.`,
        icon: "warning",
        actions: [],
    },
};

function parseErrorCode(errorMessage?: string | null): PreflightCondition {
    if (!errorMessage) return "UNKNOWN";
    const match = errorMessage.match(/^\[([A-Z_]+)\]/);
    const code = match?.[1];
    if (code && code in CONDITION_CONFIG) return code as PreflightCondition;
    return "UNKNOWN";
}

function getDetailMessage(errorMessage?: string | null): string {
    if (!errorMessage) return "";
    const stripped = errorMessage.replace(/^\[[A-Z_]+\]\s*/, "").trim();
    if (!stripped || isTechnicalLeak(stripped)) return "";
    return sanitizeUserMessage(stripped, "");
}

function ConditionIcon({ icon }: { icon: "mail" | "leads" | "sequence" | "dns" | "warning" }) {
    switch (icon) {
        case "mail":
            return (
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z" />
                    <polyline points="22,6 12,13 2,6" />
                </svg>
            );
        case "leads":
            return (
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                    <circle cx="9" cy="7" r="4" />
                    <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                </svg>
            );
        case "sequence":
            return (
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="8" y1="6" x2="21" y2="6" />
                    <line x1="8" y1="12" x2="21" y2="12" />
                    <line x1="8" y1="18" x2="21" y2="18" />
                    <line x1="3" y1="6" x2="3.01" y2="6" />
                    <line x1="3" y1="12" x2="3.01" y2="12" />
                    <line x1="3" y1="18" x2="3.01" y2="18" />
                </svg>
            );
        case "dns":
            return (
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                </svg>
            );
        case "warning":
            return (
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                    <line x1="12" y1="9" x2="12" y2="13" />
                    <line x1="12" y1="17" x2="12.01" y2="17" />
                </svg>
            );
    }
}

const COLOR_CLASSES: Record<string, { bg: string; border: string; text: string }> = {
    indigo: { bg: "bg-indigo-500/10", border: "border-indigo-500/20", text: "text-indigo-400" },
    emerald: { bg: "bg-emerald-500/10", border: "border-emerald-500/20", text: "text-emerald-400" },
    sky: { bg: "bg-sky-500/10", border: "border-sky-500/20", text: "text-sky-400" },
    amber: { bg: "bg-amber-500/10", border: "border-amber-500/20", text: "text-amber-400" },
};

function ActionButton({
    label,
    description,
    color,
    onClick,
}: {
    label: string;
    description: string;
    color: string;
    onClick: () => void;
}) {
    const c = COLOR_CLASSES[color] ?? COLOR_CLASSES.indigo;
    return (
        <button
            onClick={onClick}
            className="w-full text-left p-3.5 rounded-xl bg-[var(--surface-2)] hover:bg-[var(--surface)] border border-[var(--border)] hover:border-[var(--border-red)] transition-all duration-150 flex items-center justify-between group"
        >
            <div className="flex items-center gap-3">
                <div className={`w-8 h-8 rounded-lg ${c.bg} border ${c.border} flex items-center justify-center ${c.text}`}>
                    <ConditionIcon icon="mail" />
                </div>
                <div>
                    <h3 className="text-xs font-semibold text-[var(--text-primary)] group-hover:text-[var(--red)] transition-colors">
                        {label}
                    </h3>
                    <p className="text-[11px] text-[var(--text-muted)] font-sans">{description}</p>
                </div>
            </div>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className="text-[var(--text-muted)] group-hover:text-[var(--red)] transition-colors">
                <polyline points="9 18 15 12 9 6" />
            </svg>
        </button>
    );
}

export function SenderRequiredModal({
    open,
    campaignId,
    campaignName = "Campaign",
    errorMessage,
    onClose,
}: SenderRequiredModalProps) {
    const router = useRouter();
    const dialogRef = useRef<HTMLDialogElement>(null);

    useEffect(() => {
        if (open) {
            dialogRef.current?.showModal();
        } else {
            dialogRef.current?.close();
        }
    }, [open]);

    if (!open) return null;

    const condition = parseErrorCode(errorMessage);
    const config = CONDITION_CONFIG[condition];
    const detailMessage = getDetailMessage(errorMessage);

    return (
        <dialog
            ref={dialogRef}
            onClose={onClose}
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/65 w-full h-full max-w-full max-h-full outline-none backdrop:bg-black/65"
            aria-labelledby="sender-modal-title"
        >
            <div className="relative w-full max-w-lg bg-[var(--surface)] border border-[var(--border)] rounded-2xl p-6 sm:p-7 shadow-[var(--shadow-lg)] space-y-6 animate-fade-up">
                {/* Close button */}
                <button
                    onClick={onClose}
                    className="absolute top-4 right-4 p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)] transition-colors focus-visible:outline-none"
                    aria-label="Close modal"
                >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                        <line x1="18" y1="6" x2="6" y2="18" />
                        <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                </button>

                {/* Header */}
                <div className="flex items-start gap-4 pr-6">
                    <div className="w-12 h-12 rounded-xl bg-[var(--red-glow)] border border-[var(--border-red)] flex items-center justify-center text-[var(--red)] flex-shrink-0">
                        <ConditionIcon icon={config.icon} />
                    </div>
                    <div>
                        <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--red)] font-display">
                            {config.badge}
                        </span>
                        <h2 id="sender-modal-title" className="text-lg font-bold text-[var(--text-primary)] font-display leading-tight">
                            {config.title}
                        </h2>
                        <p className="text-xs text-[var(--text-secondary)] mt-1 leading-relaxed">
                            {config.description(campaignName)}
                        </p>
                        {detailMessage && (
                            <p className="text-[11px] text-[var(--text-muted)] mt-1.5 leading-relaxed">
                                {detailMessage}
                            </p>
                        )}
                    </div>
                </div>

                {/* Guided Next Step Options */}
                <div className="space-y-2.5">
                    <p className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)] font-display">
                        Choose what to do next:
                    </p>

                    {/* Condition-specific actions */}
                    {condition === "NO_LEADS" && (
                        <button
                            onClick={() => {
                                onClose();
                                if (campaignId) router.push(`/dashboard/campaigns/${campaignId}?tab=discovery`);
                                else router.push(`/dashboard/find-leads`);
                            }}
                            className="w-full text-left p-3.5 rounded-xl bg-[var(--surface-2)] hover:bg-[var(--surface)] border border-[var(--border)] hover:border-[var(--border-red)] transition-all duration-150 flex items-center justify-between group"
                        >
                            <div className="flex items-center gap-3">
                                <div className="w-8 h-8 rounded-lg bg-sky-500/10 border border-sky-500/20 flex items-center justify-center text-sky-400">
                                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <circle cx="11" cy="11" r="8" />
                                        <line x1="21" y1="21" x2="16.65" y2="16.65" />
                                    </svg>
                                </div>
                                <div>
                                    <h3 className="text-xs font-semibold text-[var(--text-primary)] group-hover:text-[var(--red)] transition-colors">
                                        Discover AI Prospect Leads
                                    </h3>
                                    <p className="text-[11px] text-[var(--text-muted)]">Run automated ICP lead discovery for this campaign.</p>
                                </div>
                            </div>
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className="text-[var(--text-muted)] group-hover:text-[var(--red)] transition-colors">
                                <polyline points="9 18 15 12 9 6" />
                            </svg>
                        </button>
                    )}

                    {condition === "NO_SEQUENCE" && campaignId && (
                        <button
                            onClick={() => {
                                onClose();
                                router.push(`/dashboard/campaigns/${campaignId}?tab=sequence`);
                            }}
                            className="w-full text-left p-3.5 rounded-xl bg-[var(--surface-2)] hover:bg-[var(--surface)] border border-[var(--border)] hover:border-[var(--border-red)] transition-all duration-150 flex items-center justify-between group"
                        >
                            <div className="flex items-center gap-3">
                                <div className="w-8 h-8 rounded-lg bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400">
                                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <line x1="8" y1="6" x2="21" y2="6" />
                                        <line x1="8" y1="12" x2="21" y2="12" />
                                        <line x1="8" y1="18" x2="21" y2="18" />
                                        <line x1="3" y1="6" x2="3.01" y2="6" />
                                        <line x1="3" y1="12" x2="3.01" y2="12" />
                                        <line x1="3" y1="18" x2="3.01" y2="18" />
                                    </svg>
                                </div>
                                <div>
                                    <h3 className="text-xs font-semibold text-[var(--text-primary)] group-hover:text-[var(--red)] transition-colors">
                                        Go to Sequence Tab
                                    </h3>
                                    <p className="text-[11px] text-[var(--text-muted)]">Add email sequence steps before launching.</p>
                                </div>
                            </div>
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className="text-[var(--text-muted)] group-hover:text-[var(--red)] transition-colors">
                                <polyline points="9 18 15 12 9 6" />
                            </svg>
                        </button>
                    )}

                    {/* Config-driven action buttons (for NO_SENDER_CONFIGURED, SENDER_UNHEALTHY, DNS_RECORD_MISSING) */}
                    {config.actions.map((action) => (
                        <ActionButton
                            key={action.href}
                            label={action.label}
                            description={action.description}
                            color={action.color}
                            onClick={() => {
                                onClose();
                                router.push(action.href);
                            }}
                        />
                    ))}

                    {/* Edit Campaign Settings — show for all conditions except UNKNOWN */}
                    {condition !== "UNKNOWN" && campaignId && (
                        <button
                            onClick={() => {
                                onClose();
                                router.push(`/dashboard/campaigns/${campaignId}/edit`);
                            }}
                            className="w-full text-left p-3.5 rounded-xl bg-[var(--surface-2)] hover:bg-[var(--surface)] border border-[var(--border)] hover:border-[var(--border-red)] transition-all duration-150 flex items-center justify-between group"
                        >
                            <div className="flex items-center gap-3">
                                <div className="w-8 h-8 rounded-lg bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400">
                                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                                        <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                                    </svg>
                                </div>
                                <div>
                                    <h3 className="text-xs font-semibold text-[var(--text-primary)] group-hover:text-[var(--red)] transition-colors">
                                        Edit Campaign Settings
                                    </h3>
                                    <p className="text-[11px] text-[var(--text-muted)] font-sans">Review and update campaign configuration.</p>
                                </div>
                            </div>
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className="text-[var(--text-muted)] group-hover:text-[var(--red)] transition-colors">
                                <polyline points="9 18 15 12 9 6" />
                            </svg>
                        </button>
                    )}
                </div>

                {/* Footer */}
                <div className="pt-2 flex justify-end">
                    <button
                        onClick={onClose}
                        className="px-4 py-2 rounded-lg text-xs font-medium text-[var(--text-secondary)] bg-[var(--surface-2)] hover:bg-[var(--surface)] border border-[var(--border)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--red)]"
                    >
                        Dismiss
                    </button>
                </div>
            </div>
        </dialog>
    );
}
