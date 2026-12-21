import { describe, expect, it } from "vitest";

import { AGENT_STAGES } from "@/lib/agent-run-config";
import { FINISH, parsePlannerBrief, parseResult, parseReviewerReport, parseTestReport } from "@/lib/stage-results";

describe("finish tools", () => {
  it("has one strict finish tool per stage, every field required", () => {
    expect(Object.keys(FINISH)).toEqual([...AGENT_STAGES]);
    expect(AGENT_STAGES.map((stage) => FINISH[stage].name)).toEqual(["submit_analysis", "submit_work", "submit_test_report", "submit_review"]);
    for (const stage of AGENT_STAGES) {
      const params = FINISH[stage].parameters as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
      expect(FINISH[stage].strict, stage).toBe(true);
      expect(params.required, stage).toEqual(Object.keys(params.properties));
      expect(params.additionalProperties, stage).toBe(false);
    }
  });

  it("asks the Planner for a difficulty and the Reviewer for every section", () => {
    const planner = FINISH.analysis.parameters as { required: string[] };
    expect(planner.required).toEqual(expect.arrayContaining(["difficulty", "difficulty_reason", "acceptance_criteria"]));
    const reviewer = FINISH.review.parameters as { required: string[] };
    expect(reviewer.required).toEqual(expect.arrayContaining(["prior_findings", "findings", "security", "verdict", "risk"]));
  });
});

const brief = {
  decision: "ready" as const,
  summary: "s",
  acceptance_criteria: ["a"],
  plan: [],
  relevant_files: [],
  relevant_references: [],
  developer_notes: "",
  question: "",
};

describe("parsePlannerBrief", () => {
  it("reads the difficulty and its reason", () => {
    expect(parsePlannerBrief({ ...brief, difficulty: "hard", difficulty_reason: "Touches auth." })).toMatchObject({ difficulty: "hard", difficultyReason: "Touches auth." });
  });

  it("makes a missing or unknown difficulty medium", () => {
    expect(parsePlannerBrief({ ...brief, difficulty: undefined, difficulty_reason: undefined })).toMatchObject({ difficulty: "medium", difficultyReason: "" });
    expect(parsePlannerBrief({ ...brief, difficulty: "trivial", difficulty_reason: 3 }).difficulty).toBe("medium");
  });
});

describe("parseTestReport", () => {
  it("reads criteria, verify runs and gaps, and a missing verdict as a fail", () => {
    const out = parseTestReport({
      summary: "ok",
      criteria: [{ criterion: "c", evidence: "", proven: true }],
      verify: [{ label: "Tests", passed: true, detail: "" }],
      gaps: [{ severity: "urgent", detail: "d" }],
      checks: null,
    });
    expect(out).toEqual({
      verdict: "fail",
      summary: "ok",
      checks: [],
      criteria: [{ criterion: "c", evidence: "none", proven: true }],
      verify: [{ label: "Tests", passed: true, detail: "" }],
      gaps: [{ severity: "medium", detail: "d" }],
    });
  });
});

describe("parseReviewerReport", () => {
  it("reads every section", () => {
    const out = parseReviewerReport({
      prior_findings: [{ id: "R1", status: "fixed", evidence: "a.ts:3" }],
      findings: [{ id: "R2", category: "security", severity: "blocker", file: "a.ts", line: 9, evidence: "e", fix: "f" }],
      security: { areas_checked: ["authorization"], summary: "Checked." },
      verdict: "request_changes",
      risk: "high",
      risk_reasons: ["Auth."],
      summary: "One blocker.",
    });
    expect(out).toEqual({
      verdict: "request_changes",
      risk: "high",
      riskReasons: ["Auth."],
      summary: "One blocker.",
      priorFindings: [{ id: "R1", status: "fixed", evidence: "a.ts:3" }],
      findings: [{ id: "R2", category: "security", severity: "blocker", file: "a.ts", line: 9, evidence: "e", fix: "f" }],
      security: { areasChecked: ["authorization"], summary: "Checked." },
    });
  });

  it("reads missing or unknown values safely: unknown severities don't block, unknown prior statuses do", () => {
    const out = parseReviewerReport({ findings: [{ severity: "critical", line: "x" }], prior_findings: [{ id: "R1", status: "maybe" }] });
    expect(out.verdict).toBe("request_changes");
    expect(out.risk).toBe("medium");
    expect(out.findings).toEqual([{ id: "R1", category: "correctness", severity: "should", file: "", line: null, evidence: "", fix: "" }]);
    expect(out.priorFindings[0]!.status).toBe("not_fixed");
    expect(out.security).toEqual({ areasChecked: [], summary: "" });
  });

  it("is what parseResult returns for the review stage", () => {
    expect(parseResult("review", { verdict: "approve" }).verdict).toBe("approve");
    expect(parseResult("testing", { verdict: "pass" }).verdict).toBe("pass");
  });
});
