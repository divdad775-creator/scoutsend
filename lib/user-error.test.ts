import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    extractUserErrorFromBody,
    formatDiscoveryRunIssue,
    formatValidationDetails,
    humanizeSectionKey,
    isTechnicalLeak,
    sanitizeUserMessage,
    toUserErrorFromResponse,
    toUserMessage,
} from "./user-error";

describe("lib/user-error — human-readable UX error sanitization", () => {
    it("1. Scrubs worker, database, proxy, HTTP status, and vendor leaks into calm human copy", () => {
        assert.equal(
            toUserMessage(
                new Error(
                    "[qualifier] Failed to qualify 4 of 12 pre-existing leads in campaign cmwp7in3c (dbErrors=2, staleSkipped=1)",
                ),
                "Campaign paused safely. Click Retry to continue.",
            ),
            "Campaign paused safely. Click Retry to continue.",
        );

        assert.match(
            toUserMessage(new Error("Failed to reach API server after retry")),
            /Couldn't connect right now/i,
        );

        assert.match(
            toUserMessage(new Error("Upstream request timed out")),
            /took longer than expected/i,
        );

        assert.match(
            toUserMessage(new Error("CSRF check failed. Include X-CSRF-Protection: 1 header.")),
            /refresh the page/i,
        );

        assert.match(
            toUserMessage(new Error("Stripe secret key is not configured on the server.")),
            /Billing is temporarily unavailable/i,
        );

        assert.match(
            toUserMessage(
                new Error(
                    'Set a senderMailboxId, senderDomainId, or linkedInAccountId before running.',
                ),
            ),
            /Connect a sending mailbox, domain, or LinkedIn account/i,
        );

        assert.match(
            toUserMessage(new Error("Apollo search failed")),
            /Couldn't load matching companies/i,
        );

        assert.equal(
            toUserMessage(new Error("Server error 502"), "Couldn't load campaign."),
            "Couldn't load campaign.",
        );
    });

    it("2. Replaces blunt robotic fallbacks ('Action failed', 'Unknown error') with contextual copy", () => {
        assert.equal(
            toUserMessage(new Error("Action failed"), "Couldn't approve this draft. Please try again."),
            "Couldn't approve this draft. Please try again.",
        );
        assert.equal(
            toUserMessage("Unknown error", "Couldn't load competitor insights."),
            "Couldn't load competitor insights.",
        );
    });

    it("3. Preserves already clear, non-technical human messages", () => {
        assert.equal(
            toUserMessage(new Error("Passwords do not match")),
            "Passwords do not match",
        );
        assert.equal(
            toUserMessage(new Error("Too many admin requests, please try again later")),
            "Too many admin requests, please try again later",
        );
        assert.equal(
            toUserMessage(
                new Error("A mailbox with the address sales@acme.io is already registered to your account"),
            ),
            "A mailbox with the address sales@acme.io is already registered to your account",
        );
        assert.equal(isTechnicalLeak("Invalid email or password."), false);
    });

    it("4. Formats Zod validation issues into plain-English field guidance instead of 'Validation error'", () => {
        assert.equal(
            extractUserErrorFromBody(
                {
                    error: "Validation error",
                    details: [
                        {
                            path: ["icpDescription"],
                            message: "String must contain at least 1 character(s)",
                        },
                    ],
                },
                400,
            ),
            "Ideal customer profile is required.",
        );

        assert.equal(
            formatValidationDetails([
                {
                    path: ["sendWindowEnd"],
                    message: "sendWindowEnd must be greater than sendWindowStart",
                },
            ]),
            "End time must be later than start time.",
        );
    });

    it("5. Scrubs raw HTML and JSON bodies from non-OK fetch responses", async () => {
        const html502 = new Response("<html><body><h1>502 Bad Gateway</h1> nginx</body></html>", {
            status: 502,
            headers: { "content-type": "text/html" },
        });
        const msg1 = await toUserErrorFromResponse(
            html502,
            "We couldn't verify this unsubscribe link.",
        );
        assert.doesNotMatch(msg1, /<html>|nginx|502/);

        const rawJsonText = new Response(JSON.stringify({ error: "Invalid refresh token payload" }), {
            status: 401,
            headers: { "content-type": "text/plain" },
        });
        const msg2 = await toUserErrorFromResponse(rawJsonText);
        assert.match(msg2, /session has expired/i);
    });

    it("6. Translates discovery run errors and camelCase section keys cleanly", () => {
        assert.equal(
            formatDiscoveryRunIssue("3 lead(s) failed to insert"),
            "3 contacts couldn't be saved because their details were incomplete.",
        );
        assert.equal(
            formatDiscoveryRunIssue("PrismaClientKnownRequestError: P2002 unique constraint"),
            "Lead discovery couldn't finish this pass. Try running discovery again in a moment.",
        );
        assert.equal(humanizeSectionKey("companySnapshot"), "Company snapshot");
        assert.equal(
            sanitizeUserMessage("[DNS_RECORD_MISSING] raw detail"),
            "Your sending domain's DNS records (SPF, DKIM, or DMARC) need to be verified before launching.",
        );
    });
});

