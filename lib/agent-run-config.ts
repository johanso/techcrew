import type { AgentKey, AgentProvider, TeamAgentKey } from "@/lib/agent-config";
import type { BoardColumnId } from "@/lib/board-config";
import type { CiState } from "@/lib/ci-gate";
import type { CliKind, RunWaiting } from "@/lib/cli-agents-config";

/**
 * Agent pipeline vocabulary shared by the server (runtime, persistence) and the client (board, Reports).
 * A run takes a card through five phases: analysis (Planner) → development (Builder, then the CI gate) → testing
 * (Tester) → review (Reviewer) → merge. Each phase has one agent, whose tool loop is its stage: `agent_runs.stage`
 * stores the phase, the agent log (`agent_run_steps.stage`) and conversations the stage.
 *
 * Runs from before the restructure may carry the retired stages (security, approval) in their agent log, and the
 * retired `approval` phase in `agent_runs.stage`: readers show them by name (LOGGED_STAGE_META) and never run them.
 */

export const RUN_STAGES = ["analysis", "development", "testing", "review", "merge"] as const;
/** A pipeline phase. */
export type RunStage = (typeof RUN_STAGES)[number];

export function isRunStage(value: unknown): value is RunStage {
  return typeof value === "string" && (RUN_STAGES as readonly string[]).includes(value);
}

/** Who works each phase and which board column the card sits in meanwhile. */
export const PHASE_META: Record<RunStage, { label: string; verb: string; column: BoardColumnId; agents: TeamAgentKey[] }> = {
  analysis: { label: "Planning", verb: "Planning", column: "analysis", agents: ["analyst"] },
  development: { label: "Development", verb: "Building", column: "in_development", agents: ["developer"] },
  testing: { label: "Testing", verb: "Testing", column: "testing", agents: ["tester"] },
  review: { label: "Review", verb: "Reviewing", column: "in_review", agents: ["reviewer"] },
  merge: { label: "Merge", verb: "Merging", column: "in_review", agents: [] },
};

/** One agent's tool loop in a run. Every agent has exactly one stage. */
export const AGENT_STAGES = ["analysis", "development", "testing", "review"] as const;
export type AgentStage = (typeof AGENT_STAGES)[number];

export function isAgentStage(value: unknown): value is AgentStage {
  return typeof value === "string" && (AGENT_STAGES as readonly string[]).includes(value);
}

export const STAGE_META: Record<AgentStage, { agent: TeamAgentKey; phase: RunStage; label: string; verb: string }> = {
  analysis: { agent: "analyst", phase: "analysis", label: "Planning", verb: "Planning" },
  development: { agent: "developer", phase: "development", label: "Development", verb: "Building" },
  testing: { agent: "tester", phase: "testing", label: "Testing", verb: "Testing" },
  review: { agent: "reviewer", phase: "review", label: "Review", verb: "Reviewing" },
};

/** Stages of the six-agent pipeline that older agent logs still hold. Never run. */
export const RETIRED_STAGES = ["security", "approval"] as const;
/** A stage an agent log row can name: a current one or a retired one. */
export type LoggedStage = AgentStage | (typeof RETIRED_STAGES)[number];

export function isLoggedStage(value: unknown): value is LoggedStage {
  return isAgentStage(value) || (typeof value === "string" && (RETIRED_STAGES as readonly string[]).includes(value));
}

/** Names for every stage an agent log can show; `phase` is null for a retired stage whose phase is gone. */
export const LOGGED_STAGE_META: Record<LoggedStage, { agent: AgentKey; phase: RunStage | null; label: string; verb: string }> = {
  ...STAGE_META,
  security: { agent: "security", phase: null, label: "Security review", verb: "Scanning" },
  approval: { agent: "lead", phase: null, label: "Approval", verb: "Approving" },
};

/** The stage an agent works in. */
export const AGENT_STAGE: Record<TeamAgentKey, AgentStage> = {
  analyst: "analysis",
  developer: "development",
  tester: "testing",
  reviewer: "review",
};

/** Agents still working in `phase`: its agents minus those whose stage already ended (result or stop) this round. */
export function workingAgents(phase: RunStage, endedStages: readonly string[]): TeamAgentKey[] {
  return PHASE_META[phase].agents.filter((agent) => !endedStages.includes(AGENT_STAGE[agent]));
}

/** How the agent log names each tool call ("Read src/app.ts", "Edited README.md" …). */
export const TOOL_LABEL: Record<string, string> = {
  list_files: "Listed",
  read_file: "Read",
  search_code: "Searched",
  write_file: "Wrote",
  replace_in_file: "Edited",
  delete_file: "Deleted",
  get_diff: "Checked the diff",
  get_checks: "Checked CI",
  search_skill: "Searched skill",
  read_skill: "Read skill",
  // search_memory / read_memory: tools of the removed Brain, kept so older agent logs still render.
  search_memory: "Searched memory",
  read_memory: "Read memory",
  list_references: "Listed references",
  read_reference: "Read reference",
  run_tests: "Ran the tests",
  run_build: "Ran the build",
  run_command: "Ran",
  add_dependency: "Added a package",
  merge_default_branch: "Merged the default branch",
  // read_conflict and resolve_conflict: tools before the local worktree, kept for older agent logs.
  read_conflict: "Read a conflict",
  resolve_conflict: "Resolved a conflict",
  finish_merge: "Finished the merge",
  // Not an agent's call: the pipeline starts the PR's preview after the CI gate (lib/sandbox/preview.ts).
  preview: "Preview",
  // Not an agent's call: why a stage took the API key although the owner's plan is switched on (lib/cli-agents-config.ts).
  route: "Route",
  browse_preview: "Opened the preview",
};

export const RUN_STATUSES = [
  "queued",
  "running",
  // Approved and tested; the pull request waits for the user to merge it (manual merge, or not low risk).
  "awaiting_merge",
  "completed",
  // The Planner needs a human answer before work can start.
  "needs_info",
  "failed",
  "cancelled",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export function isRunStatus(value: unknown): value is RunStatus {
  return typeof value === "string" && (RUN_STATUSES as readonly string[]).includes(value);
}

/** Runs still moving on their own. A card with one of these can't be run again. */
export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ["queued", "running"];

export function isActiveRun(status: RunStatus) {
  return ACTIVE_RUN_STATUSES.includes(status);
}

/** Development rounds allowed after the first when CI, the Tester or the Reviewer send the work back. */
export const MAX_REWORK_ROUNDS = 2;

export const MAX_TURNS_MIN = 3;
export const MAX_TURNS_MAX = 100;

/** Longest answer to the Planner's question; it goes into every later agent prompt for the card. */
export const ANSWER_MAX = 2000;

/** Validates an answer to the analyst's question (server action input). */
export function parseAnswer(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return { ok: false, error: "Write an answer for the Planner." };
  if (value.length > ANSWER_MAX) return { ok: false, error: `Keep the answer under ${ANSWER_MAX} characters.` };
  return { ok: true, value };
}

// ── Stage results (stored as jsonb on agent_runs) ──────────────────────────────

export const DIFFICULTIES = ["easy", "medium", "hard"] as const;
/** The Planner's rating of a card: it picks the Builder's model tier and whether the review gets a security pass. */
export type Difficulty = (typeof DIFFICULTIES)[number];

export function isDifficulty(value: unknown): value is Difficulty {
  return typeof value === "string" && (DIFFICULTIES as readonly string[]).includes(value);
}

/** The Planner's result (stored in `agent_runs.brief`; the name predates the Planner). */
export type AnalystBrief = {
  decision: "ready" | "needs_info";
  summary: string;
  /** A checklist: each item specific and checkable (the Tester maps each to its proof). */
  acceptanceCriteria: string[];
  plan: string[];
  relevantFiles: string[];
  /** Extra guidance for the Builder. */
  developerNotes: string;
  /** The card's references the Builder must follow, each with what it's for (absent on briefs before v0.7). */
  references?: string[];
  /** What the Planner needs answered (decision = needs_info). */
  question: string;
  /** Absent on briefs from before the Planner: those runs build on the configured model (medium). */
  difficulty?: Difficulty;
  difficultyReason?: string;
};

/**
 * The six-agent pipeline's Reviewer verdict (`agent_runs.review`). Unused since the restructure: the Reviewer's report
 * is ReviewerReport in `agent_runs.reviewer_report`. Kept for the type of the old column.
 */
export type ReviewReport = {
  verdict: "approve" | "request_changes";
  summary: string;
  findings: { severity: "blocker" | "major" | "minor"; path: string; detail: string }[];
  incomplete?: boolean;
};

/** The retired Security agent's report (`agent_runs.security_report`), kept for the type of the old column. */
export type SecurityReport = {
  verdict: "pass" | "issues";
  summary: string;
  findings: { severity: "critical" | "high" | "medium" | "low"; category: string; path: string; detail: string }[];
  incomplete?: boolean;
};

/** The retired Lead's decision (`agent_runs.approval`), kept for the type of the old column. */
export type LeadDecision = {
  decision: "approve" | "request_changes";
  risk: RiskLevel;
  riskReasons: string[];
  summary: string;
  requiredChanges: { source: string; path: string; detail: string }[];
};

/**
 * The Builder's result (its finish tool, submit_work). `complete: false` with `remaining`: the work stopped short (the
 * Builder said so, or it ran out of turns and the pipeline wrote the result, `outOfTurns`); the Tester and the Reviewer
 * see it. Results from before these fields existed have neither: read `complete === false`, never `!complete`.
 */
export type WorkResult = {
  summary: string;
  changedFiles: string[];
  pullRequestTitle: string;
  notesForReviewer: string;
  complete: boolean;
  remaining: string[];
  outOfTurns?: boolean;
};

export const RISK_LEVELS = ["low", "medium", "high"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export type TestCheck = { name: string; passed: boolean; detail: string };

export const GAP_SEVERITIES = ["high", "medium", "low"] as const;
export type GapSeverity = (typeof GAP_SEVERITIES)[number];

/** One acceptance criterion and what proves it: a test or check by name, or "none" (`proven` false). */
export type CriterionEvidence = { criterion: string; evidence: string; proven: boolean };
/** One of the workspace's verify commands as the Tester ran it on the pushed commit. */
export type VerifyRun = { label: string; passed: boolean; detail: string };
export type TestGap = { severity: GapSeverity; detail: string };

/**
 * The Tester's report. `checks` are the automated pre-checks and anything else it checked (browser, static);
 * `criteria`, `verify` and `gaps` are absent on reports from before the restructure.
 */
export type TestReport = {
  verdict: "pass" | "fail";
  summary: string;
  checks: TestCheck[];
  criteria?: CriterionEvidence[];
  verify?: VerifyRun[];
  gaps?: TestGap[];
};

/**
 * The verdict code gives the Tester's report: a fail, any failed check, any failed or missing verify command
 * (`required`: the workspace's commands, when the Tester could run them) or a high gap is a fail, whatever the Tester
 * said. Returns the report with its final verdict and a check per verify command it never reported.
 */
export function finalTestReport(report: TestReport, required: readonly string[]): TestReport {
  const reported = new Set((report.verify ?? []).map((run) => run.label.trim().toLowerCase()));
  const missing: TestCheck[] = required
    .filter((label) => !reported.has(label.trim().toLowerCase()))
    .map((label) => ({ name: `Verify: ${label}`, passed: false, detail: "The Tester didn't report running this check." }));
  const checks = [...missing, ...report.checks];
  const failed =
    report.verdict === "fail" ||
    checks.some((check) => !check.passed) ||
    (report.verify ?? []).some((run) => !run.passed) ||
    (report.gaps ?? []).some((gap) => gap.severity === "high");
  return { ...report, checks, verdict: failed ? "fail" : "pass" };
}

export const FINDING_CATEGORIES = ["correctness", "security", "scope", "tests"] as const;
export type FindingCategory = (typeof FINDING_CATEGORIES)[number];
export const FINDING_SEVERITIES = ["blocker", "should", "nit"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];
export const PRIOR_FINDING_STATUSES = ["fixed", "not_fixed", "no_longer_applies"] as const;
export type PriorFindingStatus = (typeof PRIOR_FINDING_STATUSES)[number];

export type ReviewFinding = {
  /** Stable across rounds: a re-review reports on it by this id. */
  id: string;
  category: FindingCategory;
  severity: FindingSeverity;
  file: string;
  line: number | null;
  evidence: string;
  fix: string;
};

export type PriorFinding = { id: string; status: PriorFindingStatus; evidence: string };

/**
 * The Reviewer's report (`agent_runs.reviewer_report`): correctness, security, scope and tests in one review. `risk` is
 * final (raised to riskFloor) and `verdict` is the decision code made (reviewDecision), not only what the model said.
 */
export type ReviewerReport = {
  verdict: "approve" | "request_changes";
  risk: RiskLevel;
  riskReasons: string[];
  summary: string;
  priorFindings: PriorFinding[];
  findings: ReviewFinding[];
  security: { areasChecked: string[]; summary: string };
};

/**
 * What sends the work back: a blocker finding, or an earlier finding the Reviewer says is still not fixed (a blocker
 * again, under its original id). `should` and `nit` never do; a request for changes without one is an approval with
 * notes. Pure: the Reviewer's verdict is advice, this is the rule.
 */
export function reviewDecision(report: Pick<ReviewerReport, "findings" | "priorFindings">): {
  verdict: "approve" | "request_changes";
  blockers: { id: string; file: string; line: number | null; detail: string }[];
} {
  const blockers = [
    ...report.priorFindings
      .filter((prior) => prior.status === "not_fixed")
      .map((prior) => ({ id: prior.id, file: "", line: null, detail: `Still not fixed: ${prior.evidence}` })),
    ...report.findings
      .filter((finding) => finding.severity === "blocker")
      .map((finding) => ({ id: finding.id, file: finding.file, line: finding.line, detail: `${finding.evidence} Fix: ${finding.fix}` })),
  ];
  return { verdict: blockers.length ? "request_changes" : "approve", blockers };
}

/** A blocker as one line for the Builder's brief and the PR comment. */
export function blockerLine(blocker: { id: string; file: string; line: number | null; detail: string }) {
  const where = blocker.file ? ` ${blocker.file}${blocker.line ? `:${blocker.line}` : ""}` : "";
  return `[${blocker.id}]${where}: ${blocker.detail}`;
}

/** The security-only pass (lib/security-checklist.ts) that runs before the review of a sensitive or hard change. */
export type SecurityPassFinding = { severity: "critical" | "high"; file: string; line: number | null; issue: string; fix: string };
export type SecurityPass = {
  round: number;
  /** false: it was due but couldn't run (no API key on this computer, or the call failed); `summary` says why. */
  ran: boolean;
  reasons: string[];
  summary: string;
  findings: SecurityPassFinding[];
};

/** Why a run stopped, as data the UI can act on (alongside the `error` text). */
export type RunFailure =
  | { kind: "out_of_credit"; provider: AgentProvider }
  /** The owner's plan ran out and the run couldn't wait or continue on a key (docs/cli-agents-plan.md). */
  | { kind: "plan_limit"; cli: CliKind; resetsAt: string | null }
  /** TechTeam (or its job runner) stopped mid-run; the sweeper ended the run. A rerun continues the branch. */
  | { kind: "interrupted" };

/** What a board card shows about its latest run. */
/** The pull request's verdicts on the card (what the removed Pull Requests page listed): Tests, Review, Risk, the merge gate and the last merge error. */
export type BoardCardPullRequest = {
  number: number;
  url: string;
  gate: string | null;
  testStatus: "pending" | "passed" | "failed";
  reviewStatus: "pending" | "approved" | "changes_requested";
  risk: RiskLevel | null;
  mergeError: string | null;
};

export type BoardCardRun = {
  id: number;
  status: RunStatus;
  stage: RunStage | null;
  error: string | null;
  failure: RunFailure | null;
  /** `gate`: what the merge gate last saw ("Checks passed on current main", "Not verified: …"); null before one ran. */
  pullRequest: BoardCardPullRequest | null;
  /** CI on the current round's push ("waiting" while the gate holds the card in development); null before the PR. */
  ci: CiState | null;
  /** The public URL of the run's preview while it's running (Settings → Sandbox → Previews), else null. */
  preview: string | null;
  /** What the run waits for outside itself (the owner's plan to reset), else null. */
  waiting: RunWaiting | null;
  /** The Planner's rating, once it planned the card. */
  difficulty: Difficulty | null;
};

// ── Risk and merging ───────────────────────────────────────────────────────────

/** What the diff touches, measured on GitHub (not reported by an agent). */
export type DiffFacts = { paths: string[]; changedLines: number };

/** A finding of the deterministic diff scan (lib/diff-scan.ts). */
export type DiffScanFinding = { rule: string; severity: "high" | "medium"; path: string; line: number | null; title: string };

// Paths whose changes deserve the owner's eyes whatever the agents say.
const SENSITIVE_PATHS: { pattern: RegExp; reason: string }[] = [
  {
    pattern: /(^|\/)(package(-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|requirements[^/]*\.txt|pipfile(\.lock)?|pyproject\.toml|poetry\.lock|go\.(mod|sum)|cargo\.(toml|lock)|gemfile(\.lock)?|composer\.(json|lock)|pom\.xml|build\.gradle(\.kts)?)$/i,
    reason: "Changes dependencies.",
  },
  { pattern: /(^|\/)(migrations?|drizzle)\/|\.sql$|(^|\/)schema\.prisma$/i, reason: "Changes the database schema or data." },
  // Whole words in a path ("lib/auth.ts", "(auth)/", "session-cache.ts"), not "author-card.css".
  {
    pattern: /(^|[/._()-])(auth|oauth|login|logout|session|sessions|permissions?|passwords?|tokens?|crypto)([/._()-]|$)/i,
    reason: "Touches authentication or permissions.",
  },
  { pattern: /(^|\/)(\.github\/|\.gitlab-ci|dockerfile|docker-compose|[^/]*\.tf$)/i, reason: "Changes CI or infrastructure." },
];

/** Why these paths are sensitive (one reason per kind of path), or nothing. */
export function sensitivePathReasons(paths: readonly string[]): string[] {
  return SENSITIVE_PATHS.filter(({ pattern }) => paths.some((path) => pattern.test(path))).map(({ reason }) => reason);
}

/** Whether the review starts with a security-only pass: the diff touches a sensitive path, or the card is hard. */
export function securityPassReasons(paths: readonly string[], difficulty: Difficulty | null): string[] {
  const reasons = sensitivePathReasons(paths);
  return difficulty === "hard" ? [...reasons, "The Planner rated the card hard."] : reasons;
}

const BIG_CHANGE_FILES = 10;
const BIG_CHANGE_LINES = 400;

/**
 * The lowest risk a change can have, from facts no model can talk away: what the diff touches and how big it is, what
 * the deterministic diff scan found and what the security pass reported. The Reviewer may rate higher, never lower.
 */
export function riskFloor(
  diff: DiffFacts | null,
  scan: readonly DiffScanFinding[] = [],
  securityPass: SecurityPass | null = null
): { risk: RiskLevel; reasons: string[] } {
  const reasons: string[] = [];
  let risk: RiskLevel = "low";
  const raise = (to: RiskLevel, reason: string) => {
    if (RISK_LEVELS.indexOf(to) > RISK_LEVELS.indexOf(risk)) risk = to;
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  if (scan.some((f) => f.severity === "high")) raise("high", "The diff scan found a likely secret or a dangerous pattern.");
  else if (scan.length) raise("medium", "The diff scan found a risky pattern.");
  if (securityPass?.findings.length) raise("high", "The security pass reported an exploitable issue.");
  else if (securityPass && !securityPass.ran) raise("medium", "The security pass couldn't run.");

  if (diff) {
    for (const reason of sensitivePathReasons(diff.paths)) raise("medium", reason);
    if (diff.paths.length > BIG_CHANGE_FILES || diff.changedLines > BIG_CHANGE_LINES) {
      raise("medium", `Large change: ${diff.paths.length} files, ${diff.changedLines} lines.`);
    }
  }
  return { risk, reasons };
}

/** A rating raised to the floor (reasons merged, the floor's first when it raised it). Never lowers. */
export function applyRiskFloor<T extends { risk: RiskLevel; riskReasons: string[] }>(rated: T, floor: { risk: RiskLevel; reasons: string[] }): T {
  const higher = RISK_LEVELS.indexOf(floor.risk) > RISK_LEVELS.indexOf(rated.risk);
  const reasons = higher ? [...floor.reasons, ...rated.riskReasons] : [...rated.riskReasons, ...floor.reasons];
  return { ...rated, risk: higher ? floor.risk : rated.risk, riskReasons: [...new Set(reasons)] };
}

/** What sent a round back to the Builder (`agent_runs.rework_causes`, one per round; Metrics counts them). */
export const REWORK_CAUSES = ["ci", "tests", "review"] as const;
export type ReworkCause = (typeof REWORK_CAUSES)[number];

/** Settings → Agents → Merging. Stored as text in `workspaces.agent_merge_mode`. */
export const MERGE_MODES = ["manual", "auto_low_risk", "auto"] as const;
export type MergeMode = (typeof MERGE_MODES)[number];

export function isMergeMode(value: unknown): value is MergeMode {
  return typeof value === "string" && (MERGE_MODES as readonly string[]).includes(value);
}

/** A stored merge mode; anything unknown merges manually (the safe choice). */
export function parseMergeMode(value: unknown): MergeMode {
  return isMergeMode(value) ? value : "manual";
}

/**
 * Whether a tested, approved pull request merges on its own or waits for the owner. Automatic modes also need the
 * workspace to have verify commands (Settings → Checks): nothing may merge on its own with nothing run to check it.
 */
export function mergeDecision(mode: MergeMode, risk: RiskLevel, options: { hasVerifyCommands: boolean }): "auto" | "wait" {
  if (!options.hasVerifyCommands) return "wait";
  if (mode === "auto") return "auto";
  if (mode === "auto_low_risk" && risk === "low") return "auto";
  return "wait";
}
