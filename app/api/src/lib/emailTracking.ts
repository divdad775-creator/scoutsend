import { createHmac, timingSafeEqual } from "crypto";

function getWebhookSecret(): string {
    const secret = process.env.WEBHOOK_SECRET;

    if (!secret) {
        throw new Error("[email-tracking] WEBHOOK_SECRET env var is not set");
    }

    return secret;
}

function normalizeBaseUrl(value: string): string {
    return value.replace(/\/+$/, "");
}

export function isRedirectableUrl(value: string): boolean {
    try {
        const parsed = new URL(value);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
        return false;
    }
}

const PRIVATE_OR_LOCAL_IP_RE =
    /^(?:127\.|10\.|0\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/;

/**
 * Returns true only for publicly routable HTTP(S) URLs suitable for outbound
 * email headers (List-Unsubscribe), tracking pixels, and click redirects.
 * Prevents loopback/local URLs (e.g. `http://127.0.0.1:8080`) from leaking into emails.
 */
export function isPublicEmailUrl(value: string): boolean {
    try {
        const parsed = new URL(value);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return false;
        }
        const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
        if (
            !host ||
            host === "localhost" ||
            host === "::1" ||
            host.endsWith(".localhost") ||
            host.endsWith(".local") ||
            host.endsWith(".internal") ||
            PRIVATE_OR_LOCAL_IP_RE.test(host) ||
            !host.includes(".")
        ) {
            return false;
        }
        return true;
    } catch {
        return false;
    }
}

export function generateOpenToken(messageId: string): string {
    return createHmac("sha256", getWebhookSecret())
        .update(`open:${messageId}`)
        .digest("hex");
}

export function buildOpenTrackingPixelUrl(
    messageId: string,
    appBaseUrl?: string | null
): string | null {
    const base = appBaseUrl || process.env.APP_URL;

    if (!base || !messageId || !isPublicEmailUrl(base)) {
        return null;
    }

    const token = generateOpenToken(messageId);
    const normalizedBase = normalizeBaseUrl(base);

    return `${normalizedBase}/webhooks/track/open/${token}?mid=${encodeURIComponent(
        messageId
    )}`;
}

export function generateClickSignature(
    messageId: string,
    url: string
): string {
    return createHmac("sha256", getWebhookSecret())
        .update(`click:${messageId}:${url}`)
        .digest("hex");
}

export function buildClickTrackingUrl(
    messageId: string,
    destinationUrl: string,
    trackingBaseUrl?: string | null
): string | null {
    const base = trackingBaseUrl || process.env.APP_URL;

    if (
        !base ||
        !messageId ||
        !destinationUrl ||
        !isPublicEmailUrl(base) ||
        !isRedirectableUrl(destinationUrl)
    ) {
        return null;
    }

    const sig = generateClickSignature(messageId, destinationUrl);

    const token = Buffer.from(
        JSON.stringify({
            url: destinationUrl,
            mid: messageId,
            sig,
        }),
        "utf8"
    ).toString("base64url");

    const normalizedBase = normalizeBaseUrl(base);

    return `${normalizedBase}/webhooks/track/click/${token}`;
}

export function generateUnsubscribeToken(messageId: string): string {
    return createHmac("sha256", getWebhookSecret())
        .update(`unsubscribe:${messageId}`)
        .digest("hex");
}

export function verifyUnsubscribeToken(messageId: string, token: string): boolean {
    if (!messageId || !token) return false;
    const expected = generateUnsubscribeToken(messageId);
    const a = Buffer.from(token);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
}