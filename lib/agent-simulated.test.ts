import { describe, expect, it } from "vitest";

import { AGENT_STAGES, finalTestReport, reviewDecision } from "@/lib/agent-run-config";
import { finishResult } from "@/lib/agent-simulated";
import type { ToolContext } from "@/lib/agent-tools";
import { FINISH, parseResult } from "@/lib/stage-results";

const ctx = (verifyLabels: string[] = []) => ({ branch: "agent/smk-1-x", references: null, verifyLabels }) as unknown as ToolContext;

describe("simulated agents", () => {
  it("script a passing result for each of the four stages, in pipeline order", () => {
    const results = AGENT_STAGES.map((stage) => parseResult(stage, finishResult(FINISH[stage].name, ctx(["Tests"]))));
    const [plan, work, test, review] = results as [
      ReturnType<typeof parseResult<"analysis">>,
      ReturnType<typeof parseResult<"development">>,
      ReturnType<typeof parseResult<"testing">>,
      ReturnType<typeof parseResult<"review">>,
    ];
    expect(plan).toMatchObject({ decision: "ready", difficulty: "easy" });
    expect(work.changedFiles).toEqual(["agent-simulations/smk-1-x.md"]);
    // The Tester reports the workspace's verify commands, so the rules pass it.
    expect(finalTestReport(test, ["Tests"]).verdict).toBe("pass");
    expect(reviewDecision(review).verdict).toBe("approve");
    expect(review.risk).toBe("low");
    expect(review.security.areasChecked.length).toBeGreaterThan(0);
  });
});
