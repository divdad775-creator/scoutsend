"use client";

import { useState, useMemo, useEffect, useCallback } from "react";

import { leadName } from "@/app/api/src/lib/message";
import { ApprovalStatus, OutreachMessage } from "@/app/api/src/lib/message/messageHelper";
import { EmptyState } from "@/app/components/message/emptyState";
import { MessageListItem } from "@/app/components/message/MessageListItem";
import { NoSelection } from "@/app/components/message/NoSelection";
import { DetailPanel } from "@/app/components/message/DetailPanel";
import { useToast } from "@/app/hooks/useToast";
import { ToastRegion } from "@/app/components/dashboard/ToastRegion";

export type FilterTab = ApprovalStatus | "ALL";

const TABS: { value: FilterTab; label: string }[] = [
    { value: "ALL", label: "All" },
    { value: "PENDING", label: "Pending" },
    { value: "APPROVED", label: "Approved" },
    { value: "REJECTED", label: "Rejected" },
];

function authHeaders(): Record<string, string> {
    const token = typeof window !== "undefined" ? localStorage.getItem("ss_token") : null;
    return {
        ...(token && token.trim() ? { Authorization: `Bearer ${token.trim()}` } : {}),
        "Content-Type": "application/json",
    };
}

export default function MessagesPage() {
    const [messages, setMessages] = useState<OutreachMessage[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [mobileShowDetail, setMobileShowDetail] = useState(false);
    const [filter, setFilter] = useState<FilterTab>("PENDING");
    const [search, setSearch] = useState("");
    const { toasts, addToast, dismiss } = useToast();

    const fetchMessages = useCallback(async () => {
        try {
            setError(null);
            const res = await fetch("/api/outreach-messages", {
                headers: authHeaders(),
                credentials: "include",
            });
            if (!res.ok) throw new Error(`Server error ${res.status}`);
            const data = await res.json();
            const list: OutreachMessage[] = data.data ?? data ?? [];
            setMessages(list);
            setSelectedId((prev) => {
                if (prev && list.find((m) => m.id === prev)) return prev;
                return list.find((m) => m.approvalStatus === "PENDING")?.id ?? null;
            });
        } catch (err) {
            setError(err instanceof Error ? err.message : "Failed to load messages");
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        fetchMessages();
    }, [fetchMessages]);

    const counts = useMemo(
        () => ({
            ALL: messages.length,
            PENDING: messages.filter((m) => m.approvalStatus === "PENDING").length,
            APPROVED: messages.filter((m) => m.approvalStatus === "APPROVED").length,
            REJECTED: messages.filter((m) => m.approvalStatus === "REJECTED").length,
        }),
        [messages]
    );

    const filtered = useMemo(() => {
        let list = messages;
        if (filter !== "ALL") list = list.filter((m) => m.approvalStatus === filter);
        if (search.trim()) {
            const q = search.toLowerCase();
            list = list.filter(
                (m) =>
                    leadName(m.lead).toLowerCase().includes(q) ||
                    m.lead.companyName.toLowerCase().includes(q) ||
                    m.subject.toLowerCase().includes(q)
            );
        }
        return [...list].sort((a, b) => {
            if (a.approvalStatus === "PENDING" && b.approvalStatus === "PENDING") {
                return (b.spamRiskScore ?? 0) - (a.spamRiskScore ?? 0);
            }
            return 0;
        });
    }, [messages, filter, search]);

    const selected = messages.find((m) => m.id === selectedId) ?? null;

    const handleApprove = useCallback(async (id: string, editedSubject?: string, editedBody?: string) => {
        try {
            const res = await fetch(`/api/outreach-messages/${id}/approve`, {
                method: "POST",
                headers: authHeaders(),
            });
            if (!res.ok) throw new Error(`Approve failed ${res.status}`);
            setMessages((prev) =>
                prev.map((m) => (m.id === id ? {
                    ...m,
                    approvalStatus: "APPROVED" as ApprovalStatus,
                    ...(editedSubject ? { subject: editedSubject } : {}),
                    ...(editedBody ? { body: editedBody } : {})
                } : m))
            );
            setSelectedId((prev) => {
                const nextPending = filtered.find(
                    (m) => m.id !== id && m.approvalStatus === "PENDING"
                );
                return nextPending?.id ?? prev;
            });
        } catch (err) {
            console.error("Approve error:", err);
            addToast("error", "Failed to approve message — please try again");
        }
    }, [filtered, addToast]);

    const handleReject = useCallback(async (id: string) => {
        try {
            const res = await fetch(`/api/outreach-messages/${id}/reject`, {
                method: "POST",
                headers: authHeaders(),
            });
            if (!res.ok) throw new Error(`Reject failed ${res.status}`);
            setMessages((prev) =>
                prev.map((m) => (m.id === id ? { ...m, approvalStatus: "REJECTED" as ApprovalStatus } : m))
            );
            setSelectedId((prev) => {
                const nextPending = filtered.find(
                    (m) => m.id !== id && m.approvalStatus === "PENDING"
                );
                return nextPending?.id ?? prev;
            });
        } catch (err) {
            console.error("Reject error:", err);
            addToast("error", "Failed to reject message — please try again");
        }
    }, [filtered, addToast]);

    return (
        <div className="flex flex-col h-screen overflow-hidden bg-[var(--background)]">
            <ToastRegion toasts={toasts} onDismiss={dismiss} />
            <div className="flex-shrink-0 h-14 border-b border-[var(--border)] pl-14 pr-4 lg:px-6 flex items-center justify-between gap-4 bg-[var(--surface)]">
                <div className="flex items-center gap-3">
                    <h1 className="font-bold text-base text-[var(--text-primary)] tracking-tight">
                        Messages
                    </h1>
                    {counts.PENDING > 0 && (
                        <span className="text-xs font-bold bg-[var(--red)] text-white rounded-full min-w-[18px] h-[18px] flex items-center justify-center px-1 tabular-nums">
                            {counts.PENDING}
                        </span>
                    )}
                </div>

                <div className="relative flex-1 max-w-[280px]">
                    <svg
                        className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)] pointer-events-none"
                        width="13"
                        height="13"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    >
                        <circle cx="11" cy="11" r="8" />
                        <line x1="21" y1="21" x2="16.65" y2="16.65" />
                    </svg>
                    <input
                        type="search"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder="Search messages…"
                        aria-label="Search messages"
                        className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-[var(--surface-2)] border border-[var(--border)] text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:ring-2 focus:ring-[var(--red)]/40 focus:border-[var(--border-red)] transition-colors"
                    />
                </div>
            </div>

            <div className="flex-1 flex overflow-hidden min-h-0">
                <div
                    className={[
                        "w-full md:w-[320px] flex-shrink-0 flex flex-col border-r border-[var(--border)] bg-[var(--surface)]",
                        mobileShowDetail && selected ? "hidden md:flex" : "flex",
                    ].join(" ")}
                >
                    <div className="flex-shrink-0 border-b border-[var(--border)] px-4 pt-3">
                        <div className="flex gap-1" role="tablist" aria-label="Filter messages">
                            {TABS.map((tab) => (
                                <button
                                    key={tab.value}
                                    role="tab"
                                    aria-selected={filter === tab.value}
                                    onClick={() => setFilter(tab.value)}
                                    className={[
                                        "flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition-all duration-150 mb-3",
                                        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--red)]",
                                        filter === tab.value
                                            ? "bg-[var(--red-glow)] text-[var(--red-text)]"
                                            : "text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-2)]",
                                    ].join(" ")}
                                >
                                    {tab.label}
                                    {counts[tab.value] > 0 && (
                                        <span
                                            className={`text-[10px] font-bold rounded-full w-4 h-4 flex items-center justify-center ${filter === tab.value
                                                ? "bg-[var(--red)] text-white"
                                                : "bg-[var(--surface-2)] text-[var(--text-muted)]"
                                                }`}
                                        >
                                            {counts[tab.value]}
                                        </span>
                                    )}
                                </button>
                            ))}
                        </div>
                    </div>

                    <div className="flex-1 overflow-y-auto">
                        {loading ? (
                            <div className="flex items-center justify-center h-32 text-sm text-[var(--text-muted)]">
                                Loading…
                            </div>
                        ) : error ? (
                            <div className="flex flex-col items-center justify-center h-32 gap-2 px-4">
                                <p className="text-sm text-[var(--danger-text)] text-center">{error}</p>
                                <button
                                    onClick={fetchMessages}
                                    className="text-xs text-[var(--red-text)] hover:underline"
                                >
                                    Retry
                                </button>
                            </div>
                        ) : filtered.length === 0 ? (
                            <EmptyState filter={filter} />
                        ) : (
                            filtered.map((msg) => (
                                <MessageListItem
                                    key={msg.id}
                                    message={msg}
                                    selected={selectedId === msg.id}
                                    onClick={() => {
                                        setSelectedId(msg.id);
                                        setMobileShowDetail(true);
                                    }}
                                />
                            ))
                        )}
                    </div>
                </div>

                <div
                    className={[
                        "flex-1 flex flex-col overflow-hidden min-w-0 bg-[var(--background)]",
                        mobileShowDetail && selected ? "flex" : "hidden md:flex",
                    ].join(" ")}
                >
                    {selected ? (
                        <>
                            <div className="md:hidden flex-shrink-0 px-4 py-2.5 border-b border-[var(--border)] bg-[var(--surface)]">
                                <button
                                    type="button"
                                    onClick={() => setMobileShowDetail(false)}
                                    className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                                >
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                        <polyline points="15 18 9 12 15 6" />
                                    </svg>
                                    Back to messages
                                </button>
                            </div>
                            <div className="flex-1 overflow-hidden min-h-0">
                                <DetailPanel
                                    key={selected.id}
                                    message={selected}
                                    onApprove={handleApprove}
                                    onReject={handleReject}
                                />
                            </div>
                        </>
                    ) : (
                        <NoSelection />
                    )}
                </div>
            </div>
        </div>
    );
}