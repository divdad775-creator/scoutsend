"use client";

import { useState, useEffect, useCallback, useMemo, useRef, lazy, Suspense } from "react";
import { useParams, useSearchParams, useRouter, usePathname } from "next/navigation";
import Link from "next/link";
import type { CampaignStatus } from "@/app/components/dashboard/badges";
import { CampaignBadge } from "@/app/components/dashboard/badges";
import { TopBar } from "@/app/components/dashboard/TopBar";
import { SenderRequiredModal } from "@/app/components/campaigns/SenderRequiredModal";
import { useCampaignEventsContext, CampaignSSEEvent } from "@/app/context/CampaignEventsContext";
import { isTechnicalLeak, sanitizeUserMessage, toUserErrorFromResponse, toUserMessage } from "@/lib/user-error";

const LIVE_EVENT_CAP = 30;

const PipelineTabLazy = lazy(() => import("@/app/components/dashboard/Pipeline").then((m) => ({ default: m.PipelineTab })));
const LeadsTabLazy = lazy(() => import("@/app/components/dashboard/LeadsTab").then((m) => ({ default: m.LeadsTab })));
const MessagesTabLazy = lazy(() => import("@/app/components/dashboard/MessageTab").then((m) => ({ default: m.MessagesTab })));
const DeliverabilityTabLazy = lazy(() => import("@/app/components/dashboard/DeliverabilityTab").then((m) => ({ default: m.DeliverabilityTab })));
const DiscoveryRunsPanelLazy = lazy(() => import("@/app/components/dashboard/DiscoveryRunsPanel").then((m) => ({ default: m.DiscoveryRunsPanel })));
const SignalsTabLazy = lazy(() => import("@/app/components/dashboard/SignalsTab").then((m) => ({ default: m.SignalsTab })));
const SequenceTabLazy = lazy(() => import("@/app/components/dashboard/SequenceTab").then((m) => ({ default: m.SequenceTab })));
const CampaignNarrativeLazy = lazy(() => import("@/app/components/dashboard/CampaignNarrative").then((m) => ({ default: m.CampaignNarrative })));

export type Tab = "pipeline" | "leads" | "messages" | "deliverability" | "discovery" | "signals" | "sequence";

const PAUSABLE_STATUSES = [
    "SENDING",
    "QUEUED",
    "GENERATING",
    "RESEARCHING",
    "REVIEW",
] as const satisfies readonly CampaignStatus[];

const POLLING_STATUSES = [
    "QUEUED",
    "RESEARCHING",
    "GENERATING",
    "REVIEW",
    "SENDING",
    "FAILED",
] as const satisfies readonly CampaignStatus[];

const PIPELINE_STAGES = [
    { label: "Queued", status: "QUEUED" },
    { label: "Researching", status: "RESEARCHING" },
    { label: "Generating", status: "GENERATING" },
    { label: "Review", status: "REVIEW" },
    { label: "Sending", status: "SENDING" },
] as const satisfies readonly { label: string; status: typeof POLLING_STATUSES[number] }[];

interface Campaign {
    id: string;
    name: string;
    description: string | null;
    status: CampaignStatus;
    icpDescription: string | null;
    targetIndustry: string | null;
    targetRegion: string | null;
    dailySendLimit: number | null;
    senderDomain: string | null;
    senderMailboxId: string | null;
    linkedInAccountId: string | null;
    outreachApprovalMode: string | null;
    pauseReason: string | null;
    lastFailureMessage: string | null;
    leads: { id: string }[];
    _count?: { leads: number };
    createdAt: string;
    updatedAt: string;
}

const TABS: { id: Tab; label: string; icon: React.ReactNode }[] = [
    {
        id: "pipeline",
        label: "Pipeline",
        icon: (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
            </svg>
        ),
    },
    {
        id: "leads",
        label: "Leads",
        icon: (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
            </svg>
        ),
    },
    {
        id: "messages",
        label: "Messages",
        icon: (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z" />
                <polyline points="22,6 12,13 2,6" />
            </svg>
        ),
    },
    {
        id: "deliverability",
        label: "Deliverability",
        icon: (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                <polyline points="22 4 12 14.01 9 11.01" />
            </svg>
        ),
    },
    {
        id: "discovery",
        label: "Discovery",
        icon: (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="11" cy="11" r="8" />
                <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
        ),
    },
    {
        id: "signals",
        label: "Signals",
        icon: (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
            </svg>
        ),
    },
    {
        id: "sequence",
        label: "Sequence",
        icon: (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <line x1="8" y1="6" x2="21" y2="6" />
                <line x1="8" y1="12" x2="21" y2="12" />
                <line x1="8" y1="18" x2="21" y2="18" />
                <line x1="3" y1="6" x2="3.01" y2="6" />
                <line x1="3" y1="12" x2="3.01" y2="12" />
                <line x1="3" y1="18" x2="3.01" y2="18" />
            </svg>
        ),
    },
];

const PAUSE_REASON_LABELS: Record<string, string> = {
    BOUNCE_RATE_EXCEEDED: "Bounce rate exceeded 5% threshold",
    COMPLAINT_RATE_EXCEEDED: "Spam complaint rate exceeded limit",
    DOMAIN_BLOCKED: "Sending domain flagged as blocked",
    MANUAL_PAUSE: "Manually paused by operator",
    HEALTH_CHECK_FAILED: "Domain health check failed",
};

const FAILURE_RECOVERY_STEPS: Record<string, { badge: string; label: string; action: string; href: string | null }> = {
    DNS_RECORD_MISSING: { badge: "Domain DNS", label: "Domain authentication needs attention", action: "Verify your SPF, DKIM, and DMARC records in Domain Settings before relaunching.", href: "/dashboard/domains" },
    CREDENTIALS_EXPIRED: { badge: "Mailbox Setup", label: "Mailbox connection expired", action: "Reconnect your sending mailbox in Mailboxes, then relaunch.", href: "/dashboard/mailboxes" },
    LINKEDIN_AUTH_FAILED: { badge: "LinkedIn Setup", label: "LinkedIn connection expired", action: "Reconnect your LinkedIn account in LinkedIn Accounts, then relaunch.", href: "/dashboard/linkedin-accounts" },
    API_LIMIT_REACHED: { badge: "High Traffic", label: "Processing paused briefly", action: "We hit a temporary capacity limit. Wait a few minutes, then click Retry Pipeline — it will continue automatically.", href: null },
    NO_SENDER_CONFIGURED: { badge: "Sender Needed", label: "Connect a sending account", action: "Assign a sending domain, mailbox, or LinkedIn account before launching.", href: null },
    SENDER_UNHEALTHY: { badge: "Mailbox Setup", label: "Sending mailbox needs attention", action: "Check your sending mailbox connection in Mailboxes — it may need re-authentication.", href: "/dashboard/mailboxes" },
    COMPLIANCE_BLOCKED: { badge: "Content Review", label: "Draft wording needs review", action: "Review your ICP description and messaging guidelines in campaign settings, then relaunch.", href: null },
    PIPELINE_TIMEOUT: { badge: "Paused Safely", label: "Processing took longer than expected", action: "Your leads and drafts are safe. Click Retry Pipeline to continue where it left off.", href: null },
    NO_LEADS: { badge: "Leads Needed", label: "Add leads to this campaign", action: "Discover or import at least one lead before launching.", href: null },
    NO_SEQUENCE: { badge: "Sequence Needed", label: "Add email sequence steps", action: "Add at least one sequence step in the Sequence tab before launching.", href: null },
    UNKNOWN_ERROR: { badge: "Paused Safely", label: "Campaign paused due to a temporary issue", action: "Your leads and drafts are safe. Click Retry Pipeline above to continue where it left off, or contact support if this keeps happening.", href: null },
};

function formatRelativeTime(iso: string): string {
    const then = new Date(iso).getTime();
    if (Number.isNaN(then)) return "";
    const diffMs = Date.now() - then;
    const diffSec = Math.max(0, Math.floor(diffMs / 1000));
    if (diffSec < 60) return "just now";
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 30) return `${diffDay}d ago`;
    return new Date(iso).toLocaleDateString();
}

function FailedCampaignBanner({
    message,
    errorCode: passedErrorCode,
    onEdit,
    onSelectTab,
    onConfigureSender,
    onDismiss,
}: {
    message: string | null;
    errorCode?: string | null;
    onEdit: () => void;
    onSelectTab?: (tab: Tab) => void;
    onConfigureSender?: () => void;
    onDismiss?: () => void;
}) {
    const [dismissed, setDismissed] = useState(false);
    if (dismissed) return null;

    const codeMatch = message?.match(/^\[([A-Z_]+)\]\s*(.*)$/);
    const code = passedErrorCode ?? codeMatch?.[1] ?? "UNKNOWN_ERROR";
    const rawDetail = codeMatch?.[2]?.trim() || message?.replace(/^\[[A-Z_]+\]\s*/, "")?.trim() || null;
    const detailText = rawDetail && !isTechnicalLeak(rawDetail) ? sanitizeUserMessage(rawDetail, "") : null;
    const recovery = FAILURE_RECOVERY_STEPS[code] ?? FAILURE_RECOVERY_STEPS["UNKNOWN_ERROR"];
    const ctaHref = recovery.href;

    let ctaButton: React.ReactNode;
    if (code === "NO_SEQUENCE" && onSelectTab) {
        ctaButton = (
            <button
                onClick={() => onSelectTab("sequence")}
                className="text-[10px] font-semibold px-2.5 py-1 rounded-lg border border-[var(--border-red)] text-[var(--red-text)] hover:bg-[var(--red)]/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--red)]"
            >
                Configure Sequence
            </button>
        );
    } else if (code === "NO_LEADS" && onSelectTab) {
        ctaButton = (
            <button
                onClick={() => onSelectTab("discovery")}
                className="text-[10px] font-semibold px-2.5 py-1 rounded-lg border border-[var(--border-red)] text-[var(--red-text)] hover:bg-[var(--red)]/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--red)]"
            >
                Discover Leads
            </button>
        );
    } else if (code === "NO_SENDER_CONFIGURED" && onConfigureSender) {
        ctaButton = (
            <button
                onClick={onConfigureSender}
                className="text-[10px] font-semibold px-2.5 py-1 rounded-lg border border-[var(--border-red)] text-[var(--red-text)] hover:bg-[var(--red)]/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--red)]"
            >
                Configure Sender
            </button>
        );
    } else if (ctaHref) {
        ctaButton = (
            <Link
                href={ctaHref}
                className="text-[10px] font-semibold px-2.5 py-1 rounded-lg border border-[var(--border-red)] text-[var(--red-text)] hover:bg-[var(--red)]/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--red)]"
            >
                {code === "DNS_RECORD_MISSING" ? "Review Domain DNS" : "Fix Now"}
            </Link>
        );
    } else {
        ctaButton = (
            <button
                onClick={onEdit}
                className="text-[10px] font-semibold px-2.5 py-1 rounded-lg border border-[var(--border-red)] text-[var(--red-text)] hover:bg-[var(--red)]/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--red)]"
            >
                Open Settings
            </button>
        );
    }

    return (
        <div className="flex-shrink-0 px-5 py-3 bg-[var(--red-glow)] border-b border-[var(--border-red)]" role="alert" aria-live="polite">
            <div className="flex items-start gap-3">
                <div className="w-5 h-5 rounded-full bg-[var(--red)]/10 border border-[var(--red)]/30 flex items-center justify-center flex-shrink-0 mt-0.5">
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className="text-[var(--red-text)]" aria-hidden="true">
                        <circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" />
                    </svg>
                </div>
                <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-[9px] font-bold tracking-widest uppercase px-1.5 py-0.5 rounded bg-[var(--red)]/15 text-[var(--red-text)] border border-[var(--red)]/20">{recovery.badge}</span>
                        <p className="text-xs font-semibold text-[var(--red-text)]">{recovery.label}</p>
                    </div>
                    <p className="text-[11px] text-[var(--text-secondary)] mt-1 leading-relaxed">
                        {detailText && detailText !== recovery.label ? `${detailText} — ${recovery.action}` : recovery.action}
                    </p>
                </div>
                <div className="flex items-center gap-2 flex-shrink-0">
                    {ctaButton}
                    <button
                        onClick={() => {
                            setDismissed(true);
                            onDismiss?.();
                        }}
                        aria-label="Dismiss banner"
                        className="w-5 h-5 flex items-center justify-center rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors focus-visible:outline-none"
                    >
                        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                    </button>
                </div>
            </div>
        </div>
    );
}

function PauseHealthBanner({
    reason,
    onGoToDeliverability,
    onAcknowledgeAndResume,
    resuming,
}: {
    reason: string | null;
    onGoToDeliverability: () => void;
    onAcknowledgeAndResume: () => void;
    resuming: boolean;
}) {
    const [dismissed, setDismissed] = useState(false);
    if (dismissed) return null;

    const label = reason
        ? (PAUSE_REASON_LABELS[reason] ?? "deliverability protection active")
        : null;

    return (
        <div className="flex-shrink-0 flex items-center gap-3 px-5 py-2 bg-amber-400/5 border-b border-amber-400/20" role="alert" aria-live="polite">
            <div className="w-4 h-4 rounded-full bg-amber-400/10 border border-amber-400/30 flex items-center justify-center flex-shrink-0">
                <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className="text-amber-400" aria-hidden="true">
                    <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                    <line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" />
                </svg>
            </div>
            <div className="flex-1 min-w-0 flex items-baseline gap-2">
                <p className="text-xs font-semibold text-amber-400 whitespace-nowrap">
                    Campaign auto-paused{label ? `: ${label}` : ""}
                </p>
                <p className="text-[10px] text-[var(--text-muted)] truncate">
                    Review your deliverability data before resuming to avoid continued issues.
                </p>
            </div>
            <div className="flex items-center gap-2 flex-shrink-0">
                <button
                    onClick={onGoToDeliverability}
                    className="text-[10px] font-medium px-2.5 py-1 rounded-lg border border-amber-400/30 text-amber-400 hover:bg-amber-400/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                >
                    Review Deliverability
                </button>
                <button
                    onClick={() => { onAcknowledgeAndResume(); setDismissed(true); }}
                    disabled={resuming}
                    className="text-[10px] font-semibold px-2.5 py-1 rounded-lg bg-amber-400/10 border border-amber-400/30 text-amber-400 hover:bg-amber-400/20 transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                >
                    {resuming ? "Resuming…" : "Acknowledge & Resume"}
                </button>
                <button
                    onClick={() => setDismissed(true)}
                    aria-label="Dismiss banner"
                    className="w-5 h-5 flex items-center justify-center rounded text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors focus-visible:outline-none"
                >
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                </button>
            </div>
        </div>
    );
}

async function apiRequest(url: string, init?: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
        return await fetch(url, { credentials: "include", ...init, signal: init?.signal ?? controller.signal });
    } finally {
        clearTimeout(timeout);
    }
}

const SSE_ACTIVE_STATUSES = new Set([
    "QUEUED",
    "RESEARCHING",
    "GENERATING",
    "REVIEW",
    "SENDING",
]);

const INITIAL_FETCH_TIMEOUT_MS = 10_000;
const POLL_MAX_CONSECUTIVE_FAILURES = 5;

function CampaignDetailPageInner() {
    const params = useParams();
    const id = typeof params.id === "string" ? params.id : "";

    const [campaign, setCampaign] = useState<Campaign | null>(null);
    const [initialLoading, setInitialLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [initialLoadComplete, setInitialLoadComplete] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [guidedModal, setGuidedModal] = useState<{ open: boolean; error?: string } | null>(null);
    const searchParams = useSearchParams();
    const pathname = usePathname();
    const router = useRouter();
    const activeTab = (searchParams.get("tab") as Tab | null) ?? "pipeline";

    function setActiveTab(tab: Tab) {
        const params = new URLSearchParams(searchParams.toString());
        params.set("tab", tab);
        router.replace(`${pathname}?${params.toString()}`, { scroll: false });
    }

    const [isPausing, setIsPausing] = useState(false);
    const [isActioning, setIsActioning] = useState(false);
    const [isDiscovering, setIsDiscovering] = useState(false);
    const [isToppingUp, setIsToppingUp] = useState(false);
    const [menuOpen, setMenuOpen] = useState(false);
    const [narrativeOpen, setNarrativeOpen] = useState(false);
    const [liveEvents, setLiveEvents] = useState<CampaignSSEEvent[]>([]);
    const [liveLeadCount, setLiveLeadCount] = useState<number | null>(null);
    const [statsRevision, setStatsRevision] = useState(0);
    const menuRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!menuOpen) return;
        function handleClick(e: MouseEvent) {
            if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
                setMenuOpen(false);
            }
        }
        document.addEventListener("mousedown", handleClick);
        return () => document.removeEventListener("mousedown", handleClick);
    }, [menuOpen]);

    useEffect(() => {
        const stored = window.localStorage.getItem("campaign-narrative-visible");
        if (stored === "true") setNarrativeOpen(true);
    }, []);

    function toggleNarrative() {
        setNarrativeOpen((prev) => {
            const next = !prev;
            window.localStorage.setItem("campaign-narrative-visible", String(next));
            return next;
        });
    }

    const mounted = useRef(false);
    const initialLoadCompleteRef = useRef(false);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    const fetchCampaignStats = useCallback(async (campaignId: string, signal?: AbortSignal) => {
        try {
            const statsRes = await apiRequest(`/api/campaigns/${campaignId}/pipeline-stats`, { cache: "no-store", signal });
            if (!statsRes.ok) return null;
            return await statsRes.json().catch(() => null);
        } catch {
            return null;
        }
    }, []);

    const fetchCampaign = useCallback(async (signal?: AbortSignal): Promise<boolean> => {
        const isInitial = !initialLoadCompleteRef.current;

        if (isInitial) {
            if (mounted.current) setInitialLoading(true);
        } else {
            if (mounted.current) setRefreshing(true);
        }

        try {
            const res = await apiRequest(`/api/campaigns/${id}`, { cache: "no-store", signal });

            if (res.status === 404) {
                if (mounted.current) setError("Campaign not found.");
                return false;
            }
            if (!res.ok) {
                throw new Error(await toUserErrorFromResponse(res, "Couldn't load this campaign right now."));
            }

            const raw = await res.json() as Campaign & { queueJobs?: { errorMessage: string | null }[] };
            const data: Campaign = {
                ...raw,
                lastFailureMessage: raw.queueJobs?.[0]?.errorMessage ?? null,
                _count: raw._count ?? { leads: 0 },
            };

            if (mounted.current) {
                setError(null);
                setCampaign(data);
            }

            void fetchCampaignStats(data.id, signal).then((stats) => {
                if (!mounted.current || !stats) return;
                setCampaign((prev) => prev ? {
                    ...prev,
                    _count: {
                        leads: typeof stats.leadsTotal === "number" ? stats.leadsTotal : (prev._count?.leads ?? 0),
                    },
                } : prev);
            });

            return true;
        } catch (err) {
            if (err instanceof DOMException && err.name === "AbortError") return false;

            const message = toUserMessage(err, "Couldn't load this campaign right now. Please try again.");

            if (!initialLoadCompleteRef.current && mounted.current) {
                setError(message);
            }
            return false;
        } finally {
            initialLoadCompleteRef.current = true;
            setInitialLoadComplete(true);
            setInitialLoading(false);
            setRefreshing(false);
        }
    }, [id, fetchCampaignStats]);

    useEffect(() => {
        if (!id) {
            setError("Invalid campaign ID.");
            setInitialLoading(false);
            return;
        }

        initialLoadCompleteRef.current = false;
        setInitialLoading(true);
        setError(null);

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), INITIAL_FETCH_TIMEOUT_MS);

        fetchCampaign(controller.signal).finally(() => clearTimeout(timeout));

        return () => {
            clearTimeout(timeout);
            controller.abort();
        };
    }, [fetchCampaign, id]);

    useEffect(() => {
        if (!campaign || !POLLING_STATUSES.includes(campaign.status as typeof POLLING_STATUSES[number])) {
            return;
        }
        let cancelled = false;
        const poll = async () => {
            let interval = 5_000;
            let consecutiveFailures = 0;

            while (!cancelled) {
                await new Promise<void>((resolve) => setTimeout(resolve, interval));
                if (cancelled) break;

                const success = await fetchCampaign();

                if (success) {
                    consecutiveFailures = 0;
                    interval = 5_000;
                } else {
                    consecutiveFailures++;
                    interval = Math.min(Math.floor(interval * 1.5), 30_000);
                    if (consecutiveFailures >= POLL_MAX_CONSECUTIVE_FAILURES) break;
                }
            }
        };
        void poll();
        return () => {
            cancelled = true;
        };
    }, [campaign?.status, fetchCampaign]);

    const sseEnabled = !!(campaign && SSE_ACTIVE_STATUSES.has(campaign.status));
    const eventsCtx = useCampaignEventsContext();

    useEffect(() => {
        if (!sseEnabled || !id || !eventsCtx) return;

        setLiveEvents([]);
        setLiveLeadCount(null);

        return eventsCtx.subscribe((event) => {
            if (event.campaignId !== id) return;
            if (event.type === "progress" || event.type === "active" || event.type === "lead") {
                setLiveEvents((prev) => [event, ...prev].slice(0, LIVE_EVENT_CAP));
                if (typeof event.count === "number" && event.count > 0) {
                    setLiveLeadCount(event.count);
                }
            } else if (event.type === "completed" || event.type === "failed") {
                setLiveLeadCount(null);
                setLiveEvents([]);
            }
        });
    }, [sseEnabled, id, eventsCtx]);

    async function handlePause() {
        if (!campaign || isPausing || isActioning) return;
        setActionError(null);
        setIsPausing(true);
        try {
            const res = await apiRequest(`/api/campaigns/${campaign.id}/pause`, { method: "POST" });
            if (!res.ok) {
                throw new Error(await toUserErrorFromResponse(res, "Couldn't pause this campaign right now."));
            }
            await fetchCampaign();
        } catch (err) {
            if (mounted.current) {
                setActionError(toUserMessage(err, "Couldn't pause this campaign right now. Please try again."));
            }
        } finally {
            if (mounted.current) setIsPausing(false);
        }
    }

    async function handleRun() {
        if (!campaign || isActioning || isPausing) return;
        setActionError(null);
        setIsActioning(true);
        try {
            const preflightRes = await apiRequest(`/api/campaigns/${campaign.id}/preflight`, { method: "GET" });
            if (preflightRes.ok) {
                const preflight = await preflightRes.json().catch(() => null);
                if (preflight && !preflight.ready) {
                    const issues: string[] = [];
                    let errorCode = "UNKNOWN_ERROR";
                    if (!preflight.checks?.sender?.configured) {
                        issues.push("Connect a sending account");
                        errorCode = "NO_SENDER_CONFIGURED";
                    } else if (!preflight.checks?.sender?.valid) {
                        issues.push("Sending mailbox needs attention");
                        if (errorCode === "UNKNOWN_ERROR") errorCode = "SENDER_UNHEALTHY";
                    }
                    if (!preflight.checks?.sequence?.valid) {
                        const seqErr = preflight.checks?.sequence?.error || "Add at least one sequence step";
                        issues.push(sanitizeUserMessage(seqErr, "Add at least one sequence step"));
                        if (errorCode === "UNKNOWN_ERROR") errorCode = "NO_SEQUENCE";
                    }
                    if (!preflight.checks?.leads?.valid) {
                        issues.push("Add at least one lead");
                        if (errorCode === "UNKNOWN_ERROR") errorCode = "NO_LEADS";
                    }
                    if (preflight.checks?.sender?.configured && !preflight.checks?.dns?.valid) {
                        const missing = [!preflight.checks.dns.spf && "SPF", !preflight.checks.dns.dkim && "DKIM", !preflight.checks.dns.dmarc && "DMARC"].filter(Boolean).join(", ");
                        issues.push(`Verify domain DNS (${missing})`);
                        if (errorCode === "UNKNOWN_ERROR") errorCode = "DNS_RECORD_MISSING";
                    }
                    const errorMsg = issues.join(" · ");
                    const taggedError = `[${errorCode}] ${errorMsg}`;
                    setActionError(taggedError);

                    // Open SenderRequiredModal ONLY when sender itself is unconfigured or unhealthy
                    if (!preflight.checks?.sender?.configured || !preflight.checks?.sender?.valid) {
                        setGuidedModal({ open: true, error: taggedError });
                    } else if (!preflight.checks?.sequence?.valid) {
                        setActiveTab("sequence");
                    } else if (!preflight.checks?.leads?.valid) {
                        setActiveTab("discovery");
                    }
                    return;
                }
            }
            const res = await apiRequest(`/api/campaigns/${campaign.id}/run`, { method: "POST" });
            if (!res.ok) {
                throw new Error(await toUserErrorFromResponse(res, "Couldn't start this campaign right now."));
            }
            await fetchCampaign();
        } catch (err) {
            if (mounted.current) {
                setActionError(toUserMessage(err, "Couldn't start this campaign right now. Please try again."));
            }
        } finally {
            if (mounted.current) setIsActioning(false);
        }
    }

    async function handleResume() {
        if (!campaign || isActioning || isPausing) return;
        setActionError(null);
        setIsActioning(true);
        try {
            const res = await apiRequest(`/api/campaigns/${campaign.id}/resume`, { method: "POST" });
            if (!res.ok) {
                throw new Error(await toUserErrorFromResponse(res, "Couldn't resume this campaign right now."));
            }
            await fetchCampaign();
        } catch (err) {
            if (mounted.current) {
                setActionError(toUserMessage(err, "Couldn't resume this campaign right now. Please try again."));
            }
        } finally {
            if (mounted.current) setIsActioning(false);
        }
    }

    async function handleDiscover() {
        if (!campaign || isDiscovering || isActioning || isPausing) return;
        setActionError(null);
        setIsDiscovering(true);
        try {
            const res = await apiRequest(`/api/campaigns/${campaign.id}/discover`, { method: "POST" });
            if (!res.ok) {
                throw new Error(await toUserErrorFromResponse(res, "Couldn't start lead discovery right now."));
            }
            await fetchCampaign();
        } catch (err) {
            if (mounted.current) {
                setActionError(toUserMessage(err, "Couldn't start lead discovery right now. Please try again."));
            }
        } finally {
            if (mounted.current) setIsDiscovering(false);
        }
    }

    async function handleTopUp() {
        if (!campaign || isToppingUp || isActioning || isPausing) return;
        setActionError(null);
        setIsToppingUp(true);
        try {
            const res = await apiRequest(`/api/campaigns/${campaign.id}/top-up`, { method: "POST" });
            if (!res.ok) {
                throw new Error(await toUserErrorFromResponse(res, "Couldn't start finding additional leads right now."));
            }
            await fetchCampaign();
        } catch (err) {
            if (mounted.current) {
                setActionError(toUserMessage(err, "Couldn't start finding additional leads right now. Please try again."));
            }
        } finally {
            if (mounted.current) setIsToppingUp(false);
        }
    }

    const leadsCount = useMemo(
        () => {
            if (liveLeadCount !== null) return Math.max(liveLeadCount, campaign?._count?.leads ?? 0);
            return campaign?._count?.leads ?? campaign?.leads?.length ?? 0;
        },
        [campaign, liveLeadCount],
    );

    const facts = useMemo(() => {
        if (!campaign) return [];
        const items: { label: string; value: string; emphasis?: boolean }[] = [
            { label: "Leads", value: leadsCount.toLocaleString(), emphasis: true },
        ];
        const target = [campaign.targetIndustry, campaign.targetRegion].filter(Boolean).join(" · ");
        if (target) items.push({ label: "Target", value: target });
        const domainValue = typeof campaign.senderDomain === "string"
            ? campaign.senderDomain
            : (campaign.senderDomain as { domain?: string } | null)?.domain ?? null;
        if (domainValue) items.push({ label: "Domain", value: domainValue });
        if (campaign.dailySendLimit) items.push({ label: "Daily Limit", value: `${campaign.dailySendLimit}/day` });
        items.push({ label: "Created", value: formatRelativeTime(campaign.createdAt) });
        return items;
    }, [campaign, leadsCount]);

    if (initialLoading) {
        return (
            <div className="flex items-center justify-center h-full">
                <div className="flex flex-col items-center gap-3">
                    <svg className="animate-spin text-[var(--red-text)]" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                    </svg>
                    <p className="text-sm text-[var(--text-muted)]">Loading campaign…</p>
                </div>
            </div>
        );
    }

    if (error || !campaign) {
        const isNotFound = error === "Campaign not found." || error === "Invalid campaign ID.";
        return (
            <div className="flex items-center justify-center h-full px-6">
                <div className="text-center space-y-3 max-w-md">
                    <p className="text-sm font-medium text-[var(--text-primary)]">{error ?? "Campaign not found."}</p>
                    <div className="flex items-center justify-center gap-4 pt-1">
                        {!isNotFound && id && (
                            <button
                                onClick={() => {
                                    initialLoadCompleteRef.current = false;
                                    setInitialLoading(true);
                                    setError(null);
                                    void fetchCampaign();
                                }}
                                className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-[var(--red)] text-white hover:bg-[var(--red-dim)] transition-colors"
                            >
                                Try again
                            </button>
                        )}
                        <Link href="/dashboard/campaigns" className="text-xs text-[var(--text-secondary)] hover:text-[var(--red-text)] hover:underline">
                            ← Back to Campaigns
                        </Link>
                    </div>
                </div>
            </div>
        );
    }



    const canPause = PAUSABLE_STATUSES.includes(campaign.status as typeof PAUSABLE_STATUSES[number]);
    const canRun = campaign.status === "DRAFT" || campaign.status === "FAILED";
    const canResume = campaign.status === "PAUSED" && !campaign.pauseReason;
    const canDiscover = canRun && leadsCount === 0;
    const canTopUp = campaign.status === "QUEUED" || campaign.status === "SENDING" || campaign.status === "PAUSED";
    const currentStageIndex = PIPELINE_STAGES.findIndex((s) => s.status === campaign.status);
    const showStepper = currentStageIndex !== -1;
    const isBusy = isActioning || isPausing || isDiscovering || isToppingUp;

    type PrimaryAction = {
        label: string;
        onClick: () => void;
        pending: boolean;
        tone: "brand" | "amber";
        icon: React.ReactNode;
    };

    let primaryAction: PrimaryAction | null = null;
    if (canPause) {
        primaryAction = {
            label: isPausing ? "Pausing…" : "Pause Campaign",
            onClick: handlePause,
            pending: isPausing,
            tone: "amber",
            icon: (
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1" /><rect x="14" y="4" width="4" height="16" rx="1" /></svg>
            ),
        };
    } else if (canResume) {
        primaryAction = {
            label: isActioning ? "Resuming…" : "Resume Campaign",
            onClick: handleResume,
            pending: isActioning,
            tone: "brand",
            icon: (
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><polygon points="5 3 19 12 5 21 5 3" /></svg>
            ),
        };
    } else if (canRun) {
        const isRetry = campaign.status === "FAILED";
        primaryAction = {
            label: isActioning ? (isRetry ? "Retrying…" : "Starting…") : (isRetry ? "Retry Pipeline" : "Run Campaign"),
            onClick: handleRun,
            pending: isActioning,
            tone: "brand",
            icon: (
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><polygon points="5 3 19 12 5 21 5 3" /></svg>
            ),
        };
    }

    return (
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
            <TopBar
                title={campaign.name}
                breadcrumbs={[{ label: "Campaigns", href: "/dashboard/campaigns" }]}
                actions={
                    <div className="flex items-center gap-2 flex-shrink-0">
                        <button
                            id="btn-discover-leads"
                            onClick={handleDiscover}
                            disabled={!canDiscover || isBusy}
                            title={canDiscover ? undefined : "Available before your first discovery run"}
                            aria-label="Discover leads"
                            className={[
                                "inline-flex items-center gap-2 text-xs font-medium px-3 py-2 rounded-lg transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400",
                                canDiscover ? "text-sky-400 hover:bg-sky-400/10" : "text-[var(--text-muted)] opacity-40 cursor-not-allowed",
                            ].join(" ")}
                        >
                            {isDiscovering ? (
                                <svg className="animate-spin" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56" /></svg>
                            ) : (
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                    <circle cx="11" cy="11" r="8" />
                                    <path d="m21 21-4.35-4.35" />
                                </svg>
                            )}
                            {isDiscovering ? "Discovering…" : "Discover Leads"}
                        </button>

                        {canTopUp && (
                            <button
                                id="btn-top-up-leads"
                                onClick={handleTopUp}
                                disabled={isToppingUp || isBusy}
                                title="Find more leads for this campaign"
                                aria-label="Top up leads"
                                className={[
                                    "inline-flex items-center gap-2 text-xs font-medium px-3 py-2 rounded-lg transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400",
                                    "text-emerald-400 hover:bg-emerald-400/10",
                                    (isToppingUp || isBusy) ? "opacity-40 cursor-not-allowed" : "",
                                ].join(" ")}
                            >
                                {isToppingUp ? (
                                    <svg className="animate-spin" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56" /></svg>
                                ) : (
                                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                        <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                                        <circle cx="9" cy="7" r="4" />
                                        <line x1="19" y1="8" x2="19" y2="14" />
                                        <line x1="22" y1="11" x2="16" y2="11" />
                                    </svg>
                                )}
                                {isToppingUp ? "Topping Up…" : "Top-Up Leads"}
                            </button>
                        )}

                        {primaryAction && (
                            <button
                                onClick={primaryAction.onClick}
                                disabled={isBusy}
                                aria-label={primaryAction.label}
                                className={[
                                    "inline-flex items-center gap-2 text-xs font-semibold px-3.5 py-2 rounded-lg text-white shadow-sm active:scale-[0.97] transition-all duration-150 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--navy-mid)]",
                                    primaryAction.tone === "brand"
                                        ? "bg-[var(--red)] hover:bg-[var(--red-dim)] focus-visible:ring-[var(--red)]"
                                        : "bg-amber-500 hover:bg-amber-600 focus-visible:ring-amber-500",
                                ].join(" ")}
                            >
                                {primaryAction.pending ? (
                                    <svg className="animate-spin" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56" /></svg>
                                ) : primaryAction.icon}
                                {primaryAction.label}
                            </button>
                        )}

                        <div className="relative" ref={menuRef}>
                            <button
                                onClick={() => setMenuOpen((v) => !v)}
                                aria-label="More actions"
                                aria-expanded={menuOpen}
                                className="w-8 h-8 flex items-center justify-center rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--red)]"
                            >
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true">
                                    <circle cx="12" cy="5" r="1.6" />
                                    <circle cx="12" cy="12" r="1.6" />
                                    <circle cx="12" cy="19" r="1.6" />
                                </svg>
                            </button>
                            {menuOpen && (
                                <div className="absolute right-0 mt-1 w-40 rounded-lg bg-[var(--navy-mid)] border border-[var(--border)] shadow-lg py-1 z-20">
                                    <Link
                                        href={`/dashboard/campaigns/${id}/edit`}
                                        className="flex items-center gap-2 px-3 py-2 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)] transition-colors"
                                        onClick={() => setMenuOpen(false)}
                                    >
                                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                                            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                                        </svg>
                                        Edit Campaign
                                    </Link>
                                </div>
                            )}
                        </div>
                    </div>
                }
            />

            {actionError && (
                <FailedCampaignBanner
                    key={actionError}
                    message={actionError}
                    onEdit={() => router.push(`/dashboard/campaigns/${id}/edit`)}
                    onSelectTab={setActiveTab}
                    onConfigureSender={() => setGuidedModal({ open: true, error: actionError })}
                    onDismiss={() => setActionError(null)}
                />
            )}
            {campaign.status === "PAUSED" && campaign.pauseReason && (
                <PauseHealthBanner
                    reason={campaign.pauseReason}
                    onGoToDeliverability={() => setActiveTab("deliverability")}
                    onAcknowledgeAndResume={handleResume}
                    resuming={isActioning}
                />
            )}
            {campaign.status === "FAILED" && !actionError && (
                <FailedCampaignBanner
                    message={campaign.lastFailureMessage}
                    errorCode={((campaign as any).queueJobs?.[0]?.result as any)?.errorClass}
                    onEdit={() => router.push(`/dashboard/campaigns/${id}/edit`)}
                    onSelectTab={setActiveTab}
                    onConfigureSender={() => setGuidedModal({ open: true, error: "[NO_SENDER_CONFIGURED] Assign a sender mailbox" })}
                />
            )}

            <header className="relative flex-shrink-0 border-b border-[var(--border)] bg-[var(--navy-mid)]">
                <div className="flex items-center justify-between gap-4 px-6 py-2">
                    <div className="flex items-center gap-3 flex-wrap text-[11px] text-[var(--text-muted)]">
                        <CampaignBadge status={campaign.status} />
                        
                        <span>&middot;</span>
                        <span className="text-[var(--text-primary)] font-bold tabular-nums">{leadsCount} Leads</span>
                        
                        {campaign.targetIndustry && (
                            <>
                                <span>&middot;</span>
                                <span className="truncate max-w-[200px]" title={campaign.targetIndustry}>{campaign.targetIndustry}</span>
                            </>
                        )}
                        
                        {campaign.dailySendLimit && (
                            <>
                                <span>&middot;</span>
                                <span>{campaign.dailySendLimit}/day limit</span>
                            </>
                        )}
                        
                        {campaign.outreachApprovalMode && (
                            <>
                                <span>&middot;</span>
                                <span className={`font-medium ${
                                    campaign.outreachApprovalMode === "AUTO"
                                        ? "text-emerald-400"
                                        : campaign.outreachApprovalMode === "REVIEW_ALL"
                                        ? "text-amber-400"
                                        : "text-[var(--text-secondary)]"
                                }`}>
                                    {campaign.outreachApprovalMode === "AUTO"
                                        ? "Auto-approve"
                                        : campaign.outreachApprovalMode === "REVIEW_ALL"
                                        ? "Review all"
                                        : "Review borderline"}
                                </span>
                            </>
                        )}
                        
                        <span>&middot;</span>
                        <span>Created {formatRelativeTime(campaign.createdAt)}</span>
                        
                        <span className="text-[var(--text-muted)] opacity-50">
                            (Updated {formatRelativeTime(campaign.updatedAt)})
                        </span>
                    </div>

                    <div className="flex items-center gap-6 flex-shrink-0">
                        {showStepper && (
                            <div className="flex items-center gap-2" title={`Stage: ${PIPELINE_STAGES[currentStageIndex].label}`}>
                                <span className="text-[10px] text-[var(--text-secondary)] font-semibold uppercase tracking-wider">
                                    Pipeline
                                </span>
                                <div className="flex items-center gap-0.5 w-16">
                                    {PIPELINE_STAGES.map((stage, i) => (
                                        <div
                                            key={stage.status}
                                            className={`h-1 flex-1 rounded-full ${
                                                i < currentStageIndex
                                                    ? "bg-emerald-400"
                                                    : i === currentStageIndex
                                                    ? "bg-[var(--red)] animate-pulse"
                                                    : "bg-[var(--surface-2)]"
                                            }`}
                                        />
                                    ))}
                                </div>
                                <span className="text-[10px] font-bold text-[var(--text-primary)]">
                                    {PIPELINE_STAGES[currentStageIndex].label}
                                </span>
                            </div>
                        )}

                        <button
                            onClick={toggleNarrative}
                            aria-expanded={narrativeOpen}
                            className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-1 rounded bg-[var(--surface-2)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-3)] transition-colors"
                        >
                            <svg
                                width="8"
                                height="8"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="3"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                className={`transition-transform duration-150 ${narrativeOpen ? "rotate-90" : ""}`}
                                aria-hidden="true"
                            >
                                <polyline points="9 18 15 12 9 6" />
                            </svg>
                            AI Summary
                        </button>
                    </div>
                </div>

                {campaign.description && (
                    <div className="px-6 pb-2 -mt-1">
                        <p className="text-[11px] text-[var(--text-muted)] truncate max-w-4xl leading-none">
                            {campaign.description}
                        </p>
                    </div>
                )}

                {narrativeOpen && (
                    <div
                        className={
                            activeTab === "pipeline"
                                ? "px-6 pb-3 border-t border-[var(--border)] pt-2 bg-[var(--navy-deep)]/35"
                                : "absolute left-0 right-0 top-full z-30 px-6 pb-3 border-t border-b border-[var(--border)] pt-2 bg-[var(--navy-mid)] shadow-2xl max-h-[40vh] overflow-y-auto"
                        }
                    >
                        <div className={activeTab === "pipeline" ? "" : "flex items-start justify-between gap-4"}>
                            <div className="flex-1 min-w-0">
                                <Suspense fallback={
                                    <div className="flex items-center gap-2 text-xs text-[var(--text-muted)] py-1">
                                        <svg className="animate-spin" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56" /></svg>
                                        Loading AI summary…
                                    </div>
                                }>
                                    <CampaignNarrativeLazy campaignId={campaign.id} />
                                </Suspense>
                            </div>
                            {activeTab !== "pipeline" && (
                                <button
                                    type="button"
                                    onClick={toggleNarrative}
                                    aria-label="Collapse AI summary"
                                    className="text-[11px] font-medium px-2 py-1 rounded border border-[var(--border)] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)] flex-shrink-0"
                                >
                                    Collapse
                                </button>
                            )}
                        </div>
                    </div>
                )}
            </header>

            <nav className="flex gap-1 px-6 -mb-px" role="tablist" aria-label="Campaign sections">
                {TABS.map((tab) => (
                    <button
                        key={tab.id}
                        id={`tab-${tab.id}`}
                        role="tab"
                        aria-selected={activeTab === tab.id}
                        aria-controls={`panel-${tab.id}`}
                        onClick={() => setActiveTab(tab.id)}
                        className={[
                            "inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium border-b-2 transition-all duration-150",
                            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--red)] focus-visible:ring-inset",
                            activeTab === tab.id
                                ? "border-[var(--red)] text-[var(--red-text)]"
                                : "border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--border)]",
                        ].join(" ")}
                    >
                        <span aria-hidden="true">{tab.icon}</span>
                        {tab.label}
                        {tab.id === "leads" && leadsCount > 0 && (
                            <span className={`text-[10px] px-1.5 py-0.5 rounded-full ${activeTab === tab.id ? "bg-[var(--red)]/15 text-[var(--red-text)]" : "bg-[var(--surface-2)] text-[var(--text-muted)]"}`}>
                                {leadsCount.toLocaleString()}
                            </span>
                        )}
                    </button>
                ))}
            </nav>

            <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
                <Suspense fallback={
                    <div className="flex items-center justify-center h-48 text-xs text-[var(--text-muted)] gap-2">
                        <svg className="animate-spin text-[var(--red-text)]" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12a9 9 0 1 1-6.219-8.56" /></svg>
                        Loading tab data…
                    </div>
                }>
                    <div role="tabpanel" id="panel-pipeline" aria-labelledby="tab-pipeline" hidden={activeTab !== "pipeline"} className={activeTab === "pipeline" ? "flex-1 min-h-0 overflow-y-auto" : "hidden"}>
                        {activeTab === "pipeline" && (
                            <PipelineTabLazy key={statsRevision} campaignId={campaign.id} status={campaign.status} liveEvents={liveEvents} />
                        )}
                    </div>
                    <div role="tabpanel" id="panel-leads" aria-labelledby="tab-leads" hidden={activeTab !== "leads"} className={activeTab === "leads" ? "flex-1 min-h-0 flex flex-col overflow-hidden" : "hidden"}>
                        {activeTab === "leads" && <LeadsTabLazy campaignId={campaign.id} campaign={campaign} />}
                    </div>
                    <div role="tabpanel" id="panel-messages" aria-labelledby="tab-messages" hidden={activeTab !== "messages"} className={activeTab === "messages" ? "flex-1 min-h-0 flex flex-col overflow-hidden" : "hidden"}>
                        {activeTab === "messages" && <MessagesTabLazy campaignId={campaign.id} onSendComplete={() => setStatsRevision((r) => r + 1)} />}
                    </div>
                    <div role="tabpanel" id="panel-deliverability" aria-labelledby="tab-deliverability" hidden={activeTab !== "deliverability"} className={activeTab === "deliverability" ? "flex-1 min-h-0 overflow-y-auto" : "hidden"}>
                        {activeTab === "deliverability" && <DeliverabilityTabLazy key={statsRevision} campaignId={campaign.id} />}
                    </div>
                    <div role="tabpanel" id="panel-discovery" aria-labelledby="tab-discovery" hidden={activeTab !== "discovery"} className={activeTab === "discovery" ? "flex-1 min-h-0 overflow-y-auto" : "hidden"}>
                        {activeTab === "discovery" && (
                            <div className="px-6 py-6">
                                <DiscoveryRunsPanelLazy campaignId={campaign.id} />
                            </div>
                        )}
                    </div>
                    <div role="tabpanel" id="panel-signals" aria-labelledby="tab-signals" hidden={activeTab !== "signals"} className={activeTab === "signals" ? "flex-1 min-h-0 flex flex-col overflow-hidden" : "hidden"}>
                        {activeTab === "signals" && <SignalsTabLazy campaignId={campaign.id} />}
                    </div>
                    <div role="tabpanel" id="panel-sequence" aria-labelledby="tab-sequence" hidden={activeTab !== "sequence"} className={activeTab === "sequence" ? "flex-1 min-h-0 overflow-y-auto" : "hidden"}>
                        {activeTab === "sequence" && <SequenceTabLazy campaignId={campaign.id} />}
                    </div>
                </Suspense>
            </div>

            <SenderRequiredModal
                open={!!guidedModal?.open}
                campaignId={campaign.id}
                campaignName={campaign.name}
                errorMessage={guidedModal?.error}
                onClose={() => setGuidedModal(null)}
            />
        </div>
    );
}

export default function CampaignDetailPage() {
    return (
        <Suspense fallback={
            <div className="flex items-center justify-center h-full">
                <div className="flex flex-col items-center gap-3">
                    <svg className="animate-spin text-[var(--red-text)]" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                    </svg>
                    <p className="text-sm text-[var(--text-muted)]">Loading campaign…</p>
                </div>
            </div>
        }>
            <CampaignDetailPageInner />
        </Suspense>
    );
}