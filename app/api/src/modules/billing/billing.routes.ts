import { Router, Request, Response, NextFunction } from "express";
import crypto from "crypto";
import {
    upsertSubscriptionFromStripe,
    createCheckoutSession,
    createPortalSession,
    getSubscription,
    ensureSubscription,
} from "./billing.service";
import { logger } from "../../lib/logger";
import { HttpError } from "../../lib/errors/http-error";
import { authMiddleware } from "../auth/auth.middleware";
import { AuthenticatedRequest } from "../auth/auth.types";

const router = Router();

router.post("/webhook", async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) {
        next(new HttpError(
            503,
            "STRIPE_WEBHOOK_SECRET is not configured",
            "PAYMENT_NOT_CONFIGURED",
            "Payment processing is not available. Please contact your administrator to configure billing."
        ));
        return;
    }

    const sig = req.headers["stripe-signature"] as string | undefined;
    if (!sig) {
        res.status(400).json({ error: "Missing stripe-signature header" });
        return;
    }

    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    if (!rawBody) {
        res.status(400).json({ error: "Raw body not available" });
        return;
    }

    const parts = sig.split(",");
    const tPart = parts.find((p) => p.startsWith("t="));
    const v1Part = parts.find((p) => p.startsWith("v1="));
    if (!tPart || !v1Part) {
        res.status(400).json({ error: "Malformed stripe-signature" });
        return;
    }

    const timestamp = tPart.slice(2);
    const expectedSig = v1Part.slice(3);
    const payload = `${timestamp}.${rawBody.toString("utf8")}`;
    const computed = crypto.createHmac("sha256", secret).update(payload).digest("hex");

    if (!crypto.timingSafeEqual(Buffer.from(computed, "hex"), Buffer.from(expectedSig, "hex"))) {
        res.status(400).json({ error: "Invalid signature" });
        return;
    }

    const tsSeconds = parseInt(timestamp, 10);
    const drift = Math.abs(Date.now() / 1000 - tsSeconds);
    if (drift > 300) {
        res.status(400).json({ error: "Timestamp too old" });
        return;
    }

    let event: { type: string; data: { object: Record<string, unknown> } };
    try {
        event = JSON.parse(rawBody.toString("utf8"));
    } catch {
        res.status(400).json({ error: "Invalid JSON" });
        return;
    }

    try {
        if (
            event.type === "customer.subscription.updated" ||
            event.type === "customer.subscription.deleted" ||
            event.type === "customer.subscription.created"
        ) {
            await upsertSubscriptionFromStripe(event as Parameters<typeof upsertSubscriptionFromStripe>[0]);
        }
        res.status(200).json({ received: true });
    } catch (err) {
        logger.error({ err, eventType: event.type }, "[billing] Stripe webhook processing failed");
        next(new HttpError(
            503,
            String(err),
            "PAYMENT_PROCESSING_FAILED",
            "Payment processing failed. Please try again — if the issue persists, contact support."
        ));
    }
});

router.get("/plans", (_req: Request, res: Response): void => {
    res.json({
        plans: [
            { tier: "FREE", seatLimit: 3, campaignLimit: 5, price: 0 },
            { tier: "STARTER", seatLimit: 10, campaignLimit: 20, price: 49 },
            { tier: "GROWTH", seatLimit: 30, campaignLimit: 100, price: 149 },
            { tier: "ENTERPRISE", seatLimit: -1, campaignLimit: -1, price: null },
        ],
    });
});

router.get("/subscription", authMiddleware, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const orgId = req.user?.orgId;
    if (!orgId) {
        res.status(403).json({ error: "No organization context" });
        return;
    }

    try {
        const subscription = await ensureSubscription(orgId);
        res.json({ subscription });
    } catch (err) {
        res.status(500).json({ error: "Failed to retrieve subscription" });
    }
});

router.post("/checkout", authMiddleware, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const orgId = req.user?.orgId;
    const userId = req.user?.userId;
    const tier = req.body?.tier;

    if (!orgId || !userId) {
        res.status(403).json({ error: "Unauthorized" });
        return;
    }

    if (tier !== "STARTER" && tier !== "GROWTH") {
        res.status(400).json({ error: "Invalid tier. Must be STARTER or GROWTH." });
        return;
    }

    const appUrl = process.env.APP_URL ?? "http://localhost:3000";
    const successUrl = `${appUrl}/dashboard/settings/billing?checkout=success`;
    const cancelUrl = `${appUrl}/dashboard/settings/billing?checkout=cancelled`;

    try {
        const { url } = await createCheckoutSession(orgId, userId, tier, successUrl, cancelUrl);
        res.json({ url });
    } catch (err) {
        logger.error({ err }, "[billing] Failed to create checkout session");
        res.status(503).json({
            error: "Billing is temporarily unavailable. Please try again shortly or contact support.",
            code: "PAYMENT_NOT_CONFIGURED",
        });
    }
});

router.post("/portal", authMiddleware, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    const orgId = req.user?.orgId;
    if (!orgId) {
        res.status(403).json({ error: "You don't have permission to manage billing." });
        return;
    }

    const appUrl = process.env.APP_URL ?? "http://localhost:3000";
    const returnUrl = `${appUrl}/dashboard/settings/billing`;

    try {
        const { url } = await createPortalSession(orgId, returnUrl);
        res.json({ url });
    } catch (err) {
        logger.error({ err }, "[billing] Failed to create portal session");
        const isMissingCustomer =
            err instanceof Error && /No active Stripe customer/i.test(err.message);
        res.status(isMissingCustomer ? 400 : 503).json({
            error: isMissingCustomer
                ? "You don't have an active paid subscription to manage yet. Choose a plan below to get started."
                : "Billing portal is temporarily unavailable. Please try again shortly or contact support.",
            code: isMissingCustomer ? "NO_ACTIVE_SUBSCRIPTION" : "PAYMENT_NOT_CONFIGURED",
        });
    }
});

export default router;
