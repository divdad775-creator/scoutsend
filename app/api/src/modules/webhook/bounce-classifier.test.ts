import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyBounceEvidence } from "./bounce-classifier";

describe("classifyBounceEvidence", () => {
    it("recognizes explicit permanent provider classifications", () => {
        assert.equal(
            classifyBounceEvidence({ bounceType: "Permanent" }),
            "HARD",
        );
        assert.equal(
            classifyBounceEvidence({ bounceSubType: "Hard" }),
            "HARD",
        );
    });

    it("recognizes known permanent recipient failures", () => {
        assert.equal(
            classifyBounceEvidence({
                statusCode: "550 5.1.1",
                diagnosticCode: "550 5.1.1 NoSuchUser",
            }),
            "HARD",
        );

        assert.equal(
            classifyBounceEvidence({
                statusCode: "550 5.2.1",
                diagnosticCode:
                    "The email account that you tried to reach is disabled. DisabledUser",
            }),
            "HARD",
        );

        assert.equal(
            classifyBounceEvidence({
                diagnosticCode: "550: user unknown",
            }),
            "HARD",
        );
    });

    it("recognizes temporary and transient failures", () => {
        assert.equal(
            classifyBounceEvidence({ bounceType: "Transient" }),
            "SOFT",
        );
        assert.equal(
            classifyBounceEvidence({
                statusCode: "452",
                diagnosticCode: "Mailbox full",
            }),
            "SOFT",
        );
        assert.equal(
            classifyBounceEvidence({
                statusCode: "421",
                diagnosticCode: "Try again later",
            }),
            "SOFT",
        );
    });

    it("does not treat generic 5xx responses as proof of invalid recipients", () => {
        assert.equal(
            classifyBounceEvidence({ statusCode: "550" }),
            "UNKNOWN",
        );
        assert.equal(
            classifyBounceEvidence({
                statusCode: "554",
                diagnosticCode: "Transaction failed",
            }),
            "UNKNOWN",
        );
    });

    it("does not classify policy rejections as hard recipient bounces", () => {
        assert.equal(
            classifyBounceEvidence({
                bounceType: "Permanent",
                statusCode: "550 5.7.1",
                diagnosticCode: "Rejected due to sender policy",
            }),
            "UNKNOWN",
        );
    });

    it("returns UNKNOWN when the evidence is insufficient", () => {
        assert.equal(classifyBounceEvidence({}), "UNKNOWN");
        assert.equal(
            classifyBounceEvidence({
                diagnosticCode: "Delivery failed",
            }),
            "UNKNOWN",
        );
    });
});
