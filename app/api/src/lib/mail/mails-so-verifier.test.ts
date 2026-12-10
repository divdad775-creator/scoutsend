import test from "node:test";
import assert from "node:assert/strict";

import {
  parseMailsSoResponse,
  verifyEmailWithMailsSo,
} from "./mails-so-verifier";

const validResponse = {
  data: {
    email: "person@example.com",
    result: "deliverable",
    reason: "accepted_email",
    isv_format: true,
    isv_domain: true,
    isv_mx: true,
    isv_nocatchall: true,
  },
  error: null,
};

test("Mails.so accepts a matching deliverable address with successful checks", () => {
  assert.equal(
    parseMailsSoResponse(validResponse, "PERSON@example.com"),
    "VALID",
  );
});

test("Mails.so rejects a response for a different email address", () => {
  assert.equal(
    parseMailsSoResponse(validResponse, "other@example.com"),
    "UNKNOWN",
  );
});

test("Mails.so does not trust deliverable when required checks are missing", () => {
  assert.equal(
    parseMailsSoResponse(
      {
        data: {
          ...validResponse.data,
          isv_mx: false,
        },
        error: null,
      },
      "person@example.com",
    ),
    "UNKNOWN",
  );
});

test("Mails.so recognizes explicit undeliverable reasons", () => {
  for (const reason of ["invalid_format", "invalid_domain"]) {
    assert.equal(
      parseMailsSoResponse(
        {
          data: {
            email: "person@example.com",
            result: "undeliverable",
            reason,
          },
          error: null,
        },
        "person@example.com",
      ),
      "INVALID",
      `Expected ${reason} to be INVALID`,
    );
  }

  for (const reason of ["invalid_smtp", "rejected_email"]) {
    assert.equal(
      parseMailsSoResponse(
        {
          data: {
            email: "person@example.com",
            result: "undeliverable",
            reason,
            isv_domain: true,
            isv_mx: true,
          },
          error: null,
        },
        "person@example.com",
      ),
      "INVALID",
      `Expected ${reason} with passing domain/MX checks to be INVALID`,
    );
  }
});

test("Mails.so downgrades mailbox-level undeliverable reasons to UNKNOWN when MX check failed", () => {
  for (const reason of ["invalid_smtp", "rejected_email"]) {
    assert.equal(
      parseMailsSoResponse(
        {
          data: {
            email: "kennethdavid256@proton.me",
            result: "undeliverable",
            reason,
            isv_domain: true,
            isv_mx: false,
          },
          error: null,
        },
        "kennethdavid256@proton.me",
      ),
      "UNKNOWN",
      `Expected ${reason} with isv_mx:false to stay UNKNOWN`,
    );
  }
});

test("Mails.so does not classify uncertain undeliverable reasons as INVALID", () => {
  for (const reason of ["no_connect", "timeout", "other", ""]) {
    assert.equal(
      parseMailsSoResponse(
        {
          data: {
            email: "person@example.com",
            result: "undeliverable",
            reason,
          },
          error: null,
        },
        "person@example.com",
      ),
      "UNKNOWN",
    );
  }
});

test("Mails.so distinguishes catch-all from other risky results", () => {
  assert.equal(
    parseMailsSoResponse(
      {
        data: {
          email: "person@example.com",
          result: "risky",
          reason: "catch_all",
        },
        error: null,
      },
      "person@example.com",
    ),
    "CATCH_ALL",
  );

  assert.equal(
    parseMailsSoResponse(
      {
        data: {
          email: "person@example.com",
          result: "risky",
          reason: "other",
        },
        error: null,
      },
      "person@example.com",
    ),
    "RISKY",
  );
});

test("Mails.so treats malformed, unknown, and API error responses as UNKNOWN", () => {
  assert.equal(parseMailsSoResponse(null, "person@example.com"), "UNKNOWN");

  assert.equal(
    parseMailsSoResponse(
      { data: { email: "person@example.com", result: "new_status" } },
      "person@example.com",
    ),
    "UNKNOWN",
  );

  assert.equal(
    parseMailsSoResponse(
      { data: null, error: "API error" },
      "person@example.com",
    ),
    "UNKNOWN",
  );
});

test("Mails.so client does not make a request without an API key", async () => {
  let called = false;

  const result = await verifyEmailWithMailsSo("person@example.com", {
    apiKey: "",
    fetcher: async () => {
      called = true;
      throw new Error("Should not be called");
    },
  });

  assert.equal(called, false);
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.provider, null);
  assert.equal(result.reason, "not_configured");
});

test("Mails.so client sends the API key and encoded email", async () => {
  let requestedUrl = "";
  let requestedHeaders: HeadersInit | undefined;

  const result = await verifyEmailWithMailsSo("PERSON@example.com", {
    apiKey: "test-api-key",
    fetcher: async (input, init) => {
      requestedUrl = String(input);
      requestedHeaders = init?.headers;

      return new Response(JSON.stringify(validResponse), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });

  assert.equal(
    requestedUrl,
    "https://api.mails.so/v1/validate?email=person%40example.com",
  );
  assert.equal(
    new Headers(requestedHeaders).get("x-mails-api-key"),
    "test-api-key",
  );
  assert.equal(result.status, "VALID");
  assert.equal(result.provider, "MAILS_SO");
});

test("Mails.so client treats HTTP errors as transient UNKNOWN", async () => {
  const result = await verifyEmailWithMailsSo("person@example.com", {
    apiKey: "test-api-key",
    fetcher: async () => new Response("Unavailable", { status: 503 }),
  });

  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.transient, true);
});

test("Mails.so client treats network failures as transient UNKNOWN", async () => {
  const result = await verifyEmailWithMailsSo("person@example.com", {
    apiKey: "test-api-key",
    fetcher: async () => {
      throw new Error("Network failure");
    },
  });

  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.transient, true);
});
