/**
 * The merge gate's rules (docs/improvement-plan.md part 3), pure and client-safe. lib/pull-requests.ts runs the gate:
 * under a per-workspace lock it re-reads the pull request's head, merges the current base into the reviewed commit
 * locally, runs the workspace's verify commands in the sandbox and only then merges on GitHub pinned to that commit.
 * What is decided here: which outcome a situation is, what it says, and the record kept on the pull request.
 */

import type { VerifyCommand } from "@/lib/verify-config";

/** One verify command's result at the gate. Only the outcome line is kept, never the output. */
export type GateResult = { label: string; passed: boolean; line: string };

/** What the gate saw, saved on the pull request (`pull_requests.gate`): the latest attempt. */
export type MergeGate = {
  /** ISO time of the attempt. */
  at: string;
  outcome: GateOutcomeKind;
  /** The base branch the reviewed commit was checked against, and the commits involved (short ones are fine). */
  base: string;
  baseSha: string | null;
  head: string | null;
  /** The verify commands that ran, in order; empty when none did. */
  results: GateResult[];
  /** Why the commands didn't run (not_verified), or the reason for a refusal. */
  reason: string | null;
};

export type GateOutcomeKind = "verified" | "not_verified" | "head_moved" | "conflict" | "verify_failed";

export const GATE_OUTCOMES: readonly GateOutcomeKind[] = ["verified", "not_verified", "head_moved", "conflict", "verify_failed"];

/** A stored value read back: a valid record, or null (older rows, a hand-edited value). */
export function gateOf(value: unknown): MergeGate | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.at !== "string" || typeof v.base !== "string") return null;
  if (!(GATE_OUTCOMES as readonly unknown[]).includes(v.outcome)) return null;
  const results = Array.isArray(v.results)
    ? v.results.flatMap((r): GateResult[] => {
        const row = r && typeof r === "object" ? (r as Record<string, unknown>) : {};
        return typeof row.label === "string" && typeof row.passed === "boolean" ? [{ label: row.label, passed: row.passed, line: typeof row.line === "string" ? row.line : "" }] : [];
      })
    : [];
  return {
    at: v.at,
    outcome: v.outcome as GateOutcomeKind,
    base: v.base,
    baseSha: typeof v.baseSha === "string" ? v.baseSha : null,
    head: typeof v.head === "string" ? v.head : null,
    results,
    reason: typeof v.reason === "string" ? v.reason : null,
  };
}

/** The reviewed commit and the live head are the same commit. A pull request with no recorded review head (older rows) has nothing to compare. */
export function headMoved(reviewedHead: string | null, liveHead: string) {
  return reviewedHead !== null && reviewedHead !== liveHead;
}

export const headMovedMessage = (reviewedHead: string, liveHead: string) =>
  `The branch changed after it was reviewed (${reviewedHead.slice(0, 7)} → ${liveHead.slice(0, 7)}). Run the card again so the agents test and review the new commit.`;

/** What the sandbox needs to run the checks, as the gate sees it. */
export type VerifyAvailability = { checks: VerifyCommand[] | null; sandboxEnabled: boolean; sandboxReady: boolean };

/** Why the verify step can't run, or null when it can. */
export function notVerifiedReason(input: VerifyAvailability): string | null {
  if (!input.checks) return "no checks are set (Settings → Checks)";
  if (!input.sandboxEnabled) return "the sandbox is off (Settings → Sandbox)";
  if (!input.sandboxReady) return "the sandbox isn't available on this computer";
  return null;
}

/**
 * What to do when the checks can't run: an automatic merge never goes ahead unverified (it waits for the owner); a
 * manual one does, and the result says so.
 */
export function unverifiedAction(automatic: boolean): "wait_for_owner" | "merge_unverified" {
  return automatic ? "wait_for_owner" : "merge_unverified";
}

export const notVerifiedMessage = (reason: string) => `Not verified: ${reason}.`;

/** The first line of a sandbox report, the only part kept ("Failed: npm test (exit 1, 12s)"). */
export function outcomeLine(report: string) {
  const first = report.split("\n", 1)[0]?.trim() ?? "";
  return first.length > 200 ? `${first.slice(0, 200)}…` : first;
}

export const verifyFailedMessage = (base: string, failed: GateResult) => `Verify failed on the current ${base}: ${failed.label}. ${failed.line}`.trim();

export const conflictMessage = (head: string, base: string, files: readonly string[]) =>
  `Merge conflict: ${head} conflicts with ${base}${files.length ? ` (${files.slice(0, 5).join(", ")}${files.length > 5 ? ", …" : ""})` : ""}.`;

/** Builds the record of one attempt. */
export function buildGate(input: {
  at: Date;
  outcome: GateOutcomeKind;
  base: string;
  baseSha?: string | null;
  head?: string | null;
  results?: GateResult[];
  reason?: string | null;
}): MergeGate {
  return {
    at: input.at.toISOString(),
    outcome: input.outcome,
    base: input.base,
    baseSha: input.baseSha ?? null,
    head: input.head ?? null,
    results: input.results ?? [],
    reason: input.reason ?? null,
  };
}

/** The short line shown on the Pull Requests row and the board card. Null when there is nothing to say. */
export function gateLine(gate: MergeGate | null): { text: string; tone: "pass" | "fail" | "neutral" } | null {
  if (!gate) return null;
  switch (gate.outcome) {
    case "verified":
      return { text: `Checks passed on current ${gate.base}`, tone: "pass" };
    case "not_verified":
      return { text: gate.reason ? `Not verified: ${gate.reason}` : "Not verified", tone: "neutral" };
    case "head_moved":
      return { text: "Changed since review", tone: "fail" };
    case "conflict":
      return { text: `Conflicts with ${gate.base}`, tone: "fail" };
    case "verify_failed": {
      const failed = gate.results.find((r) => !r.passed);
      return { text: `Checks failed on current ${gate.base}${failed ? `: ${failed.label}` : ""}`, tone: "fail" };
    }
  }
}
