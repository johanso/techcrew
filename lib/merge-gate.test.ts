import { describe, expect, it } from "vitest";

import { buildGate, gateLine, gateOf, headMoved, notVerifiedReason, outcomeLine, unverifiedAction, verifyFailedMessage } from "@/lib/merge-gate";

const checks = [{ label: "Tests", command: "npm test" }];

describe("headMoved", () => {
  it("compares the reviewed commit with the live head", () => {
    expect(headMoved("abc", "abc")).toBe(false);
    expect(headMoved("abc", "def")).toBe(true);
  });
  it("has nothing to compare for a pull request reviewed before the head was recorded", () => {
    expect(headMoved(null, "def")).toBe(false);
  });
});

describe("notVerifiedReason", () => {
  it("is null when checks and sandbox are there", () => {
    expect(notVerifiedReason({ checks, sandboxEnabled: true, sandboxReady: true })).toBeNull();
  });
  it("names the first thing missing", () => {
    expect(notVerifiedReason({ checks: null, sandboxEnabled: true, sandboxReady: true })).toMatch(/no checks/);
    expect(notVerifiedReason({ checks, sandboxEnabled: false, sandboxReady: true })).toMatch(/sandbox is off/);
    expect(notVerifiedReason({ checks, sandboxEnabled: true, sandboxReady: false })).toMatch(/isn't available/);
  });
});

describe("unverifiedAction", () => {
  it("never lets an automatic merge go unverified", () => {
    expect(unverifiedAction(true)).toBe("wait_for_owner");
    expect(unverifiedAction(false)).toBe("merge_unverified");
  });
});

describe("outcomeLine", () => {
  it("keeps only the headline of a sandbox report", () => {
    expect(outcomeLine("Failed: npm test (exit 1, 3s)\n\nOutput (the end):\nsecret stuff")).toBe("Failed: npm test (exit 1, 3s)");
  });
});

describe("gate record", () => {
  const failed = buildGate({ at: new Date(0), outcome: "verify_failed", base: "main", results: [{ label: "Tests", passed: true, line: "" }, { label: "Build", passed: false, line: "Failed: npm run build (exit 1, 9s)" }] });
  it("round-trips through gateOf and rejects junk", () => {
    expect(gateOf(JSON.parse(JSON.stringify(failed)))).toEqual(failed);
    expect(gateOf({ outcome: "nope" })).toBeNull();
    expect(gateOf(null)).toBeNull();
  });
  it("describes each outcome", () => {
    expect(gateLine(buildGate({ at: new Date(), outcome: "verified", base: "main" }))).toEqual({ text: "Checks passed on current main", tone: "pass" });
    expect(gateLine(buildGate({ at: new Date(), outcome: "not_verified", base: "main", reason: "the sandbox is off" }))?.text).toBe("Not verified: the sandbox is off");
    expect(gateLine(failed)?.text).toBe("Checks failed on current main: Build");
    expect(gateLine(null)).toBeNull();
  });
  it("names the failing check without its output", () => {
    expect(verifyFailedMessage("main", failed.results[1])).toBe("Verify failed on the current main: Build. Failed: npm run build (exit 1, 9s)");
  });
});
