import { describe, expect, it } from "vitest";

import { continuationNote, pickContinuedPullRequest } from "@/lib/pull-request-continuation";

describe("pickContinuedPullRequest", () => {
  const pr = (id: number, taskId: number | null, followUpTaskId: number | null, day: number) => ({ id, taskId, followUpTaskId, createdAt: new Date(2026, 10, day) });

  it("prefers the card's own newest pull request", () => {
    expect(pickContinuedPullRequest(5, [pr(1, 5, null, 1), pr(2, 5, null, 3), pr(3, 9, 5, 4)])).toEqual({ pr: pr(2, 5, null, 3), via: "own" });
  });

  it("falls back to the pull request the card is the follow-up of", () => {
    expect(pickContinuedPullRequest(5, [pr(3, 9, 5, 4), pr(4, 8, null, 5)])).toEqual({ pr: pr(3, 9, 5, 4), via: "follow_up" });
  });

  it("finds nothing for an unrelated card", () => {
    expect(pickContinuedPullRequest(5, [pr(4, 8, null, 5), pr(6, 7, 8, 6)])).toBeNull();
  });
});

describe("continuationNote", () => {
  it("passes on the Lead's changes from an earlier run that stopped before making them", () => {
    const base = { prNumber: 6, branch: "agent/x", defaultBranch: "main", origin: null, mergeError: null, conflict: false };
    const note = continuationNote({ ...base, stage: "development", earlierRequired: ["[lead] src/a.ts: round to cents first"] });
    expect(note).toContain("Make them");
    expect(note).toContain("- [lead] src/a.ts: round to cents first");
    expect(continuationNote({ ...base, stage: "development", earlierRequired: [] })).not.toContain("requested changes");
  });

  const input = { prNumber: 2, branch: "agent/san-2-totals", defaultBranch: "main", mergeError: null, conflict: false };

  it("tells the developer of a follow-up card whose pull request it continues, and to merge main first", () => {
    const note = continuationNote({
      ...input,
      stage: "development",
      origin: { key: "SAN-2", title: "Show totals", description: "Add a totals row." },
      mergeError: "Merge conflict: agent/san-2-totals conflicts with main.",
    });
    expect(note).toContain("This card is the follow-up of SAN-2: its pull request #2 (branch agent/san-2-totals) couldn't be merged.");
    expect(note).toContain("<original-card>\nTitle: Show totals\nAdd a totals row.\n</original-card>");
    expect(note).toContain("Start with merge_default_branch");
  });

  it("keeps a rerun's note and adds the merge only when there is a conflict", () => {
    const rerun = continuationNote({ ...input, stage: "development", origin: null });
    expect(rerun).toContain("This card was run before.");
    expect(rerun).not.toContain("merge_default_branch");
    expect(continuationNote({ ...input, stage: "development", origin: null, conflict: true })).toContain("Start with merge_default_branch");
  });

  it("tells the analyst what the developer will do", () => {
    const note = continuationNote({ ...input, stage: "analysis", origin: null, conflict: true });
    expect(note).toContain("The Developer starts with merge_default_branch");
    expect(note).not.toContain("Start with");
  });

  it("clips a long original description", () => {
    const note = continuationNote({ ...input, stage: "analysis", origin: { key: "SAN-2", title: "t", description: "x".repeat(5000) } });
    expect(note.length).toBeLessThan(2500);
  });
});
