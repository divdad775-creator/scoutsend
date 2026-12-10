import { Router, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { logger } from "../lib/logger";
import { processUnsubscribe } from "../lib/unsubscribe.service";

export const unsubscribeRouter = Router();

if (!process.env.WEBHOOK_SECRET) throw new Error("[unsubscribe.routes] WEBHOOK_SECRET env var is not set");

// Mail-provider one-click POSTs come from shared IP pools (Gmail/Yahoo), so the
// limit must be generous or legitimate opt-outs get 429s.
const oneClickLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests" },
  skipSuccessfulRequests: false,
});

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function page(title: string, heading: string, headingColour: string, body: string): string {
  return `<!DOCTYPE html>
<html><head><title>${escapeHtml(title)}</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family:system-ui,sans-serif;background:#0b0f19;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0">
  <div style="background:#131b2e;padding:40px;border-radius:16px;border:1px solid #1f293d;max-width:460px;text-align:center">
    <h2 style="margin:0 0 12px;color:${headingColour}">${escapeHtml(heading)}</h2>
    <p style="color:#94a3b8;font-size:14px;line-height:1.6">${body}</p>
  </div>
</body></html>`;
}

unsubscribeRouter.post("/one-click", oneClickLimiter, async (req: Request, res: Response) => {
  try {
    const messageId = (req.query.messageId ?? req.body?.messageId) as string | undefined;
    const token = (req.query.token ?? req.body?.token) as string | undefined;

    if (!messageId || !token) {
      return res.status(400).json({ error: "Missing messageId or token" });
    }

    const result = await processUnsubscribe(messageId, token, "one-click-unsubscribe");
    if (!result.ok) return res.status(result.status).send(result.error);
    return res.status(200).send("Unsubscribed successfully");
  } catch (err) {
    logger.error({ err }, "[unsubscribe] Error processing one-click unsubscribe");
    return res.status(500).json({ error: "Internal server error" });
  }
});

// NOTE: this GET unsubscribes immediately (no confirm step), so link scanners can
// trigger it. Nothing in outbound email points here; the emitted link goes to the
// confirm-form flow in modules/webhook/unsubscribe.controller.ts.
const handleBrowserUnsubscribe = async (req: Request, res: Response) => {
  try {
    const messageId = (req.query.messageId ?? req.query.mid) as string | undefined;
    const token = req.query.token as string | undefined;

    if (!messageId || !token) {
      return res.status(400).send(
        page("Unsubscribe", "Invalid Request", "#ef4444",
          "Missing unsubscribe parameters. Please use the original link from your email."),
      );
    }

    const result = await processUnsubscribe(messageId, token, "web-link-unsubscribe");
    if (!result.ok) {
      return res.status(result.status).send(
        page("Unsubscribe", "Unable to Process", "#ef4444", escapeHtml(result.error)),
      );
    }

    const who = result.email ? `<strong>${escapeHtml(result.email)}</strong>` : "Your email";
    return res.status(200).send(
      page("Unsubscribed — ScoutSend", "Successfully Unsubscribed", "#22c55e",
        `${who} has been removed from our outreach list and suppressed from future campaigns.`),
    );
  } catch (err) {
    logger.error({ err }, "[unsubscribe] Error processing web unsubscribe");
    return res.status(500).json({ error: "Internal server error" });
  }
};

unsubscribeRouter.get("/one-click", oneClickLimiter, handleBrowserUnsubscribe);
unsubscribeRouter.get("/", oneClickLimiter, handleBrowserUnsubscribe);
