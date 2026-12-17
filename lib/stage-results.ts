import type { FunctionTool } from "openai/resources/responses/responses";

import {
  DIFFICULTIES,
  FINDING_CATEGORIES,
  FINDING_SEVERITIES,
  GAP_SEVERITIES,
  PRIOR_FINDING_STATUSES,
  RISK_LEVELS,
  isDifficulty,
  type AgentStage,
  type AnalystBrief,
  type ReviewerReport,
  type TestReport,
  type WorkResult,
} from "@/lib/agent-run-config";

/**
 * Each stage's finish tool (a strict JSON schema: the stage ends when the agent calls it) and how its arguments are
 * read back. Pure: lib/agent-pipeline.ts runs the stages; the rules on the results (reviewDecision, finalTestReport,
 * riskFloor) live in lib/agent-run-config.ts. Arguments are read defensively: hosts that don't enforce strict schemas
 * (OpenRouter) may leave fields out or send unknown values.
 */

type RawAnalysis = {
  decision: "ready" | "needs_info";
  summary: string;
  acceptance_criteria: string[];
  plan: string[];
  relevant_files: string[];
  relevant_references: string[];
  developer_notes: string;
  question: string;
  difficulty: unknown;
  difficulty_reason: unknown;
};
type RawWork = {
  summary: string;
  changed_files: string[];
  pull_request_title: string;
  notes_for_reviewer: string;
  complete: boolean;
  remaining_work: string[];
};
/** Untrusted whatever the schema says: hosts that don't enforce strict schemas (OpenRouter) may leave fields out. */
type RawTest = Record<string, unknown>;
type RawReviewer = Record<string, unknown>;

const strings = { type: "array", items: { type: "string" } };
const nullableLine = { type: ["integer", "null"], description: "Line in the new file, or null." };

const finishTool = (name: string, description: string, properties: Record<string, unknown>): FunctionTool => ({
  type: "function",
  name,
  description,
  strict: true,
  parameters: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
});

const object = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

export const FINISH: Record<AgentStage, FunctionTool> = {
  analysis: finishTool("submit_analysis", "Submit your plan and hand the card on. Ends your stage.", {
    decision: { type: "string", enum: ["ready", "needs_info"], description: "ready: the Builder builds it. needs_info: a human must answer first." },
    summary: { type: "string", description: "The goal in one or two sentences." },
    acceptance_criteria: { ...strings, description: "A checklist: each item one specific, checkable behavior. The Tester maps each to the test that proves it." },
    plan: { ...strings, description: "Ordered implementation steps for the Builder." },
    relevant_files: { ...strings, description: "Repository paths the change touches." },
    relevant_references: {
      ...strings,
      description: "The card's references the Builder must follow, each as \"<name>: what it's for\" (e.g. \"home.png: the layout to build\"). Empty if the card has none or none matter.",
    },
    developer_notes: { type: "string", description: "Extra guidance for the Builder: conventions, pitfalls, edge cases, how to split a card that's too big. Empty if none." },
    question: { type: "string", description: "The specific question a human must answer (needs_info). Empty when ready." },
    difficulty: {
      type: "string",
      enum: [...DIFFICULTIES],
      description: "easy: a small, local change. medium: several files or some design. hard: cross-cutting, risky (auth, data, money, infrastructure) or unclear. It picks the Builder's model.",
    },
    difficulty_reason: { type: "string", description: "Why, in one line." },
  }),
  development: finishTool("submit_work", "Submit your implementation for testing and review. Ends your stage.", {
    summary: { type: "string", description: "What you changed and why, for the pull request." },
    changed_files: strings,
    pull_request_title: { type: "string", description: "Concise pull request title (under 72 characters)." },
    notes_for_reviewer: { type: "string", description: "Anything the Tester and the Reviewer should check closely. Empty if none." },
    complete: {
      type: "boolean",
      description: "true when every acceptance criterion is done. false when you stop short (out of turns, or blocked): you get another round on the same branch.",
    },
    remaining_work: { ...strings, description: "When complete is false: precisely what's left, one item per acceptance criterion or file. Empty when complete." },
  }),
  testing: finishTool("submit_test_report", "Submit your verification report. Ends your stage.", {
    verdict: { type: "string", enum: ["pass", "fail"], description: "fail when a check failed, a verify command failed, or a gap is high." },
    summary: { type: "string", description: "What you verified and the result, in two or three sentences." },
    criteria: {
      type: "array",
      description: "Every acceptance criterion, in order, with what proves it.",
      items: object({
        criterion: { type: "string" },
        evidence: { type: "string", description: "The test, check or preview step that proves it (file and test name, command, page), or \"none\"." },
        proven: { type: "boolean" },
      }),
    },
    verify: {
      type: "array",
      description: "Each of the project's verify commands you ran, by its label. Empty when you couldn't run code.",
      items: object({
        label: { type: "string" },
        passed: { type: "boolean" },
        detail: { type: "string", description: "The outcome line, or the first error when it failed." },
      }),
    },
    gaps: {
      type: "array",
      description: "What isn't proven: untested behavior, missing edge cases, criteria nothing proves. high: a criterion or a likely bug nothing proves; the Builder must close it.",
      items: object({ severity: { type: "string", enum: [...GAP_SEVERITIES] }, detail: { type: "string" } }),
    },
    checks: {
      type: "array",
      description: "Anything else you checked (the preview in the browser, files and scope). Empty if nothing.",
      items: object({ name: { type: "string" }, passed: { type: "boolean" }, detail: { type: "string" } }),
    },
  }),
  review: finishTool("submit_review", "Submit your review and decision. Ends your stage.", {
    prior_findings: {
      type: "array",
      description: "Every finding of your previous review (listed in the task), by its id, with what you read in the code now. Empty on a first review.",
      items: object({
        id: { type: "string" },
        status: { type: "string", enum: [...PRIOR_FINDING_STATUSES] },
        evidence: { type: "string", description: "file:line and what the code does now." },
      }),
    },
    findings: {
      type: "array",
      description: "New findings. Only a blocker sends the work back.",
      items: object({
        id: { type: "string", description: "Short and stable, e.g. R1, R2: a re-review reports on it by this id." },
        category: { type: "string", enum: [...FINDING_CATEGORIES] },
        severity: { type: "string", enum: [...FINDING_SEVERITIES], description: "blocker: must be fixed before merge. should: worth fixing, doesn't block. nit: minor." },
        file: { type: "string" },
        line: nullableLine,
        evidence: { type: "string", description: "What the code does, read in the diff or the file." },
        fix: { type: "string", description: "What the Builder must change." },
      }),
    },
    security: object({
      areas_checked: { ...strings, description: "The security areas you checked against the diff (e.g. authorization, injection, secrets), even when you found nothing." },
      summary: { type: "string" },
    }),
    verdict: { type: "string", enum: ["approve", "request_changes"] },
    risk: { type: "string", enum: [...RISK_LEVELS], description: "Your rating. Code raises it to the minimum in the task; it never lowers it." },
    risk_reasons: { ...strings, description: "Short reasons for the risk rating." },
    summary: { type: "string", description: "For the owner: what changed, your decision and why, in two or three sentences." },
  }),
};

const text = (value: unknown, max = 2000) => (typeof value === "string" ? value.slice(0, max) : "");
const list = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object") : []);
const textList = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "") : []);
const oneOf = <T extends string>(values: readonly T[], value: unknown, fallback: T): T => ((values as readonly unknown[]).includes(value) ? (value as T) : fallback);
const lineOf = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null);

/** The Planner's finish call. A missing or unknown difficulty is medium. */
export const parsePlannerBrief = (raw: RawAnalysis): AnalystBrief => ({
  decision: raw.decision,
  summary: raw.summary,
  acceptanceCriteria: raw.acceptance_criteria,
  plan: raw.plan,
  relevantFiles: raw.relevant_files,
  developerNotes: raw.developer_notes,
  // Hosts that don't enforce strict schemas may leave it out (OpenRouter).
  references: Array.isArray(raw.relevant_references) ? raw.relevant_references : [],
  question: raw.question,
  // A missing or unknown rating is medium: the Builder's configured model.
  difficulty: isDifficulty(raw.difficulty) ? raw.difficulty : "medium",
  difficultyReason: text(raw.difficulty_reason, 300),
});
export const parseWork = (raw: RawWork): WorkResult => ({
  summary: raw.summary,
  changedFiles: raw.changed_files,
  pullRequestTitle: raw.pull_request_title.slice(0, 120),
  notesForReviewer: raw.notes_for_reviewer,
  // Hosts that don't enforce strict schemas may leave these out (OpenRouter): only an explicit false is unfinished.
  complete: raw.complete !== false,
  remaining: Array.isArray(raw.remaining_work) ? raw.remaining_work.filter((item) => typeof item === "string" && item.trim()) : [],
});

/** The Tester's finish call, read defensively. The final verdict is code's (finalTestReport, in recordTestReport). */
export function parseTestReport(raw: RawTest): TestReport {
  return {
    verdict: raw.verdict === "pass" ? "pass" : "fail",
    summary: text(raw.summary),
    checks: list(raw.checks).map((c) => ({ name: text(c.name, 200), passed: c.passed === true, detail: text(c.detail, 1000) })),
    criteria: list(raw.criteria).map((c) => ({ criterion: text(c.criterion, 500), evidence: text(c.evidence, 500) || "none", proven: c.proven === true })),
    verify: list(raw.verify).map((v) => ({ label: text(v.label, 100), passed: v.passed === true, detail: text(v.detail, 1000) })),
    gaps: list(raw.gaps).map((g) => ({ severity: oneOf(GAP_SEVERITIES, g.severity, "medium"), detail: text(g.detail, 1000) })),
  };
}

/**
 * The Reviewer's finish call, read defensively. Its verdict and risk are advice until recordReview applies the rules
 * (reviewDecision, riskFloor).
 */
export function parseReviewerReport(raw: RawReviewer): ReviewerReport {
  const security = raw.security && typeof raw.security === "object" ? (raw.security as Record<string, unknown>) : {};
  return {
    verdict: raw.verdict === "approve" ? "approve" : "request_changes",
    risk: oneOf(RISK_LEVELS, raw.risk, "medium"),
    riskReasons: textList(raw.risk_reasons),
    summary: text(raw.summary),
    priorFindings: list(raw.prior_findings).map((p) => ({
      id: text(p.id, 40),
      status: oneOf(PRIOR_FINDING_STATUSES, p.status, "not_fixed"),
      evidence: text(p.evidence, 1000),
    })),
    findings: list(raw.findings).map((f, index) => ({
      id: text(f.id, 40) || `R${index + 1}`,
      category: oneOf(FINDING_CATEGORIES, f.category, "correctness"),
      // An unknown severity is a should: it neither blocks nor disappears.
      severity: oneOf(FINDING_SEVERITIES, f.severity, "should"),
      file: text(f.file, 300),
      line: lineOf(f.line),
      evidence: text(f.evidence, 1000),
      fix: text(f.fix, 1000),
    })),
    security: { areasChecked: textList(security.areas_checked), summary: text(security.summary) },
  };
}

export type StageResult = {
  analysis: AnalystBrief;
  development: WorkResult;
  testing: TestReport;
  review: ReviewerReport;
};

/** A stage's finish call as its result. */
export function parseResult<S extends AgentStage>(stage: S, raw: unknown): StageResult[S] {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  switch (stage) {
    case "analysis":
      return parsePlannerBrief(raw as RawAnalysis) as StageResult[S];
    case "development":
      return parseWork(raw as RawWork) as StageResult[S];
    case "testing":
      return parseTestReport(record) as StageResult[S];
    case "review":
      return parseReviewerReport(record) as StageResult[S];
  }
  throw new Error(`Unknown stage ${stage satisfies never}`);
}
