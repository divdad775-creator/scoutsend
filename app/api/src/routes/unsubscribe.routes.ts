import { Router, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { prisma } from "../lib/prisma";
import { logger } from "../lib/logger";
import { verifyHmacSignature } from "../lib/webhook-auth";
import { transitionState } from "../lib/state/transition-state";

export const unsubscribeRouter = Router();

const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
if (!WEBHOOK_SECRET) throw new Error("[unsubscribe.routes] WEBHOOK_SECRET env var is not set");

const oneClickLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests" },
    skipSuccessfulRequests: false,
});

async function processUnsubscribe(
  messageId: string,
  token: string,
  source: string
): Promise<{ ok: boolean; email?: string; error?: string; status: number }> {
  if (!verifyHmacSignature(messageId, token, WEBHOOK_SECRET!)) {
    logger.warn({ messageId, tokenHead: token?.slice(0, 8) }, "[unsubscribe.routes] invalid token");
    return { ok: false, error: "Invalid or expired token", status: 400 };
  }

  const message = await prisma.outreachMessage.findUnique({
    where: { id: messageId },
    select: {
      id: true,
      deliveryState: true,
      version: true,
      lead: {
        select: {
          id: true,
          email: true,
          leadState: true,
          version: true,
          campaign: { select: { createdById: true, orgId: true } },
        },
      },
    },
  });

  if (!message || !message.lead.email || !message.lead.campaign?.createdById) {
    return { ok: false, error: "Invalid message record", status: 404 };
  }

  const email = message.lead.email;
  const userId = message.lead.campaign.createdById;
  const orgId = message.lead.campaign.orgId ?? "org_default";

  await prisma.$transaction(async (tx) => {
    if (orgId) {
      const existing = await tx.suppression.findFirst({ where: { email, orgId } });
      if (!existing) {
        await tx.suppression.create({
          data: {
            email,
            reason: `Unsubscribe (${source})`,
            source,
            orgId,
            userId,
          },
        });
      }
    }

    const msgTransition = await transitionState(tx, {
      model: "OutreachMessage",
      entityId: message.id,
      expectedState: message.deliveryState,
      expectedVersion: message.version,
      nextState: "SUPPRESSED",
      authority: { actorType: "USER", actorId: source },
    });

    const leadTransition = await transitionState(tx, {
      model: "Lead",
      entityId: message.lead.id,
      expectedState: message.lead.leadState,
      expectedVersion: message.lead.version,
      nextState: "UNSUBSCRIBED",
      authority: { actorType: "USER", actorId: source },
    });

    await tx.outboxEvent.create({
      data: {
        organizationId: orgId,
        aggregateType: "Lead",
        aggregateId: message.lead.id,
        aggregateVersion: leadTransition.newVersion,
        eventType: "LEAD_UNSUBSCRIBED",
        payload: { leadId: message.lead.id, email, source },
        operationId: `unsub:${message.id}`,
        idempotencyKey: `unsub:${message.id}:${message.lead.id}`,
      },
    });
  });

  logger.info({ email, userId, orgId, messageId, source }, "[unsubscribe] Unsubscribe successfully processed");
  return { ok: true, email, status: 200 };
}

unsubscribeRouter.post("/one-click", oneClickLimiter, async (req: Request, res: Response) => {
  try {
    const messageId = (req.query.messageId ?? req.body.messageId) as string | undefined;
    const token = (req.query.token ?? req.body.token) as string | undefined;

    if (!messageId || !token) {
      return res.status(400).json({ error: "Missing messageId or token" });
    }

    const result = await processUnsubscribe(messageId, token, "one-click-unsubscribe");
    if (!result.ok) {
      return res.status(result.status).send(result.error);
    }
    return res.status(200).send("Unsubscribed successfully");
  } catch (err) {
    logger.error({ err }, "[unsubscribe] Error processing one-click unsubscribe");
    return res.status(500).json({ error: "Internal server error" });
  }
});

const handleBrowserUnsubscribe = async (req: Request, res: Response) => {
  try {
    const messageId = (req.query.messageId ?? req.query.mid) as string | undefined;
    const token = req.query.token as string | undefined;

    if (!messageId || !token) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html><head><title>Unsubscribe</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>
        <body style="font-family:system-ui,sans-serif;background:#0b0f19;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0">
          <div style="background:#131b2e;padding:40px;border-radius:16px;border:1px solid #1f293d;max-width:440px;text-align:center">
            <h2 style="margin:0 0 12px;color:#ef4444">Invalid Request</h2>
            <p style="color:#94a3b8;font-size:14px;line-height:1.6">Missing unsubscribe parameters. Please use the original link from your email.</p>
          </div>
        </body></html>
      `);
    }

    const result = await processUnsubscribe(messageId, token, "web-link-unsubscribe");
    if (!result.ok) {
      return res.status(result.status).send(`
        <!DOCTYPE html>
        <html><head><title>Unsubscribe</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>
        <body style="font-family:system-ui,sans-serif;background:#0b0f19;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0">
          <div style="background:#131b2e;padding:40px;border-radius:16px;border:1px solid #1f293d;max-width:440px;text-align:center">
            <h2 style="margin:0 0 12px;color:#ef4444">Unable to Process</h2>
            <p style="color:#94a3b8;font-size:14px;line-height:1.6">${result.error ?? "Invalid or expired link."}</p>
          </div>
        </body></html>
      `);
    }

    return res.status(200).send(`
      <!DOCTYPE html>
      <html><head><title>Unsubscribed — ScoutSend</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>
      <body style="font-family:system-ui,sans-serif;background:#0b0f19;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0">
        <div style="background:#131b2e;padding:48px;border-radius:16px;border:1px solid #1f293d;max-width:460px;text-align:center">
          <div style="width:48px;height:48px;background:rgba(34,197,94,0.15);color:#22c55e;border-radius:50%;display:flex;align-items:center;justify-content:center;margin:0 auto 20px;font-size:24px">✓</div>
          <h2 style="margin:0 0 12px;font-size:20px">Successfully Unsubscribed</h2>
          <p style="color:#94a3b8;font-size:14px;line-height:1.6;margin:0 0 20px">
            <strong>${result.email ?? "Your email"}</strong> has been removed from our outreach list and suppressed from future campaigns.
          </p>
          <p style="color:#64748b;font-size:12px;margin:0">You can safely close this window.</p>
        </div>
      </body></html>
    `);
  } catch (err) {
    logger.error({ err }, "[unsubscribe] Error processing web unsubscribe");
    return res.status(500).json({ error: "Internal server error" });
  }
};

unsubscribeRouter.get("/one-click", oneClickLimiter, handleBrowserUnsubscribe);
unsubscribeRouter.get("/", oneClickLimiter, handleBrowserUnsubscribe);
