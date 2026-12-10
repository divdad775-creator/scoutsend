import { timingSafeEqual } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { getEmailAwesomeResults, parseEmailAwesomeCallback } from "../../lib/mail/emailawesome-results";

function isAuthorized(header: string | undefined, secret: string): boolean {
  if (!header) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const received = Buffer.from(header);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export const emailAwesomeWebhookRouter = Router();

emailAwesomeWebhookRouter.post("/", async (req: Request, res: Response) => {
  const secret = process.env.EMAILAWESOME_WEBHOOK_SECRET?.trim();
  if (!secret) {
    res.status(503).json({ error: "webhook_not_configured" });
    return;
  }

  if (!isAuthorized(req.header("authorization"), secret)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  const callback = parseEmailAwesomeCallback(req.body);
  if (!callback) {
    const keys = typeof req.body === "object" && req.body !== null ? Object.keys(req.body) : [];
    console.warn("emailawesome webhook payload rejected", { keys });
    res.status(422).json({ error: "invalid_payload" });
    return;
  }

  try {
    await getEmailAwesomeResults().publish(callback);
    res.status(200).json({ received: true });
  } catch {
    res.status(500).json({ error: "publish_failed" });
  }
});
