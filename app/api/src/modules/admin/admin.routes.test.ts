import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type NextFunction, type Request, type Response } from "express";
import { MemoryStore } from "express-rate-limit";
import { NextRequest } from "next/server";
import { UserRole } from "@prisma/client";
import {
    ADMIN_RATE_LIMIT_MAX,
    ADMIN_RATE_LIMIT_WINDOW_MS,
    adminRateLimitKeyGenerator,
    createAdminLimiter,
    createAdminRouter,
} from "./admin.routes";
import { requireAdmin } from "../auth/auth.rbac";
import type { AuthenticatedRequest } from "../auth/auth.types";
import { redis } from "../../lib/ioredis";
import { shutdownAll } from "../gemini/worker-runtime";
import { auditQueue } from "@/packages/queue/src/audit.queue";
import { GET as proxyStatsGET } from "../../../admin/stats/route";
import { GET as proxyHealthGET } from "../../../admin/health/route";

interface TestSession {
    userId: string;
    role: UserRole;
}

const TEST_SESSIONS: Record<string, TestSession> = {
    "admin-1": { userId: "admin-1", role: UserRole.ADMIN },
    "admin-2": { userId: "admin-2", role: UserRole.ADMIN },
    "admin-3": { userId: "admin-3", role: UserRole.ADMIN },
    "operator-1": { userId: "operator-1", role: UserRole.OPERATOR },
    "reviewer-1": { userId: "reviewer-1", role: UserRole.REVIEWER },
};

function parseSessionToken(req: Request): string | null {
    const cookie = req.headers.cookie ?? "";
    const match = cookie.match(/(?:^|;\s*)session=([^;]+)/);
    return match ? match[1] : null;
}

function testAuthMiddleware(req: Request, res: Response, next: NextFunction): void {
    const token = parseSessionToken(req);
    if (!token || !TEST_SESSIONS[token]) {
        res.status(401).json({ error: "Unauthorized" });
        return;
    }
    const session = TEST_SESSIONS[token];
    (req as AuthenticatedRequest).user = {
        userId: session.userId,
        email: `${session.userId}@example.com`,
        role: session.role,
        jti: `jti-${session.userId}`,
        tokenVersion: 1,
    };
    next();
}

interface ObservedUpstreamRequest {
    path: string;
    cookie?: string;
    xForwardedFor?: string;
    xRealIp?: string;
}

async function startTestAdminServer(maxRequestsPerAdmin: number): Promise<{
    baseUrl: string;
    observed: ObservedUpstreamRequest[];
    handlerCalls: { stats: number; health: number; suspend: number; deleteUser: number };
    close: () => Promise<void>;
}> {
    const app = express();
    app.use(express.json());

    const observed: ObservedUpstreamRequest[] = [];
    const handlerCalls = { stats: 0, health: 0, suspend: 0, deleteUser: 0 };

    app.use((req, _res, next) => {
        observed.push({
            path: req.path,
            cookie: req.headers.cookie,
            xForwardedFor:
                typeof req.headers["x-forwarded-for"] === "string"
                    ? req.headers["x-forwarded-for"]
                    : undefined,
            xRealIp:
                typeof req.headers["x-real-ip"] === "string"
                    ? req.headers["x-real-ip"]
                    : undefined,
        });
        next();
    });

    const store = new MemoryStore();
    const limiter = createAdminLimiter({
        store,
        windowMs: ADMIN_RATE_LIMIT_WINDOW_MS,
        max: maxRequestsPerAdmin,
    });

    const router = createAdminRouter({
        authMiddleware: testAuthMiddleware,
        requireAdmin,
        limiter,
        handlers: {
            systemHealth: (_req, res) => {
                handlerCalls.health += 1;
                res.json({
                    db: { ok: true, latencyMs: 4 },
                    redis: { ok: true, latencyMs: 2, memoryMb: 32 },
                    queues: [],
                    uptimeSeconds: 120,
                });
            },
            platformStats: (_req, res) => {
                handlerCalls.stats += 1;
                res.json({
                    users: { total: 10, admins: 2, operators: 6, reviewers: 2, last7Days: 3 },
                    campaigns: { total: 5, active: 1, completed: 3, failed: 1 },
                    leads: { total: 100, last7Days: 20 },
                    messages: { total: 50, sent: 40, pending: 10 },
                    mailboxes: { total: 4 },
                    domains: { total: 2, healthy: 2 },
                    replies: { total: 8, positive: 3 },
                });
            },
            suspendUserHandler: (_req, res) => {
                handlerCalls.suspend += 1;
                res.status(204).send();
            },
            deleteUserHandler: (_req, res) => {
                handlerCalls.deleteUser += 1;
                res.status(204).send();
            },
        },
    });

    app.use("/admin", router);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;

    return {
        baseUrl: `http://127.0.0.1:${addr.port}`,
        observed,
        handlerCalls,
        close: () =>
            new Promise<void>((resolve, reject) => {
                store.shutdown();
                server.closeAllConnections();
                server.close((err) => (err ? reject(err) : resolve()));
            }),
    };
}

describe("admin routes rate limiting, RBAC, and Next.js proxy headers", () => {
    const serversToClose: Array<() => Promise<void>> = [];

    after(async () => {
        for (const close of serversToClose) {
            await close().catch(() => {});
        }
        await Promise.allSettled([shutdownAll(), auditQueue.close()]);
        redis.disconnect();
    });

    it("preserves the 60 req/min defaults and fails closed if userId is missing", () => {
        assert.equal(ADMIN_RATE_LIMIT_WINDOW_MS, 60_000);
        assert.equal(ADMIN_RATE_LIMIT_MAX, 60);
        assert.equal(
            adminRateLimitKeyGenerator({
                user: {
                    userId: "usr_123",
                    email: "usr_123@example.com",
                    role: UserRole.ADMIN,
                    jti: "jti-123",
                    tokenVersion: 1,
                },
            } as AuthenticatedRequest),
            "admin:usr_123",
        );
        assert.throws(
            () => adminRateLimitKeyGenerator({} as AuthenticatedRequest),
            /Missing authenticated userId/,
        );
    });

    it("blocks unauthenticated (401) and non-admin (403) users before rate limiting", async () => {
        const srv = await startTestAdminServer(2);
        serversToClose.push(srv.close);

        // Unauthenticated requests across all admin endpoints -> 401
        for (const [method, path] of [
            ["GET", "/admin/stats"],
            ["GET", "/admin/health"],
            ["POST", "/admin/users/u1/suspend"],
            ["DELETE", "/admin/users/u1"],
        ] as const) {
            const res = await fetch(`${srv.baseUrl}${path}`, { method });
            assert.equal(res.status, 401, `${method} ${path} should return 401`);
        }

        // Non-admin users (OPERATOR & REVIEWER) across all admin endpoints -> 403
        for (const cookie of ["session=operator-1", "session=reviewer-1"]) {
            for (const [method, path] of [
                ["GET", "/admin/stats"],
                ["GET", "/admin/health"],
                ["POST", "/admin/users/u1/suspend"],
                ["DELETE", "/admin/users/u1"],
            ] as const) {
                const res = await fetch(`${srv.baseUrl}${path}`, {
                    method,
                    headers: { cookie },
                });
                assert.equal(res.status, 403, `${cookie} ${method} ${path} should return 403`);
            }
        }

        assert.deepEqual(srv.handlerCalls, {
            stats: 0,
            health: 0,
            suspend: 0,
            deleteUser: 0,
        });

        // Rejected 401/403 requests from the same IP must not consume an admin's rate-limit budget.
        const adminRes1 = await fetch(`${srv.baseUrl}/admin/stats`, {
            headers: { cookie: "session=admin-1" },
        });
        const adminRes2 = await fetch(`${srv.baseUrl}/admin/health`, {
            headers: { cookie: "session=admin-1" },
        });
        assert.equal(adminRes1.status, 200);
        assert.equal(adminRes2.status, 200);
    });

    it("gives two authenticated admins from the same IP independent rate-limit counters shared across admin endpoints", async () => {
        const srv = await startTestAdminServer(3);
        serversToClose.push(srv.close);

        // Admin 1 uses its shared quota of 3 across stats, health, and suspend action.
        const a1Stats = await fetch(`${srv.baseUrl}/admin/stats`, {
            headers: { cookie: "session=admin-1" },
        });
        assert.equal(a1Stats.status, 200);

        const a1Health = await fetch(`${srv.baseUrl}/admin/health`, {
            headers: { cookie: "session=admin-1" },
        });
        assert.equal(a1Health.status, 200);

        const a1Suspend = await fetch(`${srv.baseUrl}/admin/users/u-target/suspend`, {
            method: "POST",
            headers: { cookie: "session=admin-1" },
        });
        assert.equal(a1Suspend.status, 204);

        // Admin 1's 4th request is rate limited (429) with Retry-After and rate-limit headers.
        const a1Limited = await fetch(`${srv.baseUrl}/admin/stats`, {
            headers: { cookie: "session=admin-1" },
        });
        assert.equal(a1Limited.status, 429);
        const retryAfter = a1Limited.headers.get("retry-after");
        assert.ok(retryAfter && Number(retryAfter) > 0, "429 should include positive Retry-After");
        assert.equal(a1Limited.headers.get("x-ratelimit-limit"), "3");
        assert.equal(a1Limited.headers.get("x-ratelimit-remaining"), "0");
        const limitedBody = (await a1Limited.json()) as { error?: string };
        assert.match(limitedBody.error ?? "", /Too many admin requests/i);

        // Admin 2 from the exact same loopback IP still has its full independent quota of 3.
        const a2Stats = await fetch(`${srv.baseUrl}/admin/stats`, {
            headers: { cookie: "session=admin-2" },
        });
        assert.equal(a2Stats.status, 200);

        const a2Health = await fetch(`${srv.baseUrl}/admin/health`, {
            headers: { cookie: "session=admin-2" },
        });
        assert.equal(a2Health.status, 200);

        const a2Delete = await fetch(`${srv.baseUrl}/admin/users/u-target`, {
            method: "DELETE",
            headers: { cookie: "session=admin-2" },
        });
        assert.equal(a2Delete.status, 204);

        // Admin 2's 4th request hits its own 429 limit.
        const a2Limited = await fetch(`${srv.baseUrl}/admin/health`, {
            headers: { cookie: "session=admin-2" },
        });
        assert.equal(a2Limited.status, 429);
    });

    it("Next.js stats & health proxies preserve status, forward Retry-After and rate-limit headers, keep cookie auth, and drop client IP headers", async () => {
        const srv = await startTestAdminServer(2);
        serversToClose.push(srv.close);

        const prevInternalApiUrl = process.env.INTERNAL_API_URL;
        process.env.INTERNAL_API_URL = srv.baseUrl;

        try {
            const makeProxyReq = (url: string, cookie?: string) =>
                new NextRequest(url, {
                    headers: {
                        ...(cookie ? { cookie } : {}),
                        "x-forwarded-for": "203.0.113.99",
                        "x-real-ip": "203.0.113.99",
                    },
                });

            // 1. Unauthenticated request preserves 401
            const unauthRes = await proxyStatsGET(makeProxyReq("http://localhost:3000/api/admin/stats"));
            assert.equal(unauthRes.status, 401);

            // 2. First two requests for admin-3 succeed across stats + health
            const statsOk = await proxyStatsGET(
                makeProxyReq("http://localhost:3000/api/admin/stats", "session=admin-3"),
            );
            assert.equal(statsOk.status, 200);
            assert.equal(statsOk.headers.get("x-ratelimit-limit"), "2");
            assert.equal(statsOk.headers.get("x-ratelimit-remaining"), "1");
            assert.equal(statsOk.headers.get("ratelimit-limit"), "2");
            const statsJson = (await statsOk.json()) as { users: { total: number } };
            assert.equal(statsJson.users.total, 10);

            const healthOk = await proxyHealthGET(
                makeProxyReq("http://localhost:3000/api/admin/health", "session=admin-3"),
            );
            assert.equal(healthOk.status, 200);
            assert.equal(healthOk.headers.get("x-ratelimit-remaining"), "0");
            const healthJson = (await healthOk.json()) as { db: { ok: boolean } };
            assert.equal(healthJson.db.ok, true);

            // 3. Third request via both proxies returns 429 with Retry-After and rate-limit headers preserved
            const stats429 = await proxyStatsGET(
                makeProxyReq("http://localhost:3000/api/admin/stats", "session=admin-3"),
            );
            assert.equal(stats429.status, 429);
            assert.ok(Number(stats429.headers.get("retry-after")) > 0);
            assert.equal(stats429.headers.get("x-ratelimit-limit"), "2");
            assert.equal(stats429.headers.get("x-ratelimit-remaining"), "0");
            assert.ok(stats429.headers.get("ratelimit-reset"));
            const stats429Body = (await stats429.json()) as { error?: string };
            assert.match(stats429Body.error ?? "", /Too many admin requests/i);

            const health429 = await proxyHealthGET(
                makeProxyReq("http://localhost:3000/api/admin/health", "session=admin-3"),
            );
            assert.equal(health429.status, 429);
            assert.ok(Number(health429.headers.get("retry-after")) > 0);
            assert.equal(health429.headers.get("x-ratelimit-limit"), "2");
            assert.equal(health429.headers.get("x-ratelimit-remaining"), "0");

            // 4. Verify client-supplied IP headers were NEVER forwarded upstream, while cookie was preserved
            const admin3Calls = srv.observed.filter((o) => o.cookie === "session=admin-3");
            assert.equal(admin3Calls.length, 4);
            for (const call of admin3Calls) {
                assert.equal(call.xForwardedFor, undefined, "x-forwarded-for must not be forwarded");
                assert.equal(call.xRealIp, undefined, "x-real-ip must not be forwarded");
            }
        } finally {
            if (prevInternalApiUrl === undefined) {
                delete process.env.INTERNAL_API_URL;
            } else {
                process.env.INTERNAL_API_URL = prevInternalApiUrl;
            }
        }
    });
});

