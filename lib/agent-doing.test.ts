import { describe, expect, it } from "vitest";

import { agentDoingSentence } from "@/lib/agent-doing";

const run = { key: "ACM-1", pullRequest: 11, branch: "agent/acm-1-fix" };

describe("agentDoingSentence", () => {
  it("names the latest tool call's target", () => {
    expect(agentDoingSentence("developer", run, { tool: "replace_in_file", target: "src/app.ts" })).toBe("The Builder is editing src/app.ts.");
  });
  it("reads the diff of the pull request", () => {
    expect(agentDoingSentence("reviewer", run, { tool: "get_diff", target: null })).toBe("The Reviewer is reading the diff of PR #11.");
  });
  it("falls back to the stage before any tool call", () => {
    expect(agentDoingSentence("analyst", run)).toBe("The Planner is reading ACM-1 and the repository to plan it.");
    expect(agentDoingSentence("developer", { ...run, branch: null })).toBe("The Builder is setting up its branch.");
  });
});
