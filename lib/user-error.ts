/**
 * Human-readable UI error sanitizer & translator.
 *
 * Ensures technical exceptions, HTTP codes, database/ORM constraints, vendor
 * names, worker logs, and raw HTML/JSON payloads never leak onto user screens.
 */

export interface ApiErrorBody {
    error?: unknown;
    message?: unknown;
    userMessage?: unknown;
    code?: unknown;
    details?: unknown;
}

const CODE_MESSAGES: Record<string, string> = {
    NO_SENDER_CONFIGURED:
        "Connect a sending mailbox, domain, or LinkedIn account before launching this campaign.",
    SENDER_UNHEALTHY:
        "Your sending mailbox needs attention. Reconnect or verify it in Mailboxes before continuing.",
    DNS_RECORD_MISSING:
        "Your sending domain's DNS records (SPF, DKIM, or DMARC) need to be verified before launching.",
    NO_LEADS: "Add or discover at least one lead before launching this campaign.",
    NO_SEQUENCE: "Add at least one sequence step before launching this campaign.",
    CREDENTIALS_EXPIRED:
        "Your mailbox connection has expired. Please reconnect your mailbox in Mailboxes.",
    LINKEDIN_AUTH_FAILED:
        "Your LinkedIn connection has expired. Reconnect your LinkedIn account to continue.",
    API_LIMIT_REACHED:
        "We're processing a high volume of requests right now. Please wait a few minutes and try again.",
    RATE_LIMITED: "Too many requests in a short period. Please wait a moment and try again.",
    COMPLIANCE_BLOCKED:
        "Some outreach drafts need a quick wording review before sending. Check your campaign settings and drafts.",
    PIPELINE_TIMEOUT:
        "Processing took longer than expected and was paused safely. Click Retry to continue where it left off.",
    NOT_RUNNABLE:
        "This campaign can't be started in its current state. Refresh the page to see its latest status.",
    TOKEN_EXPIRED: "Your session has expired. Please sign in again to continue.",
    UNAUTHORIZED: "Your session has expired. Please sign in again to continue.",
    FORBIDDEN: "You don't have permission to perform this action.",
    NOT_FOUND: "We couldn't find what you were looking for. It may have been moved or removed.",
    NETWORK_ERROR:
        "Couldn't connect right now. Check your internet connection and try again.",
    UPSTREAM_TIMEOUT:
        "That took longer than expected. Please try again in a moment.",
    UPSTREAM_UNAVAILABLE:
        "ScoutSend is temporarily unavailable. Please try again in a moment — your data is safe.",
    CSRF_INVALID:
        "Your page session is out of date. Please refresh the page and try again.",
    PAYMENT_NOT_CONFIGURED:
        "Billing is temporarily unavailable. Please try again shortly or contact support.",
};

const FIELD_LABELS: Record<string, string> = {
    name: "Name",
    email: "Email address",
    emailAddress: "Email address",
    password: "Password",
    firstName: "First name",
    lastName: "Last name",
    icpDescription: "Ideal customer profile",
    targetIndustry: "Target industry",
    targetRegion: "Target region",
    dailySendLimit: "Daily send limit",
    dailyLimit: "Daily limit",
    qualificationThreshold: "Qualification threshold",
    senderDomainId: "Sending domain",
    senderMailboxId: "Sending mailbox",
    linkedInAccountId: "LinkedIn account",
    sendWindowStart: "Send window start",
    sendWindowEnd: "Send window end",
    sendWindowDays: "Sending days",
    followUpDelayDays: "Follow-up delay",
    followUpMaxSteps: "Maximum follow-ups",
    timezone: "Time zone",
    businessDescription: "Business description",
    valueProposition: "Value proposition",
    provenStats: "Proof points",
    smtpHost: "SMTP host",
    smtpPort: "SMTP port",
    imapHost: "IMAP host",
    imapPort: "IMAP port",
    clientId: "Client ID",
    clientSecret: "Client secret",
    refreshToken: "Refresh token",
    tenantId: "Tenant ID",
    domain: "Domain",
    clientUrls: "Website URLs",
    subject: "Subject line",
    body: "Message body",
};

function humanizeFieldKey(raw: string): string {
    if (FIELD_LABELS[raw]) return FIELD_LABELS[raw];
    const spaced = raw
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/[_-]+/g, " ")
        .trim();
    if (!spaced) return "Field";
    return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

function cleanIssueText(message: string): string {
    const trimmed = message.trim();
    if (/sendWindowEnd must be greater than sendWindowStart/i.test(trimmed)) {
        return "End time must be later than start time.";
    }
    if (
        /String must contain at least 1 character/i.test(trimmed) ||
        /Too small: expected string to have >=1/i.test(trimmed) ||
        /^Required$/i.test(trimmed)
    ) {
        return "is required";
    }
    if (/Invalid email/i.test(trimmed)) {
        return "must be a valid email address";
    }
    if (/Invalid url/i.test(trimmed)) {
        return "must be a valid web address (starting with https://)";
    }
    return trimmed;
}

/** Converts a Zod `issues` / `details` array into a concise human sentence. */
export function formatValidationDetails(details: unknown): string | null {
    if (!Array.isArray(details) || details.length === 0) return null;

    for (const item of details) {
        if (!item || typeof item !== "object") continue;
        const issue = item as { path?: unknown; message?: unknown };
        const rawMsg = typeof issue.message === "string" ? issue.message.trim() : "";
        if (!rawMsg) continue;

        const cleaned = cleanIssueText(rawMsg);
        if (cleaned === "End time must be later than start time.") {
            return cleaned;
        }

        const pathArr = Array.isArray(issue.path) ? issue.path : [];
        const firstNamedKey = pathArr.find((seg): seg is string => typeof seg === "string" && seg.length > 0);

        if (firstNamedKey) {
            const label = humanizeFieldKey(firstNamedKey);
            if (/^(is |must |cannot |should )/i.test(cleaned)) {
                return `${label} ${cleaned.replace(/\.$/, "")}.`;
            }
            if (!isTechnicalLeak(cleaned)) {
                return `${label}: ${cleaned.replace(/\.$/, "")}.`;
            }
            return `Please check ${label.toLowerCase()} and try again.`;
        }

        if (!isTechnicalLeak(cleaned)) {
            return cleaned.endsWith(".") ? cleaned : `${cleaned}.`;
        }
    }

    return "Please review the highlighted fields and try again.";
}

const KNOWN_REWRITES: Array<{ pattern: RegExp; replacement: string | null }> = [
    {
        pattern: /\b(Failed to fetch|NetworkError|Load failed|fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EPIPE|socket hang up|Failed to reach API server)\b/i,
        replacement:
            "Couldn't connect right now. Check your internet connection and try again.",
    },
    {
        pattern: /\b(AbortError|The operation was aborted|Upstream request timed out|Request timed out|ETIMEDOUT|ECONNABORTED)\b/i,
        replacement: "That took longer than expected. Please try again in a moment.",
    },
    {
        pattern: /\b(Upstream returned|Bad Gateway|Service Unavailable|Gateway Timeout)\b/i,
        replacement:
            "ScoutSend is temporarily unavailable. Please try again in a moment — your data is safe.",
    },
    {
        pattern: /\b(CSRF check failed|X-CSRF-Protection)\b/i,
        replacement:
            "Your page session is out of date. Please refresh the page and try again.",
    },
    {
        pattern: /\b(Invalid refresh token|Authorization header|Invalid token|Token has been revoked|Token expired|Refresh token missing|Refresh token reuse)\b/i,
        replacement: "Your session has expired. Please sign in again to continue.",
    },
    {
        pattern: /^(Unauthorized|Unauthenticated)\.?$/i,
        replacement: "Please sign in again to continue.",
    },
    {
        pattern: /^(Forbidden|Insufficient workspace permissions|No organization context|Organization context required)\.?$/i,
        replacement: "You don't have permission to perform this action.",
    },
    {
        pattern: /\b(senderMailboxId|senderDomainId|linkedInAccountId)\b/,
        replacement:
            "Connect a sending mailbox, domain, or LinkedIn account before launching this campaign.",
    },
    {
        pattern: /Campaign cannot be started from status|Use \/pause or \/resume|Campaign cannot be paused from status/i,
        replacement:
            "This campaign can't perform that action in its current state. Refresh to see its latest status.",
    },
    {
        pattern: /pipeline already running|concurrent execution prevented/i,
        replacement: "This campaign is already running. Give it a moment to finish.",
    },
    {
        pattern: /Stripe secret key|No active Stripe customer|stripe-signature|Stripe\w*Error|Failed to create (checkout|customer portal) session|Portal redirect failed/i,
        replacement:
            "Billing is temporarily unavailable. Please try again shortly or contact support.",
    },
    {
        pattern: /Apollo search failed|\bApollo\b.*\bfailed\b/i,
        replacement:
            "Couldn't load matching companies right now. Please try again in a moment.",
    },
    {
        pattern: /\b(RESOURCE_EXHAUSTED|Quota exceeded|Gemini.*rate limit|LLM.*rate limit|429 Too Many Requests)\b/i,
        replacement:
            "We're processing a high volume of requests right now. Please wait a minute and try again.",
    },
    {
        pattern: /^(Validation error|Invalid JSON|Raw body not available)\.?$/i,
        replacement: "Please review your inputs and try again.",
    },
    {
        pattern: /Check your API connection/i,
        replacement: null, // Defer to the caller's clean contextual fallback
    },
];

/** Returns true if a string looks like developer/server internals rather than human UX copy. */
export function isTechnicalLeak(raw: string): boolean {
    const msg = raw.trim();
    if (!msg) return true;
    if (msg.length > 320) return true;

    // Raw HTML or JSON payloads
    if (/<(!DOCTYPE|html|head|body|title|pre|code|script|table|div)\b/i.test(msg)) return true;
    if (/^\s*[\[{][\s\S]*[\]}]\s*$/.test(msg)) return true;

    // Stack traces, file paths, or Express default routes ("Cannot POST /api/...")
    if (/\bat\s+\S+\s*\(/.test(msg)) return true;
    if (/\b(node_modules|\.tsx?:\d+|\/Users\/|\/app\/api\/)\b/.test(msg)) return true;
    if (/^Cannot\s+(GET|POST|PUT|PATCH|DELETE)\s+\//i.test(msg)) return true;

    // Raw HTTP status phrasing
    if (/\b(Server error|Request failed|HTTP error|status code|Upstream)\s*\(?\d{3}\)?/i.test(msg)) return true;
    if (/^Unexpected response \(\d+\)/i.test(msg)) return true;
    if (/^Refresh failed:\s*Server error/i.test(msg)) return true;

    // Database, ORM, queue, runtime, or third-party provider internals
    if (
        /\b(Prisma\w*|P[12]\d{3}|Postgres\w*|SQLSTATE|BullMQ|ioredis|Redis\b|ZodError|TypeError|ReferenceError|SyntaxError|DOMException|JWT_SECRET|DATABASE_URL|Apollo|Serper|NeverBounce|Unipile|Apify|Gemini|Anthropic)\b/.test(
            msg,
        )
    ) {
        return true;
    }

    // Worker log tags like "[qualifier]", "[graph]", "[research.agent]", or diagnostic counters
    if (/^\[[a-z0-9._-]+\]/i.test(msg)) return true;
    if (/\b(dbErrors=\d+|staleSkipped=\d+|fencingEpoch|expectedVersion|ApprovalMode)\b/.test(msg)) {
        return true;
    }

    // Screaming snake_case enums ("UNKNOWN_ERROR", "BOUNCE_RATE_EXCEEDED")
    if (/\b[A-Z]{2,}(?:_[A-Z0-9]+){1,}\b/.test(msg)) return true;

    // Exposed camelCase schema/API parameter names
    if (
        /\b(senderMailboxId|senderDomainId|linkedInAccountId|clientUrls|icpDescription|qualificationScore|outreachMessages|campaignId|leadId|orgId|userId|enrichmentData)\b/.test(
            msg,
        )
    ) {
        return true;
    }

    // Blunt robotic placeholders that give zero context
    if (
        /^(Action failed|Request failed|Unknown error|Something went wrong|Error|Failed|Save failed|Update failed|Delete failed|Rejection failed|Detection failed|Import failed|Upgrade failed|Sync failed)\.?$/i.test(
            msg,
        )
    ) {
        return true;
    }

    return false;
}

/**
 * Sanitizes a candidate message string into clear, calm human copy.
 * Preserves well-written human sentences while scrubbing technical leaks.
 */
export function sanitizeUserMessage(
    candidate: string | null | undefined,
    fallback = "Something went wrong. Please try again in a moment.",
    code?: string | null,
): string {
    if (code && CODE_MESSAGES[code]) {
        return CODE_MESSAGES[code];
    }

    const raw = (candidate ?? "").trim();
    if (!raw) return fallback;

    // Strip any leading "[CODE_NAME] " tag before evaluating
    const tagMatch = raw.match(/^\[([A-Z_]+)\]\s*(.*)$/);
    if (tagMatch) {
        const tagCode = tagMatch[1];
        if (tagCode && CODE_MESSAGES[tagCode]) {
            return CODE_MESSAGES[tagCode];
        }
    }

    for (const rule of KNOWN_REWRITES) {
        if (rule.pattern.test(raw)) {
            return rule.replacement ?? fallback;
        }
    }

    if (isTechnicalLeak(raw)) {
        return fallback;
    }

    return raw;
}

/**
 * Converts any caught `unknown` error (`Error`, `ApiError`, plain object, string)
 * into a guaranteed human-readable UI string.
 */
export function toUserMessage(
    err: unknown,
    fallback = "Something went wrong. Please try again in a moment.",
): string {
    if (!err) return fallback;

    if (typeof err === "string") {
        return sanitizeUserMessage(err, fallback);
    }

    if (typeof err === "object") {
        const obj = err as {
            userMessage?: unknown;
            message?: unknown;
            error?: unknown;
            code?: unknown;
            details?: unknown;
            apiError?: { userMessage?: unknown; kind?: unknown };
        };

        const code =
            typeof obj.code === "string"
                ? obj.code
                : typeof obj.apiError?.kind === "string"
                  ? obj.apiError.kind
                  : undefined;

        if (typeof obj.apiError?.userMessage === "string" && obj.apiError.userMessage.trim()) {
            return sanitizeUserMessage(obj.apiError.userMessage, fallback, code);
        }

        if (typeof obj.userMessage === "string" && obj.userMessage.trim()) {
            return sanitizeUserMessage(obj.userMessage, fallback, code);
        }

        const formattedDetails = formatValidationDetails(obj.details);
        if (formattedDetails) {
            return formattedDetails;
        }

        const candidate =
            typeof obj.error === "string"
                ? obj.error
                : typeof obj.message === "string"
                  ? obj.message
                  : null;

        return sanitizeUserMessage(candidate, fallback, code);
    }

    return fallback;
}

/** Extracts a safe human-readable error message from a parsed API error body + HTTP status. */
export function extractUserErrorFromBody(
    body: ApiErrorBody | null | undefined,
    status: number,
    fallback?: string,
): string {
    const statusDefault = fallback ?? statusToHumanFallback(status);
    if (!body || typeof body !== "object") {
        return statusDefault;
    }

    const code = typeof body.code === "string" ? body.code : undefined;
    if (code && CODE_MESSAGES[code]) {
        return CODE_MESSAGES[code];
    }

    if (typeof body.userMessage === "string" && body.userMessage.trim()) {
        return sanitizeUserMessage(body.userMessage, statusDefault, code);
    }

    const fromDetails = formatValidationDetails(body.details);
    if (fromDetails) {
        return fromDetails;
    }

    const raw =
        typeof body.error === "string"
            ? body.error
            : typeof body.message === "string"
              ? body.message
              : null;

    return sanitizeUserMessage(raw, statusDefault, code);
}

/** Reads a non-OK `fetch` Response safely and returns a clean human-readable message. */
export async function toUserErrorFromResponse(
    res: Response,
    fallback?: string,
): Promise<string> {
    const defaultMsg = fallback ?? statusToHumanFallback(res.status);
    const contentType = res.headers.get("content-type") ?? "";

    if (contentType.includes("application/json")) {
        const data = (await res.json().catch(() => null)) as ApiErrorBody | null;
        return extractUserErrorFromBody(data, res.status, defaultMsg);
    }

    const text = await res.text().catch(() => "");
    // Try JSON parse in case content-type header was omitted
    if (text.trim().startsWith("{")) {
        try {
            const parsed = JSON.parse(text) as ApiErrorBody;
            return extractUserErrorFromBody(parsed, res.status, defaultMsg);
        } catch {
            return defaultMsg;
        }
    }

    return sanitizeUserMessage(text, defaultMsg);
}

export function statusToHumanFallback(status: number): string {
    if (status === 400 || status === 422) {
        return "Please review your inputs and try again.";
    }
    if (status === 401) {
        return "Your session has expired. Please sign in again to continue.";
    }
    if (status === 403) {
        return "You don't have permission to perform this action.";
    }
    if (status === 404) {
        return "We couldn't find the requested item. It may have been removed.";
    }
    if (status === 409) {
        return "This change conflicts with a recent update. Refresh and try again.";
    }
    if (status === 429) {
        return "Too many requests right now. Please wait a moment and try again.";
    }
    if (status === 502 || status === 503 || status === 504) {
        return "ScoutSend is temporarily unavailable. Please try again in a moment — your data is safe.";
    }
    return "Something went wrong on our end. Please try again in a moment.";
}

/** Translates `DiscoveryRun.errorMessage` into non-technical user copy. */
export function formatDiscoveryRunIssue(rawMessage: string | null | undefined): string | null {
    if (!rawMessage || !rawMessage.trim()) return null;
    const trimmed = rawMessage.trim();

    const failedInsertMatch = trimmed.match(/^(\d+)\s+lead\(s\)\s+failed to insert$/i);
    if (failedInsertMatch) {
        const count = Number(failedInsertMatch[1]);
        return count === 1
            ? "1 contact couldn't be saved because its details were incomplete."
            : `${count} contacts couldn't be saved because their details were incomplete.`;
    }

    if (/budget/i.test(trimmed)) {
        return "Paused because this campaign reached its enrichment budget.";
    }

    if (/rate limit|quota|429/i.test(trimmed)) {
        return "Paused temporarily due to high search volume. Try running discovery again shortly.";
    }

    return sanitizeUserMessage(
        trimmed,
        "Lead discovery couldn't finish this pass. Try running discovery again in a moment.",
    );
}

/** Humanizes camelCase or snake_case research section keys for UI toasts/labels. */
export function humanizeSectionKey(section: string): string {
    const map: Record<string, string> = {
        companySnapshot: "Company snapshot",
        competitiveContext: "Competitive context",
        icpAlignment: "ICP alignment",
        outreachAngle: "Outreach angle",
        keyPeople: "Key people",
        recentSignals: "Recent signals",
    };
    if (map[section]) return map[section];
    return humanizeFieldKey(section);
}

