"use client";

import React, { useEffect, useState } from "react";
import { ApiError, apiFetchJson } from "@/lib/api-fetch";

export interface PlatformStats {
    users: {
        total: number;
        admins: number;
        operators: number;
        reviewers: number;
        last7Days: number;
    };
    campaigns: { total: number; active: number; completed: number; failed: number };
    leads: { total: number; last7Days: number };
    messages: { total: number; sent: number; pending: number };
    mailboxes: { total: number };
    domains: { total: number; healthy: number };
    replies: { total: number; positive: number };
}

export interface QueueSnapshot {
    name: string;
    waiting: number;
    active: number;
    delayed: number;
    failed: number;
    completed: number;
}

export interface SystemHealth {
    db: { ok: boolean; latencyMs: number };
    redis: { ok: boolean; latencyMs: number; memoryMb: number | null };
    queues: QueueSnapshot[];
    uptimeSeconds: number;
}

export interface AdminLoadError {
    message: string;
    status?: number;
    retryAfterSeconds?: number;
    retryAvailableAt?: number;
}

export interface AdminOverviewDataState {
    stats: PlatformStats | null;
    health: SystemHealth | null;
    statsError: AdminLoadError | null;
    healthError: AdminLoadError | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

export function isPlatformStats(value: unknown): value is PlatformStats {
    if (!isRecord(value)) return false;
    const { users, campaigns, leads, messages, mailboxes, domains, replies } = value;
    if (!isRecord(users) || !isRecord(campaigns) || !isRecord(leads) || !isRecord(messages)) {
        return false;
    }
    if (!isRecord(mailboxes) || !isRecord(domains) || !isRecord(replies)) {
        return false;
    }

    return (
        isFiniteNumber(users.total) &&
        isFiniteNumber(users.admins) &&
        isFiniteNumber(users.operators) &&
        isFiniteNumber(users.reviewers) &&
        isFiniteNumber(users.last7Days) &&
        isFiniteNumber(campaigns.total) &&
        isFiniteNumber(campaigns.active) &&
        isFiniteNumber(campaigns.completed) &&
        isFiniteNumber(campaigns.failed) &&
        isFiniteNumber(leads.total) &&
        isFiniteNumber(leads.last7Days) &&
        isFiniteNumber(messages.total) &&
        isFiniteNumber(messages.sent) &&
        isFiniteNumber(messages.pending) &&
        isFiniteNumber(mailboxes.total) &&
        isFiniteNumber(domains.total) &&
        isFiniteNumber(domains.healthy) &&
        isFiniteNumber(replies.total) &&
        isFiniteNumber(replies.positive)
    );
}

export function isSystemHealth(value: unknown): value is SystemHealth {
    if (!isRecord(value)) return false;
    const { db, redis, queues, uptimeSeconds } = value;
    if (!isRecord(db) || !isRecord(redis) || !Array.isArray(queues)) {
        return false;
    }
    if (
        typeof db.ok !== "boolean" ||
        !isFiniteNumber(db.latencyMs) ||
        typeof redis.ok !== "boolean" ||
        !isFiniteNumber(redis.latencyMs) ||
        !(redis.memoryMb === null || isFiniteNumber(redis.memoryMb)) ||
        !isFiniteNumber(uptimeSeconds)
    ) {
        return false;
    }

    return queues.every(
        (q) =>
            isRecord(q) &&
            typeof q.name === "string" &&
            isFiniteNumber(q.waiting) &&
            isFiniteNumber(q.active) &&
            isFiniteNumber(q.delayed) &&
            isFiniteNumber(q.failed) &&
            isFiniteNumber(q.completed),
    );
}

export function toAdminLoadError(
    err: unknown,
    fallbackMessage: string,
    nowMs = Date.now(),
): AdminLoadError {
    if (err instanceof ApiError) {
        const retryAfterSeconds =
            err.status === 429 && typeof err.retryAfterSeconds === "number"
                ? Math.max(0, err.retryAfterSeconds)
                : undefined;
        const message =
            err.status === 429 && retryAfterSeconds && retryAfterSeconds > 0
                ? `${err.message} (retry after ${retryAfterSeconds}s)`
                : err.message || fallbackMessage;
        return {
            message,
            status: err.status,
            retryAfterSeconds,
            retryAvailableAt:
                retryAfterSeconds && retryAfterSeconds > 0
                    ? nowMs + retryAfterSeconds * 1_000
                    : undefined,
        };
    }

    if (err instanceof Error && err.message.trim().length > 0) {
        return { message: err.message };
    }

    return { message: fallbackMessage };
}

export type JsonFetcher = <T = unknown>(url: string, init?: RequestInit) => Promise<T>;

export async function fetchValidatedPlatformStats(
    fetcher: JsonFetcher = apiFetchJson,
): Promise<PlatformStats> {
    const payload = await fetcher<PlatformStats>("/api/admin/stats", { cache: "no-store" });
    if (!isPlatformStats(payload)) {
        throw new Error("Received an invalid platform statistics response from the server.");
    }
    return payload;
}

export async function fetchValidatedSystemHealth(
    fetcher: JsonFetcher = apiFetchJson,
): Promise<SystemHealth> {
    const payload = await fetcher<SystemHealth>("/api/admin/health", { cache: "no-store" });
    if (!isSystemHealth(payload)) {
        throw new Error("Received an invalid system health response from the server.");
    }
    return payload;
}

/**
 * Loads platform stats and system health independently using `Promise.allSettled`.
 * - A failure in one endpoint never hides a valid response from the other.
 * - Previously loaded valid stats/health are preserved when a refresh fails.
 * - HTTP error payloads or malformed bodies are never stored as valid data.
 */
export async function loadAdminOverviewData(
    prev: Pick<AdminOverviewDataState, "stats" | "health">,
    opts?: {
        fetcher?: JsonFetcher;
        nowMs?: number;
        loadStats?: boolean;
        loadHealth?: boolean;
    },
): Promise<AdminOverviewDataState> {
    const fetcher = opts?.fetcher ?? apiFetchJson;
    const nowMs = opts?.nowMs ?? Date.now();
    const shouldLoadStats = opts?.loadStats ?? true;
    const shouldLoadHealth = opts?.loadHealth ?? true;

    const [statsResult, healthResult] = await Promise.allSettled([
        shouldLoadStats ? fetchValidatedPlatformStats(fetcher) : Promise.resolve(prev.stats),
        shouldLoadHealth ? fetchValidatedSystemHealth(fetcher) : Promise.resolve(prev.health),
    ]);

    let nextStats = prev.stats;
    let statsError: AdminLoadError | null = null;
    if (shouldLoadStats) {
        if (statsResult.status === "fulfilled") {
            nextStats = statsResult.value;
            statsError = null;
        } else {
            statsError = toAdminLoadError(
                statsResult.reason,
                "Failed to load platform statistics.",
                nowMs,
            );
        }
    }

    let nextHealth = prev.health;
    let healthError: AdminLoadError | null = null;
    if (shouldLoadHealth) {
        if (healthResult.status === "fulfilled") {
            nextHealth = healthResult.value;
            healthError = null;
        } else {
            healthError = toAdminLoadError(
                healthResult.reason,
                "Failed to load system health.",
                nowMs,
            );
        }
    }

    return {
        stats: nextStats,
        health: nextHealth,
        statsError,
        healthError,
    };
}

export function formatUptime(seconds: number): string {
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (d > 0) return `${d}d ${h}h ${m}m`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
}

export function StatusDot({ ok }: { ok: boolean }) {
    return (
        <span
            className="inline-block w-2 h-2 rounded-full flex-shrink-0"
            style={{ background: ok ? "var(--success)" : "var(--danger)" }}
        />
    );
}

export function StatCard({
    label,
    value,
    sub,
    warn,
}: {
    label: string;
    value: string | number;
    sub?: string;
    warn?: boolean;
}) {
    return (
        <div
            className="rounded-xl p-4 flex flex-col gap-1"
            style={{ background: "var(--navy-mid)", border: "1px solid var(--border)" }}
        >
            <span className="text-xs" style={{ color: "var(--text-muted)" }}>
                {label}
            </span>
            <span
                className="text-2xl font-semibold font-display"
                style={{ color: warn ? "var(--danger-text)" : "var(--text-primary)" }}
            >
                {typeof value === "number" ? value.toLocaleString() : value}
            </span>
            {sub && (
                <span className="text-xs" style={{ color: "var(--text-muted)" }}>
                    {sub}
                </span>
            )}
        </div>
    );
}

export function Skeleton({ className, style }: { className?: string; style?: React.CSSProperties }) {
    return (
        <div
            className={`rounded animate-pulse ${className ?? ""}`}
            style={{ background: "var(--surface-2)", ...style }}
        />
    );
}

function SectionErrorCard({
    title,
    error,
    compact,
    onRetry,
    retrying,
}: {
    title: string;
    error: AdminLoadError;
    compact?: boolean;
    onRetry?: () => void;
    retrying?: boolean;
}) {
    const [remainingSecs, setRemainingSecs] = useState<number>(() => {
        if (!error.retryAvailableAt) return 0;
        return Math.max(0, Math.ceil((error.retryAvailableAt - Date.now()) / 1_000));
    });

    // Only updates the manual retry button cooldown; NEVER auto-fetches or loops.
    useEffect(() => {
        if (!error.retryAvailableAt) {
            setRemainingSecs(0);
            return;
        }
        const update = () => {
            const left = Math.max(0, Math.ceil((error.retryAvailableAt! - Date.now()) / 1_000));
            setRemainingSecs(left);
            return left;
        };
        if (update() <= 0) return;
        const timer = setInterval(() => {
            if (update() <= 0) {
                clearInterval(timer);
            }
        }, 1_000);
        return () => clearInterval(timer);
    }, [error.retryAvailableAt]);

    const cooldownActive = remainingSecs > 0;
    const isRateLimited = error.status === 429;

    return (
        <div
            role="alert"
            className={`rounded-xl flex items-start justify-between gap-4 ${compact ? "px-4 py-3 mb-3" : "p-5"}`}
            style={{
                background: "rgba(229,72,72,0.08)",
                border: "1px solid rgba(229,72,72,0.22)",
            }}
        >
            <div className="space-y-1 min-w-0">
                <p className="text-sm font-medium" style={{ color: "var(--red-text)" }}>
                    {title}
                    {isRateLimited ? " (Rate limited — HTTP 429)" : ""}
                </p>
                <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
                    {error.message}
                </p>
                {compact && (
                    <p className="text-xs" style={{ color: "var(--text-muted)" }}>
                        Showing the last successfully loaded data below.
                    </p>
                )}
            </div>
            {onRetry && (
                <button
                    type="button"
                    onClick={onRetry}
                    disabled={retrying || cooldownActive}
                    className="flex-shrink-0 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    style={{
                        background: "var(--surface-2)",
                        border: "1px solid var(--border)",
                        color: "var(--text-primary)",
                    }}
                >
                    {retrying
                        ? "Retrying…"
                        : cooldownActive
                          ? `Retry in ${remainingSecs}s`
                          : "Retry"}
                </button>
            )}
        </div>
    );
}

export function InfraTable({ health }: { health: SystemHealth }) {
    return (
        <div
            className="rounded-xl overflow-hidden"
            style={{ border: "1px solid var(--border)", background: "var(--navy-mid)" }}
        >
            <table className="w-full text-sm">
                <tbody>
                    {[
                        {
                            label: "PostgreSQL",
                            ok: health.db.ok,
                            detail: health.db.ok
                                ? `Connected · ${health.db.latencyMs}ms`
                                : "Unavailable",
                        },
                        {
                            label: "Redis",
                            ok: health.redis.ok,
                            detail: health.redis.ok
                                ? `Connected · ${health.redis.latencyMs}ms${health.redis.memoryMb != null ? ` · ${health.redis.memoryMb} MB` : ""}`
                                : "Unavailable",
                        },
                    ].map(({ label, ok, detail }) => (
                        <tr key={label} style={{ borderBottom: "1px solid var(--border)" }}>
                            <td
                                className="px-4 py-3 w-36 text-xs"
                                style={{ color: "var(--text-muted)" }}
                            >
                                {label}
                            </td>
                            <td className="px-4 py-3">
                                <div className="flex items-center gap-2">
                                    <StatusDot ok={ok} />
                                    <span
                                        className="text-sm"
                                        style={{ color: "var(--text-primary)" }}
                                    >
                                        {detail}
                                    </span>
                                </div>
                            </td>
                        </tr>
                    ))}
                    <tr style={{ borderBottom: "1px solid var(--border)" }}>
                        <td
                            className="px-4 py-3 w-36 text-xs"
                            style={{ color: "var(--text-muted)" }}
                        >
                            Uptime
                        </td>
                        <td
                            className="px-4 py-3 text-sm font-medium"
                            style={{ color: "var(--text-primary)" }}
                        >
                            {formatUptime(health.uptimeSeconds)}
                        </td>
                    </tr>
                    {health.queues.map((q, i) => (
                        <tr
                            key={q.name}
                            style={{
                                borderBottom:
                                    i < health.queues.length - 1
                                        ? "1px solid var(--border)"
                                        : undefined,
                            }}
                        >
                            <td
                                className="px-4 py-3 text-xs font-mono"
                                style={{ color: "var(--text-muted)" }}
                            >
                                {q.name}
                            </td>
                            <td className="px-4 py-3">
                                <div className="flex items-center gap-4 text-xs">
                                    {[
                                        { k: "active", v: q.active, warn: q.active > 50 },
                                        { k: "waiting", v: q.waiting, warn: false },
                                        { k: "delayed", v: q.delayed, warn: false },
                                        { k: "failed", v: q.failed, warn: q.failed > 0 },
                                    ].map(({ k, v, warn }) => (
                                        <span key={k}>
                                            <span style={{ color: "var(--text-muted)" }}>
                                                {k}{" "}
                                            </span>
                                            <span
                                                style={{
                                                    color: warn
                                                        ? "var(--danger-text)"
                                                        : "var(--text-primary)",
                                                    fontWeight: warn ? 600 : 400,
                                                }}
                                            >
                                                {v}
                                            </span>
                                        </span>
                                    ))}
                                </div>
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

export function OverviewTab({
    stats,
    health,
    statsError,
    healthError,
    statsLoading = false,
    healthLoading = false,
    onRetryStats,
    onRetryHealth,
}: {
    stats: PlatformStats | null;
    health: SystemHealth | null;
    statsError?: AdminLoadError | null;
    healthError?: AdminLoadError | null;
    statsLoading?: boolean;
    healthLoading?: boolean;
    onRetryStats?: () => void;
    onRetryHealth?: () => void;
}) {
    const validStats = isPlatformStats(stats) ? stats : null;
    const validHealth = isSystemHealth(health) ? health : null;

    return (
        <div className="space-y-8">
            <section>
                <p
                    className="text-xs font-medium uppercase tracking-wider mb-3"
                    style={{ color: "var(--text-muted)" }}
                >
                    Platform
                </p>
                {statsError && validStats && (
                    <SectionErrorCard
                        title="Could not refresh platform statistics"
                        error={statsError}
                        compact
                        onRetry={onRetryStats}
                        retrying={statsLoading}
                    />
                )}
                {validStats ? (
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                        <StatCard
                            label="Total users"
                            value={validStats.users.total}
                            sub={`+${validStats.users.last7Days} this week`}
                        />
                        <StatCard
                            label="Total leads"
                            value={validStats.leads.total}
                            sub={`+${validStats.leads.last7Days} this week`}
                        />
                        <StatCard
                            label="Emails sent"
                            value={validStats.messages.sent}
                            sub={`${validStats.messages.pending} pending`}
                        />
                        <StatCard
                            label="Campaigns"
                            value={validStats.campaigns.total}
                            sub={`${validStats.campaigns.active} active`}
                        />
                        <StatCard
                            label="Replies"
                            value={validStats.replies.total}
                            sub={`${validStats.replies.positive} positive`}
                        />
                        <StatCard label="Mailboxes" value={validStats.mailboxes.total} />
                        <StatCard
                            label="Sender domains"
                            value={validStats.domains.total}
                            sub={`${validStats.domains.healthy} healthy`}
                            warn={validStats.domains.healthy < validStats.domains.total}
                        />
                        <StatCard
                            label="Role split"
                            value={`${validStats.users.admins}A · ${validStats.users.operators}O · ${validStats.users.reviewers}R`}
                        />
                    </div>
                ) : statsError ? (
                    <SectionErrorCard
                        title="Platform statistics unavailable"
                        error={statsError}
                        onRetry={onRetryStats}
                        retrying={statsLoading}
                    />
                ) : (
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                        {Array.from({ length: 8 }).map((_, i) => (
                            <Skeleton key={i} className="h-24" />
                        ))}
                    </div>
                )}
            </section>

            <section>
                <p
                    className="text-xs font-medium uppercase tracking-wider mb-3"
                    style={{ color: "var(--text-muted)" }}
                >
                    Infrastructure
                </p>
                {healthError && validHealth && (
                    <SectionErrorCard
                        title="Could not refresh system health"
                        error={healthError}
                        compact
                        onRetry={onRetryHealth}
                        retrying={healthLoading}
                    />
                )}
                {validHealth ? (
                    <InfraTable health={validHealth} />
                ) : healthError ? (
                    <SectionErrorCard
                        title="System health unavailable"
                        error={healthError}
                        onRetry={onRetryHealth}
                        retrying={healthLoading}
                    />
                ) : (
                    <div className="space-y-2">
                        {Array.from({ length: 5 }).map((_, i) => (
                            <Skeleton key={i} className="h-10" />
                        ))}
                    </div>
                )}
            </section>
        </div>
    );
}

export function SystemTab({
    health,
    healthError,
    healthLoading = false,
    onRetryHealth,
}: {
    health: SystemHealth | null;
    healthError?: AdminLoadError | null;
    healthLoading?: boolean;
    onRetryHealth?: () => void;
}) {
    const validHealth = isSystemHealth(health) ? health : null;

    if (!validHealth) {
        if (healthError) {
            return (
                <SectionErrorCard
                    title="System health unavailable"
                    error={healthError}
                    onRetry={onRetryHealth}
                    retrying={healthLoading}
                />
            );
        }
        return (
            <div className="space-y-4">
                {Array.from({ length: 4 }).map((_, i) => (
                    <Skeleton key={i} className="h-36" />
                ))}
            </div>
        );
    }

    return (
        <div className="space-y-6">
            {healthError && (
                <SectionErrorCard
                    title="Could not refresh system health"
                    error={healthError}
                    compact
                    onRetry={onRetryHealth}
                    retrying={healthLoading}
                />
            )}
            <section>
                <p
                    className="text-xs font-medium uppercase tracking-wider mb-3"
                    style={{ color: "var(--text-muted)" }}
                >
                    Services
                </p>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    {[
                        {
                            label: "PostgreSQL",
                            ok: validHealth.db.ok,
                            detail: validHealth.db.ok
                                ? `${validHealth.db.latencyMs}ms round-trip`
                                : "Connection failed",
                        },
                        {
                            label: "Redis",
                            ok: validHealth.redis.ok,
                            detail: validHealth.redis.ok
                                ? `${validHealth.redis.latencyMs}ms${validHealth.redis.memoryMb != null ? ` · ${validHealth.redis.memoryMb} MB used` : ""}`
                                : "Connection failed",
                        },
                        {
                            label: "Process uptime",
                            ok: true,
                            detail: formatUptime(validHealth.uptimeSeconds),
                        },
                    ].map(({ label, ok, detail }) => (
                        <div
                            key={label}
                            className="rounded-xl p-4"
                            style={{
                                background: "var(--navy-mid)",
                                border: "1px solid var(--border)",
                            }}
                        >
                            <div className="flex items-center gap-2 mb-1.5">
                                <StatusDot ok={ok} />
                                <span
                                    className="text-sm font-medium"
                                    style={{ color: "var(--text-primary)" }}
                                >
                                    {label}
                                </span>
                            </div>
                            <p className="text-xs" style={{ color: "var(--text-muted)" }}>
                                {detail}
                            </p>
                        </div>
                    ))}
                </div>
            </section>

            <section>
                <p
                    className="text-xs font-medium uppercase tracking-wider mb-3"
                    style={{ color: "var(--text-muted)" }}
                >
                    BullMQ queues
                </p>
                <div className="space-y-3">
                    {validHealth.queues.map((q) => (
                        <div
                            key={q.name}
                            className="rounded-xl p-4"
                            style={{
                                background: "var(--navy-mid)",
                                border: `1px solid ${q.failed > 0 ? "rgba(229,72,72,0.3)" : "var(--border)"}`,
                            }}
                        >
                            <div className="flex items-center justify-between mb-4">
                                <span
                                    className="text-sm font-medium font-mono"
                                    style={{ color: "var(--text-primary)" }}
                                >
                                    {q.name}
                                </span>
                                {q.failed > 0 && (
                                    <span
                                        className="text-xs px-2 py-0.5 rounded font-medium"
                                        style={{
                                            background: "var(--danger-bg)",
                                            color: "var(--danger-text)",
                                            border: "1px solid var(--danger-border)",
                                        }}
                                    >
                                        {q.failed} failed
                                    </span>
                                )}
                            </div>
                            <div className="grid grid-cols-5 gap-4">
                                {[
                                    { label: "Active", value: q.active, warn: q.active > 50 },
                                    { label: "Waiting", value: q.waiting, warn: q.waiting > 200 },
                                    { label: "Delayed", value: q.delayed, warn: false },
                                    { label: "Failed", value: q.failed, warn: q.failed > 0 },
                                    { label: "Completed", value: q.completed, warn: false },
                                ].map(({ label, value, warn }) => (
                                    <div key={label}>
                                        <p
                                            className="text-xs mb-1"
                                            style={{ color: "var(--text-muted)" }}
                                        >
                                            {label}
                                        </p>
                                        <p
                                            className="text-xl font-semibold"
                                            style={{
                                                color: warn
                                                    ? "var(--danger-text)"
                                                    : "var(--text-primary)",
                                            }}
                                        >
                                            {value.toLocaleString()}
                                        </p>
                                    </div>
                                ))}
                            </div>
                        </div>
                    ))}
                </div>
            </section>
        </div>
    );
}

