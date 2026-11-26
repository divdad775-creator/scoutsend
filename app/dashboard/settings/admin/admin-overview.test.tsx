import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseRetryAfterHeader } from "@/lib/api-fetch";
import {
    type PlatformStats,
    type SystemHealth,
    OverviewTab,
    SystemTab,
    isPlatformStats,
    isSystemHealth,
    loadAdminOverviewData,
} from "./admin-overview";

const VALID_STATS: PlatformStats = {
    users: { total: 42, admins: 2, operators: 30, reviewers: 10, last7Days: 5 },
    campaigns: { total: 12, active: 3, completed: 8, failed: 1 },
    leads: { total: 1250, last7Days: 140 },
    messages: { total: 800, sent: 760, pending: 40 },
    mailboxes: { total: 6 },
    domains: { total: 4, healthy: 4 },
    replies: { total: 64, positive: 18 },
};

const VALID_HEALTH: SystemHealth = {
    db: { ok: true, latencyMs: 5 },
    redis: { ok: true, latencyMs: 2, memoryMb: 48 },
    queues: [
        {
            name: "campaign-orchestration",
            waiting: 1,
            active: 0,
            delayed: 0,
            failed: 0,
            completed: 25,
        },
    ],
    uptimeSeconds: 7_260,
};

async function withMockedFetch(
    handler: (input: string, init?: RequestInit) => Response | Promise<Response>,
    fn: () => Promise<void>,
): Promise<void> {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
            typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
        return handler(url, init);
    }) as typeof fetch;

    try {
        await fn();
    } finally {
        globalThis.fetch = originalFetch;
    }
}

describe("admin overview data loading, validation, and OverviewTab rendering", () => {
    it("parses Retry-After headers safely", () => {
        assert.equal(parseRetryAfterHeader("45"), 45);
        assert.equal(parseRetryAfterHeader("0"), 0);
        assert.equal(parseRetryAfterHeader("not-a-number"), undefined);
        assert.equal(parseRetryAfterHeader(null), undefined);

        const futureDate = new Date(Date.now() + 20_000).toUTCString();
        const parsedFuture = parseRetryAfterHeader(futureDate);
        assert.ok(parsedFuture !== undefined && parsedFuture >= 18 && parsedFuture <= 22);
    });

    it("rejects HTTP 429 error payloads as PlatformStats while allowing health to succeed independently", async () => {
        const requestedUrls: string[] = [];

        await withMockedFetch(
            (url) => {
                requestedUrls.push(url);
                if (url === "/api/admin/stats") {
                    return new Response(
                        JSON.stringify({
                            error: "Too many admin requests, please try again later",
                        }),
                        {
                            status: 429,
                            headers: {
                                "content-type": "application/json",
                                "retry-after": "45",
                            },
                        },
                    );
                }
                if (url === "/api/admin/health") {
                    return new Response(JSON.stringify(VALID_HEALTH), {
                        status: 200,
                        headers: { "content-type": "application/json" },
                    });
                }
                throw new Error(`Unexpected fetch URL: ${url}`);
            },
            async () => {
                const nowMs = 1_700_000_000_000;
                const result = await loadAdminOverviewData(
                    { stats: null, health: null },
                    { nowMs },
                );

                // HTTP 429 payload must NEVER be stored as PlatformStats
                assert.equal(result.stats, null);
                assert.ok(result.statsError);
                assert.equal(result.statsError.status, 429);
                assert.equal(result.statsError.retryAfterSeconds, 45);
                assert.equal(result.statsError.retryAvailableAt, nowMs + 45_000);
                assert.match(result.statsError.message, /Too many admin requests/i);
                assert.match(result.statsError.message, /45s/);

                // Health succeeded independently despite stats failure
                assert.deepEqual(result.health, VALID_HEALTH);
                assert.equal(result.healthError, null);

                // No automatic retry loop on 429: each endpoint called exactly once
                assert.deepEqual(requestedUrls.sort(), [
                    "/api/admin/health",
                    "/api/admin/stats",
                ]);
            },
        );
    });

    it("validates response shapes and rejects malformed HTTP 200 bodies", async () => {
        assert.equal(isPlatformStats(VALID_STATS), true);
        assert.equal(isPlatformStats({ error: "Too many requests" }), false);
        assert.equal(isPlatformStats({ users: { total: 10 } }), false);
        assert.equal(isPlatformStats(null), false);

        assert.equal(isSystemHealth(VALID_HEALTH), true);
        assert.equal(isSystemHealth({ error: "Too many requests" }), false);
        assert.equal(isSystemHealth({ db: { ok: true } }), false);

        await withMockedFetch(
            (url) => {
                if (url === "/api/admin/stats") {
                    return new Response(JSON.stringify({ error: "Unexpected shape" }), {
                        status: 200,
                        headers: { "content-type": "application/json" },
                    });
                }
                return new Response(JSON.stringify({ bad: true }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                });
            },
            async () => {
                const result = await loadAdminOverviewData({ stats: null, health: null });
                assert.equal(result.stats, null);
                assert.equal(result.health, null);
                assert.ok(result.statsError);
                assert.match(result.statsError.message, /invalid platform statistics/i);
                assert.ok(result.healthError);
                assert.match(result.healthError.message, /invalid system health/i);
            },
        );
    });

    it("preserves already-loaded valid stats when a refresh fails with HTTP 429", async () => {
        await withMockedFetch(
            (url) => {
                if (url === "/api/admin/stats") {
                    return new Response(
                        JSON.stringify({ error: "Too many admin requests" }),
                        {
                            status: 429,
                            headers: {
                                "content-type": "application/json",
                                "retry-after": "30",
                            },
                        },
                    );
                }
                return new Response(JSON.stringify(VALID_HEALTH), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                });
            },
            async () => {
                const result = await loadAdminOverviewData({
                    stats: VALID_STATS,
                    health: VALID_HEALTH,
                });

                assert.deepEqual(result.stats, VALID_STATS);
                assert.ok(result.statsError);
                assert.equal(result.statsError.status, 429);
                assert.equal(result.statsError.retryAfterSeconds, 30);
                assert.deepEqual(result.health, VALID_HEALTH);
                assert.equal(result.healthError, null);
            },
        );
    });

    it("allows stats to succeed even when health fails", async () => {
        await withMockedFetch(
            (url) => {
                if (url === "/api/admin/stats") {
                    return new Response(JSON.stringify(VALID_STATS), {
                        status: 200,
                        headers: { "content-type": "application/json" },
                    });
                }
                return new Response(JSON.stringify({ error: "Redis unreachable" }), {
                    status: 503,
                    headers: { "content-type": "application/json" },
                });
            },
            async () => {
                const result = await loadAdminOverviewData({ stats: null, health: null });
                assert.deepEqual(result.stats, VALID_STATS);
                assert.equal(result.statsError, null);
                assert.equal(result.health, null);
                assert.ok(result.healthError);
                assert.equal(result.healthError.status, 503);
            },
        );
    });

    it("OverviewTab renders a visible error/retry state instead of crashing when stats fail, while showing valid health", () => {
        const html = renderToStaticMarkup(
            React.createElement(OverviewTab, {
                stats: null,
                health: VALID_HEALTH,
                statsError: {
                    message: "Too many admin requests, please try again later (retry after 30s)",
                    status: 429,
                    retryAfterSeconds: 30,
                    retryAvailableAt: Date.now() + 30_000,
                },
                healthError: null,
                onRetryStats: () => {},
            }),
        );

        assert.match(html, /role="alert"/);
        assert.match(html, /Platform statistics unavailable/);
        assert.match(html, /HTTP 429/);
        assert.match(html, /Retry in \d+s/);
        assert.match(html, /disabled=""/);
        // Health table still renders even though stats failed
        assert.match(html, /PostgreSQL/);
        assert.match(html, /Redis/);
        assert.match(html, /campaign-orchestration/);
    });

    it("OverviewTab does not crash even if an invalid error payload object is passed at runtime", () => {
        const malformedAsStats = {
            error: "Too many admin requests",
        } as unknown as PlatformStats;

        const html = renderToStaticMarkup(
            React.createElement(OverviewTab, {
                stats: malformedAsStats,
                health: VALID_HEALTH,
                statsError: {
                    message: "Too many admin requests",
                    status: 429,
                },
                healthError: null,
                onRetryStats: () => {},
            }),
        );

        assert.match(html, /Platform statistics unavailable/);
        assert.match(html, /Retry/);
        assert.doesNotMatch(html, /Total users/);
    });

    it("OverviewTab keeps preserved statistics visible alongside a refresh error banner", () => {
        const html = renderToStaticMarkup(
            React.createElement(OverviewTab, {
                stats: VALID_STATS,
                health: VALID_HEALTH,
                statsError: {
                    message: "Too many admin requests",
                    status: 429,
                },
                healthError: null,
                onRetryStats: () => {},
            }),
        );

        assert.match(html, /Could not refresh platform statistics/);
        assert.match(html, /Showing the last successfully loaded data below/);
        assert.match(html, /Total users/);
        assert.match(html, /42/);
        assert.match(html, /Emails sent/);
    });

    it("SystemTab renders an explicit error/retry state instead of crashing when health fails", () => {
        const html = renderToStaticMarkup(
            React.createElement(SystemTab, {
                health: null,
                healthError: {
                    message: "Too many admin requests",
                    status: 429,
                },
                onRetryHealth: () => {},
            }),
        );

        assert.match(html, /System health unavailable/);
        assert.match(html, /HTTP 429/);
        assert.match(html, /Retry/);
    });
});

