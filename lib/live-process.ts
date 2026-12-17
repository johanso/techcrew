import { AGENT_ROLES, formatMicros, type TeamAgentKey } from "@/lib/agent-config";
import {
  AGENT_STAGE,
  PHASE_META,
  RUN_STAGES,
  TOOL_LABEL,
  reviewDecision,
  type AgentStage,
  type AnalystBrief,
  type Difficulty,
  type MergeMode,
  type ReviewerReport,
  type RunStage,
  type TestReport,
} from "@/lib/agent-run-config";
import type { IssueType } from "@/lib/board-config";
import { ciSummary, type CiResult } from "@/lib/ci-gate";

/**
 * The AI Team page's live process: a card in flight as four steps, one per agent (Planner, Builder, Tester, Reviewer);
 * the merge after them is automatic and shows in the run's line. Pure and client-safe: getTeamOverview
 * (lib/agents.ts) loads a LiveRun, liveProcessSteps turns it into what the page shows. Only tool names and targets
 * reach the client, never tool content.
 */

/** One logged tool call. */
export type LiveAction = { tool: string; target: string | null; ok: boolean; at: Date };

/** One agent's stage in the run's current round (analysis: its only round). */
export type LiveStage = {
  turn: number;
  maxTurns: number;
  costMicros: number;
  /** The latest tool calls, oldest first (at most LIVE_ACTIONS). */
  actions: LiveAction[];
  /** How the stage ended; null while it works. */
  end: { ok: boolean; summary: string | null } | null;
};

/** A queued or running run, as getTeamOverview loads it. */
export type LiveRun = {
  runId: number;
  taskId: number;
  key: string;
  title: string;
  type: IssueType;
  status: "queued" | "running";
  /** Null while queued, and for a run still in a retired phase (approval). */
  phase: RunStage | null;
  round: number;
  startedAt: Date;
  costMicros: number;
  branch: string | null;
  pullRequest: number | null;
  brief: AnalystBrief | null;
  difficulty: Difficulty | null;
  testReport: TestReport | null;
  reviewerReport: ReviewerReport | null;
  /** CI on this round's push, once the Builder opened or updated the pull request. */
  ci: CiResult | null;
  stages: Partial<Record<AgentStage, LiveStage>>;
};

export const LIVE_ACTIONS = 3;

/** The steps of the live process: one per agent, in pipeline order (merge is code, not a step). */
export const LIVE_PHASES = RUN_STAGES.filter((phase): phase is Exclude<RunStage, "merge"> => phase !== "merge");
export type LivePhase = (typeof LIVE_PHASES)[number];

export type StepState = "idle" | "pending" | "working" | "done";

export type LiveStepView = {
  phase: LivePhase;
  number: number;
  title: string;
  state: StepState;
  people: { agent: TeamAgentKey; working: boolean }[];
  /** "Planner", "Builder" … */
  who: string;
  /** What the step does (idle), is doing (working) or did (done). */
  text: string;
  /** Latest actions while working, oldest first. `agent` is null: each step has one agent. */
  actions: { agent: TeamAgentKey | null; label: string; target: string | null; ok: boolean; at: Date }[];
  /** "Turn 3 of 12 · $0.01 so far" while working. */
  meta: string | null;
};

const IDLE: Record<LivePhase, string> = {
  analysis: "Turns a card into acceptance criteria and a plan, rates its difficulty, or asks you when something is missing.",
  development: "Builds the plan on its own branch with a model that fits the difficulty, opens a pull request and waits for CI.",
  testing: "Runs your checks on the pushed commit, maps every acceptance criterion to its proof and lists the gaps.",
  review: "Reviews correctness, security and scope, rates the risk and decides; only blockers send the work back.",
};

const MERGE_IDLE: Record<MergeMode, string> = {
  manual: "Then it waits for you to merge it on the Pull Requests page.",
  auto_low_risk: "Then low risk merges itself once CI is green; medium or high waits for you.",
  auto: "Then it merges itself once CI is green.",
};

/** How an agent is named at the start of a sentence. */
const subject = (agent: TeamAgentKey) => `The ${AGENT_ROLES[agent].name}`;

const prLabel = (run: Pick<LiveRun, "pullRequest" | "branch">) =>
  run.pullRequest ? `PR #${run.pullRequest}` : run.branch ? run.branch : "the pull request";

/** What an agent is doing now, from its latest tool call: "reading src/app.ts", "reading the diff of PR #11". */
function doing(stage: AgentStage, last: LiveAction | undefined, run: Pick<LiveRun, "key" | "pullRequest" | "branch">) {
  const target = last?.target;
  switch (last?.tool) {
    case "list_files":
      return target ? `looking through ${target}` : "looking through the repository";
    case "read_file":
      return target ? `reading ${target}` : "reading the code";
    case "search_code":
      return target ? `searching the code for “${target}”` : "searching the code";
    case "write_file":
      return target ? `writing ${target}` : "writing code";
    case "replace_in_file":
      return target ? `editing ${target}` : "editing code";
    case "delete_file":
      return target ? `deleting ${target}` : "deleting a file";
    case "get_diff":
      return `reading the diff of ${prLabel(run)}`;
    case "get_checks":
      return `checking CI on ${prLabel(run)}`;
    case "run_tests":
      return "running the tests";
    case "run_build":
      return "running the build";
    case "run_command":
      return target ? `running ${target}` : "running a check";
    case "browse_preview":
      return target ? `opening ${target} in the preview` : "opening the preview";
    case "search_skill":
      return target ? `searching the skill ${target}` : "searching its skills";
    case "read_skill":
      return target ? `reading the skill guide ${target}` : "reading a skill guide";
  }
  switch (stage) {
    case "analysis":
      return `reading ${run.key} and the repository to plan it`;
    case "development":
      return run.branch ? `working on branch ${run.branch}` : "setting up its branch";
    case "testing":
      return `verifying ${prLabel(run)} against the plan`;
    case "review":
      return `starting on ${prLabel(run)}`;
  }
}

/** "The Builder is editing src/styles.css." for an agent card or a step. */
export function agentDoingSentence(agent: TeamAgentKey, run: LiveRun) {
  const stage = AGENT_STAGE[agent];
  const live = run.stages[stage];
  return `${subject(agent)} is ${doing(stage, live?.actions.at(-1), run)}.`;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** What a finished step produced. */
function doneText(phase: LivePhase, run: LiveRun): string {
  switch (phase) {
    case "analysis":
      if (!run.brief) return "Plan ready.";
      return `Plan ready${run.difficulty ? ` (${run.difficulty})` : ""}: ${run.brief.summary}`;
    case "development":
      return [
        run.pullRequest ? `Pull request #${run.pullRequest} is open${run.branch ? ` on ${run.branch}` : ""}.` : "Work committed.",
        run.ci && run.ci.state !== "waiting" ? ciSummary(run.ci) : "",
      ]
        .filter(Boolean)
        .join(" ");
    case "testing": {
      const report = run.testReport;
      if (!report) return "Verified.";
      const proven = report.criteria?.filter((c) => c.proven).length;
      return [
        report.verdict === "pass" ? "Tests passed" : "Tests failed",
        report.criteria?.length ? `${proven} of ${report.criteria.length} ${report.criteria.length === 1 ? "criterion" : "criteria"} proven` : "",
        report.gaps?.length ? plural(report.gaps.length, "gap") : "",
      ]
        .filter(Boolean)
        .join(" · ")
        .concat(".");
    }
    case "review": {
      const report = run.reviewerReport;
      if (!report) return "Reviewed.";
      const { verdict, blockers } = reviewDecision(report);
      return verdict === "approve" ? `Approved · ${report.risk} risk.` : `Sent back to the Builder: ${plural(blockers.length, "blocker")}.`;
    }
  }
}

function turnMeta(stage: LiveStage | undefined) {
  if (!stage) return null;
  return stage.turn > 0 ? `turn ${stage.turn} of ${stage.maxTurns}` : `up to ${stage.maxTurns} turns`;
}

function workingStep(phase: LivePhase, run: LiveRun): Pick<LiveStepView, "people" | "text" | "actions" | "meta"> {
  const [agent] = PHASE_META[phase].agents;
  if (!agent) return { people: [], text: "", actions: [], meta: null };
  const live = run.stages[AGENT_STAGE[agent]];
  // The Builder finished and the CI gate holds the card until the checks decide.
  if (phase === "development" && live?.end && run.ci?.state === "waiting") {
    return { people: [{ agent, working: false }], text: `Waiting for CI on ${prLabel(run)}.`, actions: [], meta: "No model cost" };
  }
  // The Tester's stage hasn't started: the preview builds first.
  if (phase === "testing" && !live) {
    return { people: [{ agent, working: false }], text: `Getting ${prLabel(run)} ready for the Tester.`, actions: [], meta: "No model cost" };
  }
  const working = !live?.end;
  const actions = (live?.actions ?? [])
    .map((action) => ({ agent: null, label: TOOL_LABEL[action.tool] ?? action.tool, target: action.target, ok: action.ok, at: action.at }))
    .slice(-LIVE_ACTIONS);
  const meta = [turnMeta(live), `${formatMicros(live?.costMicros ?? 0)} so far`].filter(Boolean).join(" · ");
  return {
    people: [{ agent, working }],
    text: working ? agentDoingSentence(agent, run) : `${subject(agent)} finished.`,
    actions,
    meta: meta.charAt(0).toUpperCase() + meta.slice(1),
  };
}

/**
 * The four steps for one run in flight, or every step idle when `run` is null (nothing running). A queued run shows
 * every step up next; a run in the merge phase shows all four done.
 */
export function liveProcessSteps(run: LiveRun | null, mergeMode: MergeMode): LiveStepView[] {
  const current = run?.status === "running" && run.phase ? RUN_STAGES.indexOf(run.phase) : -1;
  return LIVE_PHASES.map((phase, index): LiveStepView => {
    const agents = PHASE_META[phase].agents;
    const state: StepState = !run ? "idle" : index < current ? "done" : index === current ? "working" : "pending";
    const base: LiveStepView = {
      phase,
      number: index + 1,
      title: PHASE_META[phase].label,
      state,
      people: agents.map((agent) => ({ agent, working: false })),
      who: agents.map((agent) => AGENT_ROLES[agent].name).join(" + "),
      text: phase === "review" ? `${IDLE.review} ${MERGE_IDLE[mergeMode]}` : IDLE[phase],
      actions: [],
      meta: null,
    };
    if (!run) return base;
    if (state === "done") return { ...base, text: doneText(phase, run) };
    if (state === "working") return { ...base, ...workingStep(phase, run) };
    return base;
  });
}

/** One line for the card in flight: "Running 2:41 · step 3 of 4 · rework 1", or "· merging" after the review. */
export function liveRunMeta(run: LiveRun, now: Date) {
  if (run.status === "queued") return "Queued for the agents";
  const seconds = Math.max(0, Math.floor((now.getTime() - run.startedAt.getTime()) / 1000));
  const elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  const index = run.phase ? LIVE_PHASES.indexOf(run.phase as LivePhase) : -1;
  const step = run.phase === "merge" ? " · merging" : index >= 0 ? ` · step ${index + 1} of ${LIVE_PHASES.length}` : "";
  return `Running ${elapsed}${step}${run.round > 0 ? ` · rework ${run.round}` : ""}`;
}
