import { describe, expect, it } from "vitest";

import { agentDoingSentence, liveProcessSteps, liveRunMeta, type LiveRun } from "@/lib/live-process";

const at = (seconds: number) => new Date(Date.UTC(2026, 10, 16, 12, 0, seconds));

function run(overrides: Partial<LiveRun> = {}): LiveRun {
  return {
    runId: 1,
    taskId: 7,
    key: "AJU-12",
    title: "Footer color in a CSS variable",
    type: "bug",
    status: "running",
    phase: "analysis",
    round: 0,
    startedAt: at(0),
    costMicros: 0,
    branch: null,
    pullRequest: null,
    brief: null,
    difficulty: null,
    testReport: null,
    reviewerReport: null,
    ci: null,
    stages: {},
    ...overrides,
  };
}

const states = (steps: ReturnType<typeof liveProcessSteps>) => steps.map((step) => step.state);

describe("liveProcessSteps", () => {
  it("idles all four steps with what each does when nothing runs", () => {
    const steps = liveProcessSteps(null, "auto_low_risk");
    expect(steps.map((s) => s.title)).toEqual(["Planning", "Development", "Testing", "Review"]);
    expect(steps.map((s) => s.who)).toEqual(["Planner", "Builder", "Tester", "Reviewer"]);
    expect(states(steps)).toEqual(Array(4).fill("idle"));
    expect(steps.every((s) => s.text.length > 0)).toBe(true);
    // The merge mode shows on the last step: the merge itself is code, not a step.
    expect(steps[3]!.text).toMatch(/low risk merges itself/i);
  });

  it("shows every step up next while the run is queued", () => {
    expect(states(liveProcessSteps(run({ status: "queued", phase: null }), "manual"))).toEqual(Array(4).fill("pending"));
  });

  it("describes the working Planner from its latest action, with turns and cost", () => {
    const steps = liveProcessSteps(
      run({
        stages: {
          analysis: {
            turn: 3,
            maxTurns: 12,
            costMicros: 10_000,
            actions: [
              { tool: "read_file", target: "README.md", ok: true, at: at(1) },
              { tool: "search_code", target: "footer", ok: true, at: at(2) },
              { tool: "read_file", target: "src/styles.css", ok: true, at: at(3) },
            ],
            end: null,
          },
        },
      }),
      "manual"
    );
    expect(states(steps)).toEqual(["working", "pending", "pending", "pending"]);
    expect(steps[0]!.text).toBe("The Planner is reading src/styles.css.");
    expect(steps[0]!.actions.map((a) => [a.label, a.target, a.agent])).toEqual([
      ["Read", "README.md", null],
      ["Searched", "footer", null],
      ["Read", "src/styles.css", null],
    ]);
    expect(steps[0]!.meta).toBe("Turn 3 of 12 · $0.01 so far");
  });

  it("tests before it reviews, and waits for the preview before the Tester starts", () => {
    const base = run({
      phase: "testing",
      branch: "agent/aju-12-footer",
      pullRequest: 11,
      difficulty: "easy",
      brief: { decision: "ready", summary: "Move the color to --footer-bg.", acceptanceCriteria: [], plan: [], relevantFiles: [], developerNotes: "", question: "" },
    });
    const preparing = liveProcessSteps(base, "manual");
    expect(states(preparing)).toEqual(["done", "done", "working", "pending"]);
    expect(preparing[0]!.text).toBe("Plan ready (easy): Move the color to --footer-bg.");
    expect(preparing[1]!.text).toBe("Pull request #11 is open on agent/aju-12-footer.");
    expect(preparing[2]!.text).toBe("Getting PR #11 ready for the Tester.");

    const testing = liveProcessSteps(
      { ...base, stages: { testing: { turn: 2, maxTurns: 12, costMicros: 20_000, actions: [{ tool: "run_command", target: "npm test", ok: true, at: at(5) }], end: null } } },
      "manual"
    );
    expect(testing[2]!.people).toEqual([{ agent: "tester", working: true }]);
    expect(testing[2]!.text).toBe("The Tester is running npm test.");
    expect(testing[2]!.meta).toBe("Turn 2 of 12 · $0.02 so far");
  });

  it("shows results of finished steps once the run reaches the merge", () => {
    const steps = liveProcessSteps(
      run({
        phase: "merge",
        pullRequest: 11,
        testReport: {
          verdict: "pass",
          summary: "",
          checks: [],
          criteria: [
            { criterion: "a", evidence: "x.test.ts", proven: true },
            { criterion: "b", evidence: "none", proven: false },
          ],
          gaps: [{ severity: "low", detail: "" }],
        },
        reviewerReport: {
          verdict: "approve",
          risk: "low",
          riskReasons: [],
          summary: "",
          priorFindings: [],
          findings: [],
          security: { areasChecked: [], summary: "" },
        },
      }),
      "auto_low_risk"
    );
    expect(states(steps)).toEqual(["done", "done", "done", "done"]);
    expect(steps[2]!.text).toBe("Tests passed · 1 of 2 criteria proven · 1 gap.");
    expect(steps[3]!.text).toBe("Approved · low risk.");
  });

  it("says how many blockers sent the work back", () => {
    const finding = { id: "R1", category: "correctness" as const, severity: "blocker" as const, file: "a.ts", line: 1, evidence: "", fix: "" };
    const steps = liveProcessSteps(
      run({
        phase: "merge",
        reviewerReport: { verdict: "request_changes", risk: "medium", riskReasons: [], summary: "", priorFindings: [], findings: [finding], security: { areasChecked: [], summary: "" } },
      }),
      "manual"
    );
    expect(steps[3]!.text).toBe("Sent back to the Builder: 1 blocker.");
  });

  it("holds the development step while the CI gate waits, then shows the CI result", () => {
    const ended = { turn: 6, maxTurns: 30, costMicros: 120_000, actions: [], end: { ok: true, summary: "Done." } };
    const ci = { round: 0, sha: "abc1234", total: 2, failing: [], preexisting: [] };
    const waiting = liveProcessSteps(
      run({ phase: "development", pullRequest: 12, stages: { development: ended }, ci: { ...ci, state: "waiting" } }),
      "manual"
    )[1]!;
    expect(waiting.state).toBe("working");
    expect(waiting.text).toBe("Waiting for CI on PR #12.");
    expect(waiting.people).toEqual([{ agent: "developer", working: false }]);
    expect(waiting.meta).toBe("No model cost");

    const passed = liveProcessSteps(run({ phase: "review", pullRequest: 12, ci: { ...ci, state: "passed" } }), "manual")[1]!;
    expect(passed.text).toBe("Pull request #12 is open. CI passed: 2 checks.");
  });

  it("shows a run left in a retired phase as queued-looking, without crashing", () => {
    expect(states(liveProcessSteps(run({ phase: null }), "manual"))).toEqual(Array(4).fill("pending"));
  });
});

describe("agentDoingSentence", () => {
  it("falls back to the stage's job before the first tool call", () => {
    expect(agentDoingSentence("reviewer", run({ phase: "review", pullRequest: 3 }))).toBe("The Reviewer is starting on PR #3.");
    expect(agentDoingSentence("developer", run({ phase: "development", branch: "agent/x" }))).toBe("The Builder is working on branch agent/x.");
  });
});

describe("liveRunMeta", () => {
  it("shows elapsed time, the step and the rework round", () => {
    expect(liveRunMeta(run({ phase: "review", round: 1 }), at(161))).toBe("Running 2:41 · step 4 of 4 · rework 1");
    expect(liveRunMeta(run({ phase: "merge" }), at(61))).toBe("Running 1:01 · merging");
    expect(liveRunMeta(run({ status: "queued", phase: null }), at(5))).toBe("Queued for the agents");
  });
});
