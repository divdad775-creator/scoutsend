import { Request, Response } from "express";
import { logger } from "../../lib/logger";
import { verifyUnsubscribeToken } from "../../lib/emailTracking";
import { processUnsubscribe } from "../../lib/unsubscribe.service";

if (!process.env.WEBHOOK_SECRET) throw new Error("[unsubscribe] WEBHOOK_SECRET env var is not set");

const INVALID_LINK = "<html><body><p>Invalid or expired unsubscribe link.</p></body></html>";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const CARD_STYLE = `
  body { font-family: Arial, sans-serif; display: flex; justify-content: center;
         align-items: center; min-height: 100vh; margin: 0; background: #f4f4f7; }
  .card { background: white; padding: 48px; border-radius: 10px;
          text-align: center; max-width: 480px; box-shadow: 0 2px 12px rgba(0,0,0,0.08); }
  h1 { color: #1a1a2e; margin-bottom: 12px; font-size: 22px; }
  p  { color: #666; line-height: 1.6; }
  .btn { display: inline-block; margin-top: 24px; padding: 12px 32px;
         background: #e53e3e; color: white; border: none; border-radius: 6px;
         font-size: 15px; cursor: pointer; font-family: inherit; }
  .btn:hover { background: #c53030; }
`;

// ─── GET /unsubscribe/:token?mid=…  ──────────────────────────────────────────
// Validates the token and renders a confirm form. Writes nothing — safe
// against crawler / security-scanner link prefetching.
export async function handleUnsubscribe(req: Request, res: Response): Promise<void> {
  const { token } = req.params as { token: string };
  const { mid } = req.query as { mid?: string };

  if (!token || !mid) {
    res.status(400).send("<html><body><p>Invalid unsubscribe link.</p></body></html>");
    return;
  }
  if (!verifyUnsubscribeToken(mid, token)) {
    logger.warn({ mid, token: token.slice(0, 8) + "..." }, "[unsubscribe] Invalid token");
    res.status(400).send(INVALID_LINK);
    return;
  }

  const confirmAction = escapeHtml(
    `/webhooks/unsubscribe/${encodeURIComponent(token)}/confirm?mid=${encodeURIComponent(mid)}`,
  );

  res.status(200).send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Unsubscribe</title><style>${CARD_STYLE}</style></head>
<body><div class="card">
  <h1>Confirm Unsubscribe</h1>
  <p>Are you sure you want to unsubscribe and stop receiving emails?</p>
  <form method="POST" action="${confirmAction}">
    <button type="submit" class="btn">Yes, unsubscribe me</button>
  </form>
  <p style="font-size:13px;color:#999;margin-top:24px">Simply close this page if you did not mean to unsubscribe.</p>
</div></body></html>`);
}

// ─── POST /unsubscribe/:token/confirm?mid=…  ─────────────────────────────────
export async function handleUnsubscribeConfirm(req: Request, res: Response): Promise<void> {
  const { token } = req.params as { token: string };
  const { mid } = req.query as { mid?: string };

  if (!token || !mid) {
    res.status(400).send("<html><body><p>Invalid unsubscribe link.</p></body></html>");
    return;
  }

  const result = await processUnsubscribe(mid, token, "unsubscribe-link");
  if (!result.ok) {
    res.status(result.status).send(INVALID_LINK);
    return;
  }

  res.status(200).send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Unsubscribed</title><style>${CARD_STYLE}</style></head>
<body><div class="card">
  <h1>You've been unsubscribed</h1>
  <p>You will no longer receive emails from us.</p>
  <p style="font-size:13px;color:#999;margin-top:24px">If this was a mistake, please reply to any previous email to re-subscribe.</p>
</div></body></html>`);
}

// ─── POST /unsubscribe/:token?mid=…  ─────────────────────────────────────────
// RFC 8058 machine-initiated one-click: respond 2xx, no redirect, no UI.
export async function handleUnsubscribeOneClick(req: Request, res: Response): Promise<void> {
  const { token } = req.params as { token: string };
  const { mid } = req.query as { mid?: string };

  if (!token || !mid) {
    res.status(400).end();
    return;
  }

  const result = await processUnsubscribe(mid, token, "one-click-unsubscribe");
  res.status(result.ok ? 200 : result.status).end();
}
