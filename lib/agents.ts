import "server-only";

import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";

import { agentActivity, agentRunSteps, agentRuns, agents, db, pullRequests, tasks, workspaces, type AgentRow, type Workspace } from "@/db";
import {
  AGENT_KEYS,
  AGENT_ROLES,
  PROVIDER_IDS,
  PROVIDERS,
  DESCRIPTION_MAX,
  INSTRUCTIONS_MAX,
  INSTRUCTIONS_MIN,
  isAgentKey,
  agentModel,
  agentModelFor,
  defaultProvider,
  roleDefaultModel,
  staleDefaultDescription,
  type Agent,
  type AgentKey,
  type AgentModelId,
  type AgentProvider,
  type AgentTone,
  type ProviderStatus,
} from "@/lib/agent-config";
import {
  ACTIVE_RUN_STATUSES,
  AGENT_STAGE,
  MAX_TURNS_MAX,
  MAX_TURNS_MIN,
  STAGE_META,
  isAgentStage,
  isDifficulty,
  isRunStage,
  parseMergeMode,
  workingAgents,
} from "@/lib/agent-run-config";
import { getEndedStages, getWorkingAgents } from "@/lib/agent-runs";
import { getAIKeys, keyStatus } from "@/lib/ai-keys";
import { ensureBuiltinSkills, getEnabledSkillIds } from "@/lib/agent-skills";
import { agentDoingSentence, type LiveAction } from "@/lib/agent-doing";
import { ISSUE_TYPES, type IssueType } from "@/lib/board-config";
import { ciForRound } from "@/lib/ci-gate";
import { LIVE_ACTIONS, type LiveRun, type LiveStage } from "@/lib/live-process";
import { monthCapRefusal } from "@/lib/spend-caps";
import { getModelCatalog } from "@/lib/model-catalog";
import { catalogLabel, findModel, isModelId, modelProvider, type ModelCatalog } from "@/lib/model-catalog-config";

/**
 * AI agents of a workspace: the six roles from lib/agent-config.ts, persisted in `agents` and created on first use.
 * Every function takes a workspace the caller has already authorized and scopes its queries to it.
 */

export type { Agent, AgentTone };
export type AgentId = AgentKey;

/** The agent that picks up a card when it is run from the board. */
export const RUN_AGENT_ID: AgentKey = "analyst";

/** Identity for an assignee id stored on a card (name, role, tone are fixed per role). */
export function getAgent(id: string | null): Agent | null {
  if (!isAgentKey(id)) return null;
  const { defaults: _defaults, ...agent } = AGENT_ROLES[id];
  return agent;
}

/** Short uppercase prefix for task keys, e.g. "Acme Platform" → "ACM". */
export function taskKeyPrefix(workspaceName: string) {
  return workspaceName.replace(/[^a-z]/gi, "").slice(0, 3).toUpperCase() || "TSK";
}

// ── Activity ───────────────────────────────────────────────────────────────────

export const AGENT_ACTIVITY_KINDS = [
  "joined",
  "configured",
  "paused",
  "resumed",
  "generated",
  "scan",
  "task_assigned",
  // One pipeline stage on a card; its cost grows turn by turn while the agent works.
  "task_run",
  "pull_request",
  "issue_filed",
  // Only in older rows: the removed Brain's librarian run. Never written now; kept so those rows still render and count.
  "memory",
] as const;
export type AgentActivityKind = (typeof AGENT_ACTIVITY_KINDS)[number];

/** How spend is grouped in the configure dialog. */
export type SpendCategory = "tasks" | "configuration" | "scans" | "memory";
const SPEND_CATEGORY: Partial<Record<AgentActivityKind, SpendCategory>> = {
  task_run: "tasks",
  generated: "configuration",
  scan: "scans",
  memory: "memory",
};

export async function logAgentActivity(values: {
  workspaceId: number;
  agentId: number;
  kind: AgentActivityKind;
  title: string;
  detail?: string | null;
  costMicros?: number;
  taskId?: number | null;
  /** The app's clock, where the time is shown: the column's default writes the database's local time. */
  createdAt?: Date;
}) {
  const [row] = await db
    .insert(agentActivity)
    .values({ ...values, costMicros: values.costMicros ?? 0 })
    .returning({ id: agentActivity.id });
  return row!.id;
}

/** Starts a stage's activity row; the pipeline adds cost to it each turn and rewrites the title when done. */
export async function startAgentActivity(values: { workspaceId: number; agentId: number; title: string; detail?: string | null; taskId: number }) {
  const [row] = await db
    .insert(agentActivity)
    .values({ ...values, kind: "task_run" })
    .returning({ id: agentActivity.id });
  return row!.id;
}

export async function addActivityCost(activityId: number, costMicros: number) {
  if (costMicros <= 0) return;
  await db
    .update(agentActivity)
    .set({ costMicros: sql`${agentActivity.costMicros} + ${costMicros}` })
    .where(eq(agentActivity.id, activityId));
}

/**
 * A plan chunk's usage on the stage's activity row: tokens, and the CLI's API-equivalent cost as a reference. Never
 * cost_micros: plan usage isn't spend and never counts toward a spending limit.
 */
export async function addActivityPlanUsage(activityId: number, usage: { tokens: number; equivalentMicros: number }) {
  await db
    .update(agentActivity)
    .set({
      billing: "plan",
      tokens: sql`${agentActivity.tokens} + ${Math.max(0, Math.round(usage.tokens))}`,
      equivalentMicros: sql`${agentActivity.equivalentMicros} + ${Math.max(0, Math.round(usage.equivalentMicros))}`,
    })
    .where(eq(agentActivity.id, activityId));
}

export async function updateAgentActivity(activityId: number, values: { title: string; detail?: string | null }) {
  await db.update(agentActivity).set(values).where(eq(agentActivity.id, activityId));
}

/** Turns per stage: the configured value, else the role default. */
export function agentMaxTurns(row: Pick<AgentRow, "key" | "maxTurns">) {
  return row.maxTurns ?? (isAgentKey(row.key) ? AGENT_ROLES[row.key].defaults.maxTurns : 20);
}

// ── Defaults ───────────────────────────────────────────────────────────────────

/**
 * Creates any of the default agents this workspace doesn't have yet, then the built-in skills with their default
 * assignments (ensureBuiltinSkills). Safe to call on every request: concurrent calls can't duplicate thanks to
 * (workspace_id, key).
 */
export async function ensureDefaultAgents(workspaceId: number) {
  const existing = await db.select({ key: agents.key, description: agents.description }).from(agents).where(eq(agents.workspaceId, workspaceId));
  // Rows still on an old default description move to the current one; the match is exact, so an edit is never overwritten.
  for (const row of existing) {
    if (!isAgentKey(row.key)) continue;
    const fresh = staleDefaultDescription(row.key, row.description);
    if (fresh) {
      await db
        .update(agents)
        .set({ description: fresh, updatedAt: new Date() })
        .where(and(eq(agents.workspaceId, workspaceId), eq(agents.key, row.key), eq(agents.description, row.description)));
    }
  }
  const missing = AGENT_KEYS.filter((key) => !existing.some((row) => row.key === key));
  if (!missing.length) return ensureBuiltinSkills(workspaceId);
  // Each agent can later move to any company on the AI Team page; they start on one that has a key.
  const provider = defaultProvider(keyStatus(await getAIKeys(workspaceId)));
  const catalog = await getModelCatalog();

  const now = new Date();
  const inserted = await db
    .insert(agents)
    .values(
      missing.map((key) => {
        const { defaults } = AGENT_ROLES[key];
        const model = roleDefaultModel(catalog, key, provider);
        return {
          workspaceId,
          key,
          description: defaults.description,
          instructions: defaults.instructions,
          model,
          providerModels: { [provider]: model },
          // Unused since the restructure, but the column is NOT NULL until a later migration drops it.
          monthlyBudgetCents: LEGACY_BUDGET_CENTS,
          maxTurns: defaults.maxTurns,
        };
      })
    )
    .onConflictDoNothing({ target: [agents.workspaceId, agents.key] })
    .returning();

  if (inserted.length) {
    await db.insert(agentActivity).values(
      inserted.map((row) => ({
        workspaceId,
        agentId: row.id,
        kind: "joined",
        title: "Joined the team",
        detail: "Created with the default configuration.",
        createdAt: now,
      }))
    );
  }
  // New agents get their role's built-in skills.
  await ensureBuiltinSkills(workspaceId, true);
}

export async function getAgentRow(workspaceId: number, key: AgentKey) {
  const [row] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.workspaceId, workspaceId), eq(agents.key, key)));
  return row ?? null;
}

const MICROS_PER_CENT = 10_000;
/** What the unused `agents.monthly_budget_cents` column (NOT NULL until it is dropped) is filled with. */
const LEGACY_BUDGET_CENTS = 5000;

// ── Month window ───────────────────────────────────────────────────────────────

/** Calendar month in UTC: spend and the monthly cap reset on the 1st. */
function monthWindow(now = new Date()) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { start, end };
}

/** The workspace's API spend this UTC calendar month, every agent together (plan stages add nothing). */
export async function workspaceMonthSpendMicros(workspaceId: number) {
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${agentActivity.costMicros}), 0)::float8` })
    .from(agentActivity)
    .where(and(eq(agentActivity.workspaceId, workspaceId), gte(agentActivity.createdAt, monthWindow().start)));
  return Number(row?.total ?? 0);
}

export type AccountSpend = {
  /** First day of the month (UTC), ISO. */
  monthStart: string;
  totalMicros: number;
  /** Every workspace the user owns, biggest spend first (zero included). */
  byWorkspace: { id: number; name: string; micros: number }[];
  /** Per agent role across all workspaces, biggest first. */
  byAgent: { key: AgentKey; micros: number }[];
  /** Stages that ran on the owner's plans (local CLIs): usage, not spend. */
  plan: { stages: number; tokens: number; equivalentMicros: number };
};

/** Settings → Your account: this month's model spend across every workspace the user owns. */
export async function getAccountSpend(userId: number): Promise<AccountSpend> {
  const { start } = monthWindow();
  const [owned, rows, [plan]] = await Promise.all([
    db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces).where(eq(workspaces.ownerId, userId)),
    db
      .select({
        workspaceId: agentActivity.workspaceId,
        key: agents.key,
        // float8: a sum over many projects can pass int's $2,147.
        micros: sql<number>`coalesce(sum(${agentActivity.costMicros}), 0)::float8`,
      })
      .from(agentActivity)
      .innerJoin(workspaces, eq(workspaces.id, agentActivity.workspaceId))
      .innerJoin(agents, eq(agents.id, agentActivity.agentId))
      .where(and(eq(workspaces.ownerId, userId), gte(agentActivity.createdAt, start)))
      .groupBy(agentActivity.workspaceId, agents.key),
    db
      .select({
        stages: sql<number>`count(*)::int`,
        tokens: sql<number>`coalesce(sum(${agentActivity.tokens}), 0)::float8`,
        equivalentMicros: sql<number>`coalesce(sum(${agentActivity.equivalentMicros}), 0)::float8`,
      })
      .from(agentActivity)
      .innerJoin(workspaces, eq(workspaces.id, agentActivity.workspaceId))
      .where(and(eq(workspaces.ownerId, userId), eq(agentActivity.billing, "plan"), gte(agentActivity.createdAt, start))),
  ]);
  const sum = (filter: (row: (typeof rows)[number]) => boolean) => rows.filter(filter).reduce((total, row) => total + Number(row.micros), 0);
  return {
    monthStart: start.toISOString(),
    totalMicros: sum(() => true),
    byWorkspace: owned.map((w) => ({ ...w, micros: sum((row) => row.workspaceId === w.id) })).sort((a, b) => b.micros - a.micros),
    byAgent: AGENT_KEYS.map((key) => ({ key, micros: sum((row) => row.key === key) }))
      .filter((row) => row.micros > 0)
      .sort((a, b) => b.micros - a.micros),
    plan: { stages: plan?.stages ?? 0, tokens: Number(plan?.tokens ?? 0), equivalentMicros: Number(plan?.equivalentMicros ?? 0) },
  };
}

// ── Page data ──────────────────────────────────────────────────────────────────

export type AgentStatus = "ready" | "working" | "paused";

export type AgentActivityView = {
  id: number;
  kind: AgentActivityKind;
  title: string;
  detail: string | null;
  costMicros: number;
  at: string;
};

export type AgentView = Agent & {
  description: string;
  instructions: string;
  model: AgentModelId;
  /** The model's name (the catalog's label, else its id). */
  modelLabel: string;
  /** Whether the catalog still offers the model; false: an older model the agent keeps until it's changed. */
  modelCurrent: boolean;
  /** Ids of the library skills switched on for this agent (agent_skill_assignments). */
  skillIds: number[];
  maxTurns: number;
  enabled: boolean;
  status: AgentStatus;
  /** Cards assigned to this agent that aren't Done. */
  openTasks: number;
  spend: {
    monthMicros: number;
    byCategory: Record<SpendCategory, number>;
    /** Linear projection of this month's spend to month end. */
    projectedMicros: number;
    resetsAt: string;
  };
  activity: AgentActivityView[];
};

export type AgentTeamStats = {
  total: number;
  active: number;
  working: number;
  monthSpendMicros: number;
  /** The workspace's monthly cap in cents, null = none. */
  monthlyCapCents: number | null;
};

const ACTIVITY_PER_AGENT = 50;

/**
 * Everything the AI Team page shows. Creates the default agents on first visit.
 */
export async function getAgentTeam(
  workspace: Pick<Workspace, "id" | "monthlyCostCapCents">
): Promise<{ agents: AgentView[]; stats: AgentTeamStats }> {
  await ensureDefaultAgents(workspace.id);
  const { start, end } = monthWindow();
  const catalog = await getModelCatalog();

  const [rows, spendRows, taskRows, activityRows, working, skillIds] = await Promise.all([
    db.select().from(agents).where(eq(agents.workspaceId, workspace.id)),
    db
      .select({
        agentId: agentActivity.agentId,
        kind: agentActivity.kind,
        total: sql<number>`sum(${agentActivity.costMicros})::int`,
      })
      .from(agentActivity)
      .where(and(eq(agentActivity.workspaceId, workspace.id), gte(agentActivity.createdAt, start)))
      .groupBy(agentActivity.agentId, agentActivity.kind),
    db
      .select({ key: tasks.assigneeAgentId, count: sql<number>`count(*)::int` })
      .from(tasks)
      .where(
        and(eq(tasks.workspaceId, workspace.id), isNull(tasks.removedAt), isNotNull(tasks.assigneeAgentId), ne(tasks.status, "done"))
      )
      .groupBy(tasks.assigneeAgentId),
    db
      .select()
      .from(agentActivity)
      .where(eq(agentActivity.workspaceId, workspace.id))
      .orderBy(desc(agentActivity.createdAt), desc(agentActivity.id))
      .limit(ACTIVITY_PER_AGENT * AGENT_KEYS.length),
    getWorkingAgents(workspace.id),
    getEnabledSkillIds(workspace.id),
  ]);

  const now = Date.now();
  const elapsedDays = Math.max(1, (now - start.getTime()) / 86_400_000);
  const monthDays = (end.getTime() - start.getTime()) / 86_400_000;

  const views = AGENT_KEYS.flatMap((key): AgentView[] => {
    const row = rows.find((r) => r.key === key);
    if (!row) return [];
    const byCategory: Record<SpendCategory, number> = { tasks: 0, configuration: 0, scans: 0, memory: 0 };
    let monthMicros = 0;
    for (const s of spendRows.filter((s) => s.agentId === row.id)) {
      monthMicros += s.total;
      const category = SPEND_CATEGORY[s.kind as AgentActivityKind];
      if (category) byCategory[category] += s.total;
    }
    const openTasks = taskRows.find((t) => t.key === key)?.count ?? 0;

    return [
      {
        ...getAgent(key)!,
        description: row.description,
        instructions: row.instructions,
        model: activeAgentModel(row),
        modelLabel: catalogLabel(catalog, activeAgentModel(row)),
        modelCurrent: Boolean(findModel(catalog, activeAgentModel(row))?.current),
        skillIds: skillIds.get(key) ?? [],
        maxTurns: agentMaxTurns(row),
        enabled: row.enabled,
        status: !row.enabled ? "paused" : working.has(key) ? "working" : "ready",
        openTasks,
        spend: {
          monthMicros,
          byCategory,
          projectedMicros: Math.round((monthMicros / elapsedDays) * monthDays),
          resetsAt: end.toISOString(),
        },
        activity: activityRows
          .filter((a) => a.agentId === row.id)
          .slice(0, ACTIVITY_PER_AGENT)
          .map((a) => ({
            id: a.id,
            kind: a.kind as AgentActivityKind,
            title: a.title,
            detail: a.detail,
            costMicros: a.costMicros,
            at: a.createdAt.toISOString(),
          })),
      },
    ];
  });

  return {
    agents: views,
    stats: {
      total: views.length,
      active: views.filter((v) => v.enabled).length,
      working: views.filter((v) => v.status === "working").length,
      monthSpendMicros: views.reduce((sum, v) => sum + v.spend.monthMicros, 0),
      monthlyCapCents: workspace.monthlyCostCapCents,
    },
  };
}

/** One agent as the AI Team page shows it live. */
export type TeamMember = Agent & {
  status: AgentStatus;
  /** What it is doing right now, e.g. "Reviewing ACM-142" (a running run at its stage, until its stage ends). */
  currentTask: string | null;
  /** The card behind `currentTask`, with when its run started. */
  task: { key: string; title: string; startedAt: Date } | null;
  /** What it is doing on that card, from its latest tool call: "The Developer is editing src/app.ts." */
  doing: string | null;
  /** Latest work on a card (assigned, stage, pull request, issue filed); setup events don't count. */
  lastAction: { title: string; at: Date } | null;
  /** Label of the active model, e.g. "Claude Sonnet 5.5". */
  model: string;
  monthSpendMicros: number;
};

const WORK_KINDS: AgentActivityKind[] = ["task_assigned", "task_run", "pull_request", "issue_filed"];

/**
 * Queued and running runs of the workspace with what each agent of the current round did, for the live process.
 * Read-only. Steps carry tool names and targets only (agent_run_steps never stores content).
 */
async function getLiveRuns(workspace: Pick<Workspace, "id" | "name">, rows: AgentRow[]): Promise<LiveRun[]> {
  const runs = await db
    .select({ run: agentRuns, number: tasks.number, title: tasks.title, type: tasks.type, pr: pullRequests.number })
    .from(agentRuns)
    .innerJoin(tasks, eq(tasks.id, agentRuns.taskId))
    .leftJoin(pullRequests, eq(pullRequests.runId, agentRuns.id))
    .where(and(eq(agentRuns.workspaceId, workspace.id), inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES])))
    .orderBy(asc(agentRuns.startedAt));
  if (!runs.length) return [];

  const ids = runs.map(({ run }) => run.id);
  const [steps, activity] = await Promise.all([
    db
      .select({
        runId: agentRunSteps.runId,
        stage: agentRunSteps.stage,
        round: agentRunSteps.round,
        turn: agentRunSteps.turn,
        tool: agentRunSteps.tool,
        target: agentRunSteps.target,
        ok: agentRunSteps.ok,
        summary: agentRunSteps.summary,
        costMicros: agentRunSteps.costMicros,
        at: agentRunSteps.createdAt,
      })
      .from(agentRunSteps)
      .where(inArray(agentRunSteps.runId, ids))
      .orderBy(asc(agentRunSteps.createdAt), asc(agentRunSteps.turn), asc(agentRunSteps.seq)),
    // A working stage's spend so far lives on its open task_run activity row (the result row comes at the end).
    db
      .select({ agentId: agentActivity.agentId, taskId: agentActivity.taskId, costMicros: agentActivity.costMicros, at: agentActivity.createdAt })
      .from(agentActivity)
      .where(and(eq(agentActivity.workspaceId, workspace.id), eq(agentActivity.kind, "task_run"), inArray(agentActivity.taskId, runs.map(({ run }) => run.taskId))))
      .orderBy(desc(agentActivity.createdAt), desc(agentActivity.id)),
  ]);

  const prefix = taskKeyPrefix(workspace.name);
  return runs.map(({ run, number, title, type, pr }): LiveRun => {
    const stages: LiveRun["stages"] = {};
    for (const step of steps) {
      // Analysis runs once (round 0); every other stage is shown for the current rework round.
      if (step.runId !== run.id || !isAgentStage(step.stage)) continue;
      if (step.stage !== "analysis" && step.round !== run.reworkRounds) continue;
      const agent = STAGE_META[step.stage].agent;
      const row = rows.find((r) => r.key === agent);
      const live: LiveStage = (stages[step.stage] ??= {
        turn: 0,
        maxTurns: row ? agentMaxTurns(row) : AGENT_ROLES[agent].defaults.maxTurns,
        costMicros: 0,
        actions: [],
        end: null,
      });
      live.turn = Math.max(live.turn, step.turn);
      if (step.tool === "result" || step.tool === "stopped") {
        live.end = { ok: step.tool === "result", summary: step.summary };
        live.costMicros = step.costMicros;
      } else {
        live.actions = [...live.actions, { tool: step.tool, target: step.target, ok: step.ok, at: step.at }].slice(-LIVE_ACTIONS);
      }
    }
    for (const [stage, live] of Object.entries(stages) as [keyof typeof stages, LiveStage][]) {
      if (live.end) continue;
      const row = rows.find((r) => r.key === STAGE_META[stage].agent);
      const open = row && activity.find((a) => a.agentId === row.id && a.taskId === run.taskId && a.at >= run.startedAt);
      live.costMicros = open?.costMicros ?? 0;
    }
    return {
      runId: run.id,
      taskId: run.taskId,
      key: `${prefix}-${number}`,
      title,
      type: (ISSUE_TYPES as readonly string[]).includes(type) ? (type as IssueType) : "issue",
      status: run.status === "queued" ? "queued" : "running",
      phase: isRunStage(run.stage) ? run.stage : null,
      round: run.reworkRounds,
      startedAt: run.startedAt,
      ci: ciForRound(run.ci, run.reworkRounds),
      costMicros: run.costMicros,
      branch: run.branch,
      pullRequest: pr ?? null,
      brief: run.brief ?? null,
      difficulty: isDifficulty(run.difficulty) ? run.difficulty : null,
      testReport: run.testReport ?? null,
      reviewerReport: run.reviewerReport ?? null,
      stages,
    };
  });
}

/**
 * The latest tool call of each stage in the runs' current round, keyed `<runId>:<stage>` (analysis runs once: any round).
 * Read-only. Steps carry tool names and targets only (agent_run_steps never stores content).
 */
async function getLastActions(runs: { id: number; reworkRounds: number }[]) {
  const last = new Map<string, LiveAction>();
  if (!runs.length) return last;
  const steps = await db
    .select({ runId: agentRunSteps.runId, stage: agentRunSteps.stage, round: agentRunSteps.round, tool: agentRunSteps.tool, target: agentRunSteps.target })
    .from(agentRunSteps)
    .where(and(inArray(agentRunSteps.runId, runs.map((run) => run.id)), ne(agentRunSteps.tool, "result"), ne(agentRunSteps.tool, "stopped")))
    .orderBy(desc(agentRunSteps.createdAt), desc(agentRunSteps.turn), desc(agentRunSteps.seq));
  for (const step of steps) {
    const run = runs.find((r) => r.id === step.runId);
    if (!run || !isAgentStage(step.stage) || (step.stage !== "analysis" && step.round !== run.reworkRounds)) continue;
    const key = `${step.runId}:${step.stage}`;
    if (!last.has(key)) last.set(key, { tool: step.tool, target: step.target });
  }
  return last;
}

/**
 * Every agent with its live status, plus the runs in flight for the live process, for the AI Team page (polled).
 * Read-only: unlike getAgentTeam it never creates agents, so a role without a row yet shows its defaults (ready,
 * never active).
 */
export async function getTeamOverview(workspace: Pick<Workspace, "id" | "name" | "agentMergeMode" | "monthlyCostCapCents">) {
  const { start } = monthWindow();
  const prefix = taskKeyPrefix(workspace.name);

  const [rows, spendRows, lastRows, runningRows, [latestRun]] = await Promise.all([
    db.select().from(agents).where(eq(agents.workspaceId, workspace.id)),
    db
      .select({ agentId: agentActivity.agentId, total: sql<number>`sum(${agentActivity.costMicros})::int` })
      .from(agentActivity)
      .where(and(eq(agentActivity.workspaceId, workspace.id), gte(agentActivity.createdAt, start)))
      .groupBy(agentActivity.agentId),
    db
      .selectDistinctOn([agentActivity.agentId], { agentId: agentActivity.agentId, title: agentActivity.title, at: agentActivity.createdAt })
      .from(agentActivity)
      .where(and(eq(agentActivity.workspaceId, workspace.id), inArray(agentActivity.kind, WORK_KINDS)))
      .orderBy(agentActivity.agentId, desc(agentActivity.createdAt), desc(agentActivity.id)),
    db
      .select({
        id: agentRuns.id,
        stage: agentRuns.stage,
        reworkRounds: agentRuns.reworkRounds,
        number: tasks.number,
        title: tasks.title,
        startedAt: agentRuns.startedAt,
        branch: agentRuns.branch,
        pr: pullRequests.number,
      })
      .from(agentRuns)
      .innerJoin(tasks, eq(tasks.id, agentRuns.taskId))
      .leftJoin(pullRequests, eq(pullRequests.runId, agentRuns.id))
      .where(and(eq(agentRuns.workspaceId, workspace.id), eq(agentRuns.status, "running")))
      .orderBy(agentRuns.startedAt),
    db
      .select({ status: agentRuns.status, failure: agentRuns.failure })
      .from(agentRuns)
      .where(eq(agentRuns.workspaceId, workspace.id))
      .orderBy(desc(agentRuns.updatedAt))
      .limit(1),
  ]);
  // A company is out of credit while the latest run stopped for it and some agent still works on it (until a run
  // gets going again).
  const broke = latestRun?.status === "failed" && latestRun.failure?.kind === "out_of_credit" ? latestRun.failure.provider : null;
  const outOfCredit = broke && rows.some((row) => modelProvider(activeAgentModel(row)) === broke) ? broke : null;
  const catalog = await getModelCatalog();

  const [ended, lastActions, runs] = await Promise.all([getEndedStages(runningRows), getLastActions(runningRows), getLiveRuns(workspace, rows)]);
  const current = new Map<AgentKey, { label: string; task: NonNullable<TeamMember["task"]>; doing: string | null }>();
  for (const run of runningRows) {
    if (!isRunStage(run.stage)) continue;
    const key = `${prefix}-${run.number}`;
    for (const agent of workingAgents(run.stage, ended.get(run.id) ?? [])) {
      if (current.has(agent)) continue;
      const { verb } = STAGE_META[AGENT_STAGE[agent]];
      current.set(agent, {
        label: `${verb} ${key}`,
        task: { key, title: run.title, startedAt: run.startedAt },
        doing: agentDoingSentence(agent, { key, pullRequest: run.pr, branch: run.branch }, lastActions.get(`${run.id}:${AGENT_STAGE[agent]}`)),
      });
    }
  }

  let monthSpendMicros = 0;
  const members = AGENT_KEYS.map((key): TeamMember => {
    const row = rows.find((r) => r.key === key);
    const spent = row ? (spendRows.find((s) => s.agentId === row.id)?.total ?? 0) : 0;
    monthSpendMicros += spent;
    const working = current.get(key);
    const last = row ? lastRows.find((l) => l.agentId === row.id) : undefined;
    const status: AgentStatus =
      row && !row.enabled ? "paused" : working ? "working" : "ready";
    return {
      ...getAgent(key)!,
      status,
      currentTask: working?.label ?? null,
      task: working?.task ?? null,
      doing: working?.doing ?? null,
      lastAction: last ? { title: last.title, at: last.at } : null,
      model: catalogLabel(catalog, row ? activeAgentModel(row) : roleDefaultModel(catalog, key, "openai")),
      monthSpendMicros: spent,
    };
  });

  return { members, monthSpendMicros, monthlyCapCents: workspace.monthlyCostCapCents, outOfCredit, runs, mergeMode: parseMergeMode(workspace.agentMergeMode) };
}

export type TeamOverview = Awaited<ReturnType<typeof getTeamOverview>>;

// ── Configuration ──────────────────────────────────────────────────────────────

export type AgentConfigInput = {
  description: string;
  instructions: string;
  model: AgentModelId;
  maxTurns: number;
  enabled: boolean;
};

export type AgentConfigField = "description" | "instructions" | "model" | "maxTurns";

export type ParseResult =
  | { ok: true; value: AgentConfigInput }
  | { ok: false; error: string; errors?: Partial<Record<AgentConfigField, string>> };

/** Validates untrusted input from the configure dialog. */
export function parseAgentConfigInput(raw: unknown): ParseResult {
  if (typeof raw !== "object" || raw === null) return { ok: false, error: "Invalid request." };
  const input = raw as Record<string, unknown>;
  const errors: Partial<Record<AgentConfigField, string>> = {};

  const description = typeof input.description === "string" ? input.description.trim() : "";
  if (!description) errors.description = "Describe what this agent does.";
  else if (description.length > DESCRIPTION_MAX) errors.description = `Keep it under ${DESCRIPTION_MAX} characters.`;

  const instructions = typeof input.instructions === "string" ? input.instructions.trim() : "";
  if (instructions.length < INSTRUCTIONS_MIN) errors.instructions = `Write at least ${INSTRUCTIONS_MIN} characters of instructions.`;
  else if (instructions.length > INSTRUCTIONS_MAX) errors.instructions = `Keep instructions under ${INSTRUCTIONS_MAX.toLocaleString()} characters.`;

  // The shape only: whether the catalog offers it is checked by the save (saveAgentAction).
  if (!isModelId(input.model)) errors.model = "Choose a model.";

  const maxTurns = typeof input.maxTurns === "number" ? input.maxTurns : Number.NaN;
  if (!Number.isInteger(maxTurns) || maxTurns < MAX_TURNS_MIN || maxTurns > MAX_TURNS_MAX) {
    errors.maxTurns = `Allow between ${MAX_TURNS_MIN} and ${MAX_TURNS_MAX} turns.`;
  }

  if (Object.keys(errors).length) return { ok: false, error: "Check the highlighted fields.", errors };
  return {
    ok: true,
    value: {
      description,
      instructions,
      model: input.model as string,
      maxTurns,
      enabled: input.enabled !== false,
    },
  };
}

/** "Instructions, model (GPT-6.1 Sol → GPT-6 Luna)" — for the activity log. */
function describeChanges(row: AgentRow, next: AgentConfigInput, catalog: ModelCatalog) {
  const modelLabel = (id: string) => catalogLabel(catalog, id);
  const changes: string[] = [];
  if (row.description !== next.description) changes.push("description");
  if (row.instructions !== next.instructions) changes.push("instructions");
  if (row.model !== next.model) changes.push(`model (${modelLabel(row.model)} → ${modelLabel(next.model)})`);
  if (agentMaxTurns(row) !== next.maxTurns) changes.push(`max turns (${agentMaxTurns(row)} → ${next.maxTurns})`);
  return changes;
}

/** Saves the dialog's configuration and logs what changed. */
export async function updateAgentConfig(workspaceId: number, key: AgentKey, input: AgentConfigInput) {
  const row = await getAgentRow(workspaceId, key);
  if (!row) return null;
  const provider = modelProvider(input.model);
  if (!provider) return null;

  const changes = describeChanges(row, input, await getModelCatalog());
  const now = new Date();

  await db
    .update(agents)
    .set({
      ...input,
      // Remembered per provider, so a provider switch and back keeps this choice.
      providerModels: { ...row.providerModels, [provider]: input.model },
      updatedAt: now,
    })
    .where(eq(agents.id, row.id));

  if (changes.length) {
    await logAgentActivity({
      workspaceId,
      agentId: row.id,
      kind: "configured",
      title: "Configuration updated",
      detail: `Changed ${changes.join(", ")}.`,
    });
  }
  if (row.enabled !== input.enabled) {
    await logAgentActivity({
      workspaceId,
      agentId: row.id,
      kind: input.enabled ? "resumed" : "paused",
      title: input.enabled ? "Resumed" : "Paused",
      detail: input.enabled ? "Picks up work again." : "Won't pick up new work until resumed.",
    });
  }
  return { changed: changes.length > 0 || row.enabled !== input.enabled };
}

/** The model an agent runs on now (its company follows from it: each agent can be on any of them). */
export function activeAgentModel(row: AgentRow) {
  return agentModel(row.key as AgentKey, row.model);
}

/** The workspace's agent rows, in no particular order. */
export async function getAgentTeamRows(workspaceId: number) {
  return db.select().from(agents).where(eq(agents.workspaceId, workspaceId));
}

/** The companies the workspace's agents run on now. */
export async function teamProviders(workspaceId: number): Promise<ProviderStatus> {
  const rows = await getAgentTeamRows(workspaceId);
  const used = new Set(rows.map((row) => modelProvider(activeAgentModel(row))));
  return Object.fromEntries(PROVIDER_IDS.map((provider) => [provider, used.has(provider)])) as ProviderStatus;
}

/**
 * Out of credit on `from`: moves every agent working on it to its model on `to` — the one it had there before, else
 * the closest equivalent (agentModelFor) — and remembers the model it leaves, so moving back restores it. Agents on
 * `to` already stay. Running stages keep their model; the next stage uses the new one. Returns how many moved.
 */
export async function moveAgentsToProvider(workspaceId: number, from: AgentProvider, to: AgentProvider, why: string) {
  await ensureDefaultAgents(workspaceId);
  const rows = await db.select().from(agents).where(eq(agents.workspaceId, workspaceId));
  const catalog = await getModelCatalog();
  const modelLabel = (id: string) => catalogLabel(catalog, id);
  let moved = 0;
  for (const row of rows) {
    const current = activeAgentModel(row);
    if (modelProvider(current) !== from) continue;
    const next = agentModelFor(catalog, row.key as AgentKey, to, current, row.providerModels);
    await db
      .update(agents)
      .set({ model: next, providerModels: { ...row.providerModels, [from]: current, [to]: next }, updatedAt: new Date() })
      .where(eq(agents.id, row.id));
    await logAgentActivity({
      workspaceId,
      agentId: row.id,
      kind: "configured",
      title: `Switched to ${PROVIDERS[to].label}`,
      detail: `Changed model (${modelLabel(current)} → ${modelLabel(next)}): ${why}`,
    });
    moved++;
  }
  return moved;
}

// ── Running ────────────────────────────────────────────────────────────────────

/**
 * Whether an agent may take on work now (a card, or the librarian's run for the Lead): it must be enabled and the
 * workspace under its monthly cap. `onPlan`: its stage goes through the owner's plan on this computer, which spends no
 * money, so the cap doesn't apply (max turns is the brake).
 */
export async function checkAgentCanRun(workspaceId: number, key: AgentKey, { onPlan = false } = {}) {
  await ensureDefaultAgents(workspaceId);
  const row = await getAgentRow(workspaceId, key);
  const name = AGENT_ROLES[key].name;
  if (!row) return { ok: false as const, reason: "missing" as const, error: `${name} isn't set up for this workspace.` };
  if (!row.enabled) return { ok: false as const, reason: "paused" as const, error: `${name} is paused. Resume it on the AI Team page to run cards.` };
  if (!onPlan) {
    const [workspace] = await db.select({ cap: workspaces.monthlyCostCapCents }).from(workspaces).where(eq(workspaces.id, workspaceId));
    if (workspace?.cap != null && (await workspaceMonthSpendMicros(workspaceId)) >= workspace.cap * MICROS_PER_CENT) {
      return { ok: false as const, reason: "budget" as const, error: monthCapRefusal(workspace.cap) };
    }
  }
  return { ok: true as const, row };
}

