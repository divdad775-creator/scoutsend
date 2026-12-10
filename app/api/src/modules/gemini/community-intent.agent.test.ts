import test from "node:test";
import assert from "node:assert/strict";

import {
    normalizeOrganicResults,
    truncate,
} from "./community-intent.agent";

test("unit: normalizeOrganicResults defaults missing or non-string snippet to empty string", () => {
    const results = normalizeOrganicResults({
        organic: [
            {
                title: "Looking for a B2B SEO tool",
                link: "https://www.reddit.com/r/SaaS/comments/abc123/looking_for_seo_tool/",
            },
            {
                title: "Show HN: Switching from Ahrefs",
                link: "https://news.ycombinator.com/item?id=99999",
                snippet: null,
            },
        ],
    });

    assert.deepEqual(results, [
        {
            title: "Looking for a B2B SEO tool",
            link: "https://www.reddit.com/r/SaaS/comments/abc123/looking_for_seo_tool/",
            snippet: "",
        },
        {
            title: "Show HN: Switching from Ahrefs",
            link: "https://news.ycombinator.com/item?id=99999",
            snippet: "",
        },
    ]);
});

test("unit: normalizeOrganicResults defaults missing or non-string title to empty string", () => {
    const results = normalizeOrganicResults({
        organic: [
            {
                link: "https://www.indiehackers.com/post/need-recommendations-1",
                snippet: "Any recommendations for outbound tooling?",
            },
            {
                title: 42,
                link: "https://www.indiehackers.com/post/need-recommendations-2",
                snippet: "We run Acme and need a better CRM.",
            },
        ],
    });

    assert.deepEqual(results, [
        {
            title: "",
            link: "https://www.indiehackers.com/post/need-recommendations-1",
            snippet: "Any recommendations for outbound tooling?",
        },
        {
            title: "",
            link: "https://www.indiehackers.com/post/need-recommendations-2",
            snippet: "We run Acme and need a better CRM.",
        },
    ]);
});

test("unit: normalizeOrganicResults drops entries with missing, empty, or non-string link", () => {
    const results = normalizeOrganicResults({
        organic: [
            { title: "Missing link", snippet: "No link field" },
            { title: "Empty link", link: "", snippet: "Blank link" },
            { title: "Whitespace link", link: "   ", snippet: "Spaces only" },
            { title: "Non-string link", link: 12345, snippet: "Number link" },
            null,
            {
                title: "Valid entry",
                link: "https://www.reddit.com/r/startups/comments/xyz/valid/",
                snippet: "Valid snippet",
            },
        ],
    });

    assert.deepEqual(results, [
        {
            title: "Valid entry",
            link: "https://www.reddit.com/r/startups/comments/xyz/valid/",
            snippet: "Valid snippet",
        },
    ]);
});

test("unit: normalizeOrganicResults returns [] when organic is not an array or is missing", () => {
    // Non-array organic
    assert.deepEqual(normalizeOrganicResults({ organic: "not-an-array" }), []);
    assert.deepEqual(normalizeOrganicResults({ organic: { 0: { link: "https://reddit.com" } } }), []);
    assert.deepEqual(normalizeOrganicResults({ organic: null }), []);
    assert.deepEqual(normalizeOrganicResults({ organic: 123 }), []);

    // Missing organic / non-object payload
    assert.deepEqual(normalizeOrganicResults({}), []);
    assert.deepEqual(normalizeOrganicResults(undefined), []);
    assert.deepEqual(normalizeOrganicResults(null), []);
    assert.deepEqual(normalizeOrganicResults("malformed"), []);
});

test("unit: truncate handles undefined, null, empty string, and preserves truncation behavior", () => {
    assert.equal(truncate(undefined, 200), "");
    assert.equal(truncate(null, 200), "");
    assert.equal(truncate("", 200), "");
    assert.equal(truncate("short title", 200), "short title");
    assert.equal(truncate("exact", 5), "exact");
    assert.equal(truncate("abcdefg", 5), "abcde…");
});

