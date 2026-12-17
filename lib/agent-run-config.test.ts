import { describe, expect, it } from "vitest";

import { AGENT_KEYS } from "@/lib/agent-config";
import {
  AGENT_STAGE,
  AGENT_STAGES,
  ANSWER_MAX,
  LOGGED_STAGE_META,
  MERGE_MODES,
  PHASE_META,
  RISK_LEVELS,
  RUN_STAGES,
  STAGE_META,
  applyRiskFloor,
  finalTestReport,
  isAgentStage,
  isLoggedStage,
  isRunStage,
  mergeDecision,
  parseAnswer,
  parseMergeMode,
  reviewDecision,
  riskFloor,
  securityPassReasons,
  workingAgents,
  type DiffScanFinding,
  type ReviewFinding,
  type SecurityPass,
  type TestReport,
} from "@/lib/agent-run-config";

describe("parseAnswer", () => {
  it("trims and accepts a normal answer", () => {
    expect(parseAnswer("  It's a static site: open index.html.  ")).toEqual({ ok: true, value: "It's a static site: open index.html." });
  });

  it("rejects empty, blank and non-string input", () => {
    for (const raw of ["", "   \n", undefined, null, 42, { text: "hi" }]) {
      expect(parseAnswer(raw).ok).toBe(false);
    }
  });

  it("enforces the length limit after trimming", () => {
    expect(parseAnswer(`  ${"a".repeat(ANSWER_MAX)}  `).ok).toBe(true);
    expect(parseAnswer("a".repeat(ANSWER_MAX + 1)).ok).toBe(false);
  });
});

describe("phases and agent stages", () => {
  it("runs Planner → Builder → Tester → Reviewer → merge, one agent per phase", () => {
    expect(RUN_STAGES).toEqual(["analysis", "development", "testing", "review", "merge"]);
    expect(AGENT_STAGES).toEqual(["analysis", "development", "testing", "review"]);
    expect(RUN_STAGES.map((phase) => PHASE_META[phase].agents)).toEqual([["analyst"], ["developer"], ["tester"], ["reviewer"], []]);
  });

  it("gives every agent exactly one stage, in a phase that lists it", () => {
    for (const agent of AGENT_KEYS) {
      const stages = AGENT_STAGES.filter((stage) => STAGE_META[stage].agent === agent);
      expect(stages, agent).toEqual([AGENT_STAGE[agent]]);
      expect(PHASE_META[STAGE_META[AGENT_STAGE[agent]].phase].agents).toEqual([agent]);
    }
  });

  it("puts the card in Planning, In Development, Testing, then In Review until the merge", () => {
    expect(RUN_STAGES.map((phase) => PHASE_META[phase].column)).toEqual(["analysis", "in_development", "testing", "in_review", "in_review"]);
    expect(PHASE_META.analysis.label).toBe("Planning");
  });

  it("reads the retired stages of older runs by name, without running them", () => {
    expect(isAgentStage("security")).toBe(false);
    expect(isAgentStage("approval")).toBe(false);
    expect(isRunStage("approval")).toBe(false);
    expect(isLoggedStage("security") && isLoggedStage("approval") && isLoggedStage("review")).toBe(true);
    expect(isLoggedStage("lead")).toBe(false);
    expect(LOGGED_STAGE_META.security).toMatchObject({ agent: "security", phase: null, label: "Security review" });
    expect(LOGGED_STAGE_META.approval).toMatchObject({ agent: "lead", phase: null });
  });
});

describe("workingAgents", () => {
  it("has the phase's agent working until its stage ends, nobody on a merge", () => {
    expect(workingAgents("testing", [])).toEqual(["tester"]);
    expect(workingAgents("testing", ["testing"])).toEqual([]);
    expect(workingAgents("review", ["testing"])).toEqual(["reviewer"]);
    expect(workingAgents("merge", [])).toEqual([]);
  });
});

const scan = (severity: DiffScanFinding["severity"]): DiffScanFinding => ({ rule: "x", severity, path: "src/a.ts", line: 3, title: "…" });
const pass = (overrides: Partial<SecurityPass> = {}): SecurityPass => ({ round: 0, ran: true, reasons: ["r"], summary: "", findings: [], ...overrides });

describe("riskFloor", () => {
  it("is low for a small change with nothing found", () => {
    expect(riskFloor({ paths: ["src/footer.css"], changedLines: 4 })).toEqual({ risk: "low", reasons: [] });
    expect(riskFloor(null, [], pass())).toEqual({ risk: "low", reasons: [] });
  });

  it("follows the diff scan's worst finding", () => {
    expect(riskFloor(null, [scan("medium")]).risk).toBe("medium");
    expect(riskFloor(null, [scan("medium"), scan("high")]).risk).toBe("high");
  });

  it("raises to high for a security pass finding, and to medium when the pass couldn't run", () => {
    const finding = { severity: "high" as const, file: "a.ts", line: 1, issue: "i", fix: "f" };
    expect(riskFloor(null, [], pass({ findings: [finding] })).risk).toBe("high");
    expect(riskFloor(null, [], pass({ ran: false })).risk).toBe("medium");
  });

  it("raises sensitive paths to medium", () => {
    for (const path of ["package.json", "web/package-lock.json", "drizzle/0005_x.sql", "lib/auth.ts", "app/(auth)/sign-in/page.tsx", ".github/workflows/ci.yml", "Dockerfile", "infra/main.tf"]) {
      expect(riskFloor({ paths: [path], changedLines: 3 }).risk, path).toBe("medium");
    }
    expect(riskFloor({ paths: ["lib/session-cache.ts"], changedLines: 3 }).risk).toBe("medium");
    expect(riskFloor({ paths: ["README.md", "src/footer.css", "src/author-card.css", "docs/tokenizer-notes.md"], changedLines: 3 }).risk).toBe("low");
  });

  it("raises large changes to medium", () => {
    expect(riskFloor({ paths: ["a.ts"], changedLines: 401 }).risk).toBe("medium");
    expect(riskFloor({ paths: Array.from({ length: 11 }, (_, i) => `src/${i}.ts`), changedLines: 22 }).risk).toBe("medium");
  });

  it("never lowers a high floor for paths, and keeps every reason once", () => {
    const floor = riskFloor({ paths: ["package.json", "yarn.lock"], changedLines: 3 }, [scan("high"), scan("high")]);
    expect(floor.risk).toBe("high");
    expect(floor.reasons).toHaveLength(2);
  });
});

describe("securityPassReasons", () => {
  it("runs the pass for sensitive paths or a hard card only", () => {
    expect(securityPassReasons(["src/footer.css"], "medium")).toEqual([]);
    expect(securityPassReasons(["src/footer.css"], null)).toEqual([]);
    expect(securityPassReasons(["lib/auth.ts"], "easy")).toEqual(["Touches authentication or permissions."]);
    expect(securityPassReasons(["src/footer.css"], "hard")).toEqual(["The Planner rated the card hard."]);
  });
});

describe("applyRiskFloor", () => {
  const rated = (risk: (typeof RISK_LEVELS)[number]) => ({ risk, riskReasons: ["Reviewer's reason."] });

  it("raises the Reviewer's rating to the floor, floor's reasons first", () => {
    expect(applyRiskFloor(rated("low"), { risk: "medium", reasons: ["Changes dependencies."] })).toMatchObject({
      risk: "medium",
      riskReasons: ["Changes dependencies.", "Reviewer's reason."],
    });
  });

  it("keeps a higher rating from the Reviewer", () => {
    expect(applyRiskFloor(rated("high"), { risk: "medium", reasons: [] }).risk).toBe("high");
    expect(applyRiskFloor(rated("medium"), { risk: "low", reasons: [] })).toMatchObject({ risk: "medium", riskReasons: ["Reviewer's reason."] });
  });
});

const finding = (id: string, severity: ReviewFinding["severity"]): ReviewFinding => ({
  id,
  category: "correctness",
  severity,
  file: "src/a.ts",
  line: 12,
  evidence: "Returns early.",
  fix: "Handle the empty list.",
});

describe("reviewDecision", () => {
  it("approves with only should and nit findings, whatever the model's verdict", () => {
    expect(reviewDecision({ findings: [finding("R1", "should"), finding("R2", "nit")], priorFindings: [] })).toEqual({ verdict: "approve", blockers: [] });
    expect(reviewDecision({ findings: [], priorFindings: [{ id: "R1", status: "fixed", evidence: "" }, { id: "R2", status: "no_longer_applies", evidence: "" }] }).verdict).toBe(
      "approve"
    );
  });

  it("sends the work back for a blocker", () => {
    const out = reviewDecision({ findings: [finding("R1", "blocker"), finding("R2", "nit")], priorFindings: [] });
    expect(out.verdict).toBe("request_changes");
    expect(out.blockers.map((b) => b.id)).toEqual(["R1"]);
  });

  it("treats an earlier finding that is still not fixed as a blocker under its id", () => {
    const out = reviewDecision({ findings: [], priorFindings: [{ id: "R3", status: "not_fixed", evidence: "src/a.ts:12 still returns early." }] });
    expect(out).toMatchObject({ verdict: "request_changes", blockers: [{ id: "R3", detail: expect.stringContaining("still returns early") }] });
  });
});

describe("finalTestReport", () => {
  const report = (overrides: Partial<TestReport> = {}): TestReport => ({
    verdict: "pass",
    summary: "",
    checks: [],
    criteria: [],
    verify: [{ label: "Tests", passed: true, detail: "ok" }],
    gaps: [],
    ...overrides,
  });

  it("passes a clean report", () => {
    expect(finalTestReport(report(), ["Tests"]).verdict).toBe("pass");
  });

  it("fails on a failed verify command, a failed check or a high gap, whatever the Tester said", () => {
    expect(finalTestReport(report({ verify: [{ label: "Tests", passed: false, detail: "1 failed" }] }), ["Tests"]).verdict).toBe("fail");
    expect(finalTestReport(report({ checks: [{ name: "CI", passed: false, detail: "" }] }), []).verdict).toBe("fail");
    expect(finalTestReport(report({ gaps: [{ severity: "high", detail: "Nothing tests the empty list." }] }), []).verdict).toBe("fail");
    expect(finalTestReport(report({ gaps: [{ severity: "medium", detail: "" }] }), []).verdict).toBe("pass");
  });

  it("fails a verify command the Tester didn't report, matching labels case-insensitively", () => {
    const out = finalTestReport(report(), ["tests", "Lint"]);
    expect(out.verdict).toBe("fail");
    expect(out.checks).toEqual([expect.objectContaining({ name: "Verify: Lint", passed: false })]);
  });
});

describe("merging", () => {
  it("decides per mode and risk", () => {
    const table = Object.fromEntries(MERGE_MODES.map((mode) => [mode, RISK_LEVELS.map((risk) => mergeDecision(mode, risk, { hasVerifyCommands: true }))]));
    expect(table).toEqual({
      manual: ["wait", "wait", "wait"],
      auto_low_risk: ["auto", "wait", "wait"],
      auto: ["auto", "auto", "auto"],
    });
  });

  it("never merges on its own without verify commands", () => {
    for (const mode of MERGE_MODES) {
      for (const risk of RISK_LEVELS) expect(mergeDecision(mode, risk, { hasVerifyCommands: false })).toBe("wait");
    }
  });

  it("reads unknown stored modes as manual", () => {
    expect(parseMergeMode("auto_low_risk")).toBe("auto_low_risk");
    for (const raw of [null, "", "true", "AUTO", 1]) expect(parseMergeMode(raw)).toBe("manual");
  });
});
