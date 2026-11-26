import { Router, type RequestHandler } from "express";
import rateLimit, { type Store } from "express-rate-limit";
import { authMiddleware } from "../auth/auth.middleware";
import { requireAdmin } from "../auth/auth.rbac";
import type { AuthenticatedRequest } from "../auth/auth.types";
import { makeRedisStore } from "../../lib/rate-limit-store";
import {
    systemHealth,
    platformStats,
    suspendUserHandler,
    deleteUserHandler,
    providerHealth,
} from "./admin.controller";

export const ADMIN_RATE_LIMIT_WINDOW_MS = 60_000;
export const ADMIN_RATE_LIMIT_MAX = 60;

export function adminRateLimitKeyGenerator(req: AuthenticatedRequest): string {
    const userId = req.user?.userId;
    if (!userId) {
        throw new Error("[adminLimiter] Missing authenticated userId for rate-limit key");
    }
    return `admin:${userId}`;
}

export function createAdminLimiter(opts?: {
    store?: Store;
    windowMs?: number;
    max?: number;
}): RequestHandler {
    return rateLimit({
        windowMs: opts?.windowMs ?? ADMIN_RATE_LIMIT_WINDOW_MS,
        max: opts?.max ?? ADMIN_RATE_LIMIT_MAX,
        store: opts?.store ?? makeRedisStore("rl:admin:"),
        keyGenerator: (req) => adminRateLimitKeyGenerator(req as AuthenticatedRequest),
        standardHeaders: true,
        legacyHeaders: true,
        message: { error: "Too many admin requests, please try again later" },
    });
}

export interface AdminRouterDeps {
    authMiddleware?: RequestHandler;
    requireAdmin?: RequestHandler;
    limiter?: RequestHandler;
    handlers?: {
        systemHealth?: RequestHandler;
        platformStats?: RequestHandler;
        suspendUserHandler?: RequestHandler;
        deleteUserHandler?: RequestHandler;
        providerHealth?: RequestHandler;
    };
}

export function createAdminRouter(deps: AdminRouterDeps = {}): Router {
    const router = Router();
    const auth = deps.authMiddleware ?? authMiddleware;
    const adminOnly = deps.requireAdmin ?? requireAdmin;
    const limiter = deps.limiter ?? createAdminLimiter();

    // Order is critical: authenticate and verify ADMIN role BEFORE rate limiting
    // so the limiter keys on verified `req.user.userId` rather than a shared proxy IP.
    router.use(auth);
    router.use(adminOnly);
    router.use(limiter);

    router.get("/health", deps.handlers?.systemHealth ?? systemHealth);
    router.get("/stats", deps.handlers?.platformStats ?? platformStats);
    router.get("/provider-health", deps.handlers?.providerHealth ?? providerHealth);
    router.post("/users/:id/suspend", deps.handlers?.suspendUserHandler ?? suspendUserHandler);
    router.delete("/users/:id", deps.handlers?.deleteUserHandler ?? deleteUserHandler);

    return router;
}

const router = createAdminRouter();

export default router;
