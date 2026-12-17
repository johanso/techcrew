import { sql } from "drizzle-orm";
import { bigint, boolean, date, index, integer, jsonb, pgTable, serial, text, timestamp, unique, uniqueIndex } from "drizzle-orm/pg-core";

import type { AgentModelId, AgentProvider } from "@/lib/agent-config";
import type { AnalystBrief, LeadDecision, ReviewReport, ReviewerReport, ReworkCause, RunFailure, SecurityPass, SecurityReport, TestReport } from "@/lib/agent-run-config";
import type { SkillScan } from "@/lib/agent-skills-config";
import type { RunWaiting } from "@/lib/cli-agents-config";
import type { CiResult } from "@/lib/ci-gate";
import type { MergeGate } from "@/lib/merge-gate";
import type { Effort, ModelPricing } from "@/lib/model-catalog-config";
import type { RunPreview, StoredSandboxCommands } from "@/lib/sandbox/config";
import type { VerifyCommand } from "@/lib/verify-config";

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  // The GitHub account that signs in as this user (lib/local-user.ts). Null until the owner's first GitHub sign-in.
  githubUserId: bigint("github_user_id", { mode: "number" }).unique(),
  name: text("name"),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text("image"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  lastSignInAt: timestamp("last_sign_in_at").defaultNow().notNull(),
});

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

/**
 * A user's GitHub token (OAuth App device flow or a personal access token, `repo` scope). One per user, saved at
 * every sign-in.
 */
export const githubConnections = pgTable("github_connections", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  githubUserId: bigint("github_user_id", { mode: "number" }).notNull(),
  login: text("login").notNull(),
  avatarUrl: text("avatar_url"),
  // AES-256-GCM ciphertext (lib/crypto.ts). Never select this into client-facing data.
  accessToken: text("access_token").notNull(),
  scope: text("scope"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type GithubConnection = typeof githubConnections.$inferSelect;

/** A workspace is bound to exactly one GitHub repository that AI agents work on. */
export const workspaces = pgTable(
  "workspaces",
  {
    id: serial("id").primaryKey(),
    ownerId: integer("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Key from lib/workspace-icons.ts; used when no logo is uploaded.
    icon: text("icon").notNull(),
    // S3 object key of an uploaded logo (served by /api/workspaces/[id]/logo).
    logoKey: text("logo_key"),
    githubRepoId: bigint("github_repo_id", { mode: "number" }).notNull(),
    githubRepoFullName: text("github_repo_full_name").notNull(),
    githubRepoUrl: text("github_repo_url").notNull(),
    githubDefaultBranch: text("github_default_branch").notNull(),
    githubRepoPrivate: boolean("github_repo_private").notNull(),
    // Last successful issue sync (lib/github-issues.ts). Used as GitHub's `since` for incremental syncs.
    githubIssuesSyncedAt: timestamp("github_issues_synced_at"),
    // Agent automation (Settings → Agents). Pickup: the Planner takes the next Todo card on its own instead of
    // waiting for Run. Merge mode ("manual" | "auto_low_risk" | "auto", MERGE_MODES): whether approved, tested
    // agent pull requests merge on their own (always, or only when the Reviewer rated them low risk).
    agentAutoPickup: boolean("agent_auto_pickup").default(false).notNull(),
    agentMergeMode: text("agent_merge_mode").default("manual").notNull(),
    // Spending limits (Settings → Spending limits, lib/spend-caps.ts): a card's run stops at the run cap; a workspace stops
    // taking runs at the monthly cap (null = none). API spend only: plan stages cost no money.
    runCostCapCents: integer("run_cost_cap_cents").default(300).notNull(),
    monthlyCostCapCents: integer("monthly_cost_cap_cents"),
    // When a company runs out of credit mid-run and the other one has a key, move the agents on it there and restart
    // the stage instead of stopping (Settings → AI providers). Off by default: moving changes those agents' models.
    aiAutoFailover: boolean("ai_auto_failover").default(false).notNull(),
    // The order companies are tried in when one runs out (credit or plan): company ids from PROVIDER_IDS, preferred
    // first. Null = the built-in order (fallbackProvider). Read through normalizeFallbackOrder.
    aiFallbackOrder: text("ai_fallback_order").array(),
    // Settings → Sandbox: agents with "Run tests in a sandbox" get run_tests / run_build / run_command. The commands
    // are saved with the switch (prefilled from package.json), so a run never guesses them.
    sandboxEnabled: boolean("sandbox_enabled").default(false).notNull(),
    sandboxCommands: jsonb("sandbox_commands").$type<StoredSandboxCommands>(),
    // Settings → Checks: the ordered commands agents run to prove a change works (lib/verify-config.ts). Null = not set
    // up yet; automatic merge modes need at least one.
    verifyCommands: jsonb("verify_commands").$type<VerifyCommand[]>(),
    // Settings → Sandbox → Previews: each agent PR gets a preview on SANDBOX_PREVIEW_DOMAIN that the Tester can browse.
    sandboxPreview: boolean("sandbox_preview").default(false).notNull(),
    // Unused since the restructure (docs/improvement-plan.md); dropped in a later migration.
    // Brain → Settings: where the project's memory lives ("repo" | "local" | "off", MEMORY_MODES). `repo`: files under
    // .techteam/memory/ in the repository; `local`: memory_notes rows of this workspace; `off`: no memory at all.
    memoryMode: text("memory_mode").default("repo").notNull(),
    // When the Brain was last built from the repository (bootstrap, lib/librarian-run.ts). Null: never.
    memoryBootstrappedAt: timestamp("memory_bootstrapped_at"),
    // Brain → Settings: the librarian turns new signals into proposals on its own (after a merge, a rejection or
    // "Remember this"). Off: only "Learn now". Nothing runs in memory mode `off`.
    memoryAutoLearn: boolean("memory_auto_learn").default(true).notNull(),
    // The librarian's run in progress, or how the last one ended. Null: it never ran.
    memoryLibrarian: jsonb("memory_librarian").$type<unknown>(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [index("workspaces_owner_id_idx").on(table.ownerId)]
);

export type Workspace = typeof workspaces.$inferSelect;

/**
 * A user's API key for an AI provider (Settings → Your account → AI keys): every workspace they own uses it. One per
 * provider. The server's environment key is the fallback when the account has none. Never select `api_key` into client-facing data.
 */
export const userAiKeys = pgTable(
  "user_ai_keys",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    // AES-256-GCM ciphertext (lib/crypto.ts).
    apiKey: text("api_key").notNull(),
    // Masked form for display, e.g. "sk-ant-••••a1B2".
    hint: text("hint").notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [unique("user_ai_keys_user_provider").on(table.userId, table.provider)]
);

export type NewWorkspace = typeof workspaces.$inferInsert;

/**
 * A card on a workspace's Kanban board (feature, bug or issue).
 * `type`, `priority` and `status` hold values from lib/board-config.ts and are validated in the server actions.
 */
export const tasks = pgTable(
  "tasks",
  {
    id: serial("id").primaryKey(),
    workspaceId: integer("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    // Per-workspace sequence shown as the key, e.g. ACM-142.
    number: integer("number").notNull(),
    type: text("type").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    priority: text("priority").notNull(),
    // Board column id ("todo", "in_development", …).
    status: text("status").notNull(),
    // Sort key within the column (ascending). Not contiguous: new cards take min - 1 to land on top.
    position: integer("position").notNull(),
    labels: text("labels").array().notNull().default(sql`'{}'::text[]`),
    dueDate: date("due_date", { mode: "string" }),
    createdById: integer("created_by_id").references(() => users.id, { onDelete: "set null" }),
    // Set when the card mirrors a GitHub issue of the workspace's repo (null for cards created in the app).
    // GitHub owns title, description, labels and open/closed state; the board owns column, type, priority, due date.
    githubIssueId: bigint("github_issue_id", { mode: "number" }),
    githubIssueNumber: integer("github_issue_number"),
    githubIssueUrl: text("github_issue_url"),
    githubIssueState: text("github_issue_state"),
    githubUpdatedAt: timestamp("github_updated_at"),
    // Agent id from lib/agents.ts the card is assigned to (set by Run), or null.
    assigneeAgentId: text("assignee_agent_id"),
    // Removed from the board. The row stays so keys aren't reused and a sync doesn't import the issue again.
    removedAt: timestamp("removed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    unique("tasks_workspace_number_unique").on(table.workspaceId, table.number),
    // One card per issue; concurrent syncs can't duplicate (NULLs — app cards — don't conflict).
    unique("tasks_workspace_github_issue_unique").on(table.workspaceId, table.githubIssueId),
    index("tasks_workspace_status_position_idx").on(table.workspaceId, table.status, table.position),
  ]
);

export type Task = typeof tasks.$inferSelect;
export type NewTask = typeof tasks.$inferInsert;

/**
 * An AI agent of a workspace. Every workspace gets the six roles from lib/agent-config.ts (`key`), created on
 * first use by ensureDefaultAgents(); the user configures them on the AI Team page.
 */
export const agents = pgTable(
  "agents",
  {
    id: serial("id").primaryKey(),
    workspaceId: integer("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    // Role key: the team's "analyst" (Planner), "developer" (Builder), "tester", "reviewer", or a retired "security" /
    // "lead" row kept for history; also what tasks.assignee_agent_id stores.
    key: text("key").notNull(),
    description: text("description").notNull(),
    instructions: text("instructions").notNull(),
    // Route id of a model in the catalog (model_catalog: claude-sonnet-5-5, gpt-6.1-terra, deepseek/…): its company is
    // the agent's company (each agent picks its own).
    model: text("model").notNull(),
    // The model this agent last used on each company, so an out-of-credit move there and back restores the choice.
    providerModels: jsonb("provider_models").$type<Partial<Record<AgentProvider, AgentModelId>>>().notNull().default({}),
    // Per-agent permissions (SQL name "skills", from v0.1).
    // Unused since the restructure (docs/improvement-plan.md); dropped in a later migration.
    permissions: text("skills").array().notNull().default(sql`'{}'::text[]`),
    // Unused since the restructure (docs/improvement-plan.md); dropped in a later migration.
    monthlyBudgetCents: integer("monthly_budget_cents").notNull(),
    // Model turns allowed per stage before the agent must submit its result. Null = the role's default.
    maxTurns: integer("max_turns"),
    // Paused agents don't pick up work (Run refuses).
    enabled: boolean("enabled").default(true).notNull(),
    // The Trust Score's last scan.
    // Unused since the restructure (docs/improvement-plan.md); dropped in a later migration.
    trustScore: integer("trust_score"),
    trustReport: jsonb("trust_report"),
    trustScannedAt: timestamp("trust_scanned_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [unique("agents_workspace_key_unique").on(table.workspaceId, table.key)]
);

export type AgentRow = typeof agents.$inferSelect;
export type NewAgentRow = typeof agents.$inferInsert;

/**
 * A workspace's skill library: knowledge packs in the Agent Skills format (SKILL.md + reference files) that agents
 * search and read while they work. Built-ins are created by ensureBuiltinSkills() from agent-skills/catalog.json and
 * read from disk; uploaded skills keep their files in agent_skill_files. Values of `type`, `load` and `source` come
 * from lib/agent-skills-config.ts. Blocked uploads are never stored.
 */
export const agentSkills = pgTable(
  "agent_skills",
  {
    id: serial("id").primaryKey(),
    workspaceId: integer("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    // The skill's frontmatter name (built-ins: the slug in agent-skills/sources.json). Agents name skills by it.
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    // "technical" | "practice".
    type: text("type").notNull(),
    // "always" | "on_demand".
    load: text("load").notNull(),
    // "builtin" | "uploaded" | "project" (project skills from the linked repository: later).
    source: text("source").notNull(),
    // "GoogleChrome/modern-web-guidance@64a6d70" or "Uploaded by Ada Lovelace".
    origin: text("origin").notNull(),
    license: text("license"),
    // Content hash (12 hex characters, contentVersion in lib/skill-format.ts); changes with every new version.
    version: text("version").notNull(),
    fileCount: integer("file_count").notNull(),
    totalBytes: integer("total_bytes").notNull(),
    // Security scan of this version (passed / warned; blocked uploads aren't stored).
    scan: jsonb("scan").$type<SkillScan>(),
    // Agent role keys the skill fits: pre-checked on install, "Recommended for" in the configure dialog.
    suggestedRoles: text("suggested_roles").array().notNull().default(sql`'{}'::text[]`),
    // Permission ids the skill assumed (metadata techteam-requires).
    // Unused since the restructure (docs/improvement-plan.md); dropped in a later migration.
    requiresPermissions: text("requires_permissions").array().notNull().default(sql`'{}'::text[]`),
    createdById: integer("created_by_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [unique("agent_skills_workspace_slug_unique").on(table.workspaceId, table.slug)]
);

export type AgentSkillRow = typeof agentSkills.$inferSelect;

/** Files of an uploaded skill (text only: .md and .txt). `title` and `summary` are what search_skill matches. */
export const agentSkillFiles = pgTable(
  "agent_skill_files",
  {
    id: serial("id").primaryKey(),
    skillId: integer("skill_id")
      .notNull()
      .references(() => agentSkills.id, { onDelete: "cascade" }),
    // Relative to the skill folder, e.g. "SKILL.md", "references/checklist.md".
    path: text("path").notNull(),
    content: text("content").notNull(),
    title: text("title").notNull(),
    summary: text("summary").notNull(),
    // UTF-8 bytes of `content`.
    size: integer("size").notNull(),
  },
  (table) => [unique("agent_skill_files_skill_path_unique").on(table.skillId, table.path)]
);

/** Which agent uses which skill. A row with enabled = false is a skill the user switched off; nothing re-enables it on its own. */
export const agentSkillAssignments = pgTable(
  "agent_skill_assignments",
  {
    id: serial("id").primaryKey(),
    agentId: integer("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    skillId: integer("skill_id")
      .notNull()
      .references(() => agentSkills.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    unique("agent_skill_assignments_agent_skill_unique").on(table.agentId, table.skillId),
    index("agent_skill_assignments_skill_idx").on(table.skillId),
  ]
);

/**
 * What an agent did, newest first in the activity drawer. Rows with `cost_micros` > 0 are also the spend ledger:
 * monthly spending is the sum for the calendar month (UTC).
 */
export const agentActivity = pgTable(
  "agent_activity",
  {
    id: serial("id").primaryKey(),
    workspaceId: integer("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    agentId: integer("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    // Value from AGENT_ACTIVITY_KINDS in lib/agents.ts.
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    detail: text("detail"),
    // Model spend in micro-dollars (1e-6 USD). Only real API spend: a stage on the owner's plan adds nothing here.
    costMicros: integer("cost_micros").notNull().default(0),
    // "api" (spend in cost_micros) or "plan" (the owner's plan through a local CLI, docs/cli-agents-plan.md).
    billing: text("billing").notNull().default("api"),
    // Plan stages: what the CLI says the usage would cost at API prices. A reference only, never spend or budget.
    equivalentMicros: integer("equivalent_micros").notNull().default(0),
    // Plan stages: tokens used (input, output and cache), the plan's measure instead of money.
    tokens: integer("tokens").notNull().default(0),
    taskId: integer("task_id").references(() => tasks.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("agent_activity_agent_created_idx").on(table.agentId, table.createdAt),
    index("agent_activity_workspace_created_idx").on(table.workspaceId, table.createdAt),
  ]
);

export type AgentActivityRow = typeof agentActivity.$inferSelect;

/**
 * What people did to cards on the board (moved to another column, edited, removed), for the Activity page.
 * Creating a card needs no row: tasks.created_by_id already says it. Values of `kind` come from TASK_EVENT_KINDS
 * in lib/task-events.ts.
 */
export const taskEvents = pgTable(
  "task_events",
  {
    id: serial("id").primaryKey(),
    workspaceId: integer("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    taskId: integer("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    detail: text("detail"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("task_events_workspace_created_idx").on(table.workspaceId, table.createdAt)]
);

/**
 * A file the owner attached to a card for the agents to build from (an image, a Markdown or text file, a PDF), or a
 * link captured once when it was added (two screenshots and an outline). The files, a PDF's extracted text and a
 * link's outline live in private S3 (lib/references.ts); this row only says what and where, so it stays tiny. Deleted
 * with its S3 objects when the card is removed (rows of a deleted workspace cascade).
 */
export const taskReferences = pgTable(
  "task_references",
  {
    id: serial("id").primaryKey(),
    workspaceId: integer("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    taskId: integer("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    // REFERENCE_KINDS in lib/reference-config.ts: "image" | "text" | "pdf" | "link".
    kind: text("kind").notNull(),
    // Display name (the uploaded file's name, cleaned).
    name: text("name").notNull(),
    // Detected from the bytes, not the browser's claim.
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    // S3 key: card-references/<workspaceId>/<taskId>/<uuid>.<ext>. Never sent to a client.
    storageKey: text("storage_key").notNull(),
    // PDFs: S3 key of the extracted text (null when the PDF had none), its length and the page count. Links: the
    // outline's key and length.
    textKey: text("text_key"),
    textLength: integer("text_length"),
    pageCount: integer("page_count"),
    // Images: pixel size. Links: the desktop screenshot's (storage_key).
    width: integer("width"),
    height: integer("height"),
    // Links: the address the owner gave (http/https, checked) and the mobile screenshot's S3 key.
    sourceUrl: text("source_url"),
    mobileKey: text("mobile_key"),
    createdById: integer("created_by_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("task_references_task_idx").on(table.taskId)]
);

export type TaskReferenceRow = typeof taskReferences.$inferSelect;

/**
 * A local CLI's settings for one user on one computer (Settings → AI → Plans on this computer): the database is shared
 * by the owner's computers, but each has its own CLI and login. `machine_id` comes from TechTeam's CLI home on that
 * computer (lib/cli). Only read when TechTeam runs locally.
 */
export const cliSettings = pgTable(
  "cli_settings",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    machineId: text("machine_id").notNull(),
    // CLI_KINDS: "claude".
    cli: text("cli").notNull(),
    // Route this CLI's company's models through the owner's plan on this computer.
    enabled: boolean("enabled").notNull().default(false),
    // PLAN_LIMIT_POLICIES (wait / api / failover); null = the default (the key when there is one, else wait).
    onLimit: text("on_limit"),
    // The account the owner confirmed for this CLI; a stage refuses to run when the CLI reports another one.
    confirmedEmail: text("confirmed_email"),
    confirmedOrg: text("confirmed_org"),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [unique("cli_settings_user_machine_cli").on(table.userId, table.machineId, table.cli)]
);

export type CliSettingsRow = typeof cliSettings.$inferSelect;

/**
 * One pass of a board card through the agent pipeline: analysis → development → review → testing → merge.
 * A card can be run more than once; the board shows its latest run. Values come from lib/agent-run-config.ts.
 */
export const agentRuns = pgTable(
  "agent_runs",
  {
    id: serial("id").primaryKey(),
    workspaceId: integer("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    taskId: integer("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    // "manual" (Run on the card) or "auto" (picked up by the analyst).
    trigger: text("trigger").notNull(),
    status: text("status").notNull(),
    // Current (or last) pipeline phase (RUN_STAGES: analysis … merge); null while queued.
    stage: text("stage"),
    // Working branch in the workspace repository, created by the developer stage.
    branch: text("branch"),
    // The Planner's result (the column predates the Planner).
    brief: jsonb("brief").$type<AnalystBrief>(),
    // The Planner's difficulty rating ("easy" | "medium" | "hard"), copied from the brief: Metrics groups by it.
    difficulty: text("difficulty"),
    // The model and tier the Builder ran on (from the difficulty; the owner's plan keeps the configured model).
    builderModel: text("builder_model"),
    builderTier: text("builder_tier"),
    // Unused since the restructure (docs/improvement-plan.md); dropped in a later migration. (The six-agent
    // Reviewer's verdict; the Reviewer's report is `reviewer_report`.)
    review: jsonb("review").$type<ReviewReport>(),
    // Unused since the restructure (docs/improvement-plan.md); dropped in a later migration. (The Security agent's report.)
    securityReport: jsonb("security_report").$type<SecurityReport>(),
    // Unused since the restructure (docs/improvement-plan.md); dropped in a later migration. (The Lead's decision.)
    approval: jsonb("approval").$type<LeadDecision>(),
    // The Reviewer's report of the latest round: findings, security, the decision and the final risk.
    reviewerReport: jsonb("reviewer_report").$type<ReviewerReport>(),
    // The security-only pass before the review of a sensitive or hard change, latest round; null when none was due.
    securityPass: jsonb("security_pass").$type<SecurityPass>(),
    // The Tester's report of the latest round.
    testReport: jsonb("test_report").$type<TestReport>(),
    // What sent each round back to the Builder, by round ("ci" | "tests" | "review"); null before the first rework.
    reworkCauses: jsonb("rework_causes").$type<ReworkCause[]>(),
    // CI on the pull request after each development round (the CI gate before review), oldest first.
    ci: jsonb("ci").$type<CiResult[]>(),
    // The run's live preview on the sandbox host (Settings → Sandbox → Previews), started after the CI gate.
    preview: jsonb("preview").$type<RunPreview>(),
    // Unused since the restructure (docs/improvement-plan.md); dropped in a later migration. (The API merge's open
    // merge; merges now happen in the Developer's local git worktree.)
    pendingMerge: jsonb("pending_merge").$type<unknown>(),
    // Development rounds after the first one (CI, the Tester or the Reviewer sent the work back).
    reworkRounds: integer("rework_rounds").notNull().default(0),
    // Why the run stopped (failed / needs info / merge blocked), in words for the user.
    error: text("error"),
    // The same, as data, for stops the UI can act on (e.g. out of credit → switch provider and retry).
    failure: jsonb("failure").$type<RunFailure>(),
    // The owner's answer to the Planner's question (needs info); later runs of the card get it in their task.
    answer: text("answer"),
    // Model spend of the whole run in micro-dollars (per-agent spend is in agent_activity).
    costMicros: integer("cost_micros").notNull().default(0),
    // What the run is waiting for outside itself (the owner's plan to reset), shown on the card; null otherwise.
    waiting: jsonb("waiting").$type<RunWaiting>(),
    // Results CLI agents submitted through TechTeam's MCP endpoint, by "<stage>:<round>", until the stage reads them.
    cliResults: jsonb("cli_results").$type<Record<string, unknown>>(),
    createdById: integer("created_by_id").references(() => users.id, { onDelete: "set null" }),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    finishedAt: timestamp("finished_at"),
  },
  (table) => [
    index("agent_runs_task_started_idx").on(table.taskId, table.startedAt),
    index("agent_runs_workspace_status_idx").on(table.workspaceId, table.status),
    // One run in flight per card, whichever computer starts it (auto pickup runs on every Inngest that's up).
    uniqueIndex("agent_runs_one_active_per_task")
      .on(table.taskId)
      .where(sql`${table.status} in ('queued', 'running')`),
  ]
);

export type AgentRunRow = typeof agentRuns.$inferSelect;

/**
 * Conversation history of an agent stage on a stateless provider (Anthropic Messages API): one row per message,
 * in order. OpenAI keeps its conversation server-side and stores nothing here. Kept out of Inngest step output,
 * which would otherwise carry the whole growing history on every turn.
 */
export const agentRunMessages = pgTable(
  "agent_run_messages",
  {
    id: serial("id").primaryKey(),
    runId: integer("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    // One conversation per stage and round, e.g. "development:1".
    conversation: text("conversation").notNull(),
    seq: integer("seq").notNull(),
    // The provider's message param, stored verbatim (thinking blocks must be sent back unchanged).
    message: jsonb("message").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [unique("agent_run_messages_conversation_seq").on(table.runId, table.conversation, table.seq)]
);

/**
 * What an agent did in a run, for the card's agent log: one row per tool call (read_file, write_file …), plus one
 * `result` row when a stage ends (its outcome, turns and cost) or a `stopped` row. Written at fixed positions
 * (stage, round, turn, seq), so a retried Inngest step rewrites its own rows instead of duplicating them.
 */
export const agentRunSteps = pgTable(
  "agent_run_steps",
  {
    id: serial("id").primaryKey(),
    runId: integer("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    // Agent stage (AGENT_STAGES; older runs may hold the retired "security" and "approval", see RETIRED_STAGES).
    stage: text("stage").notNull(),
    // Rework round (0 = first pass).
    round: integer("round").notNull(),
    turn: integer("turn").notNull(),
    seq: integer("seq").notNull(),
    // Tool name, or "result" / "stopped" for the stage's end.
    tool: text("tool").notNull(),
    // File path, prefix or query the call was about, when it has one.
    target: text("target"),
    ok: boolean("ok").notNull(),
    // Short outcome: the tool's confirmation or error, or the stage's result.
    summary: text("summary"),
    model: text("model"),
    // Only on `result` rows: the stage's model spend in micro-dollars.
    costMicros: integer("cost_micros").notNull().default(0),
    // S3 key of the screenshot a browse_preview call took; served only to the workspace owner.
    screenshotKey: text("screenshot_key"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [unique("agent_run_steps_position").on(table.runId, table.stage, table.round, table.turn, table.seq)]
);

export type AgentRunStepRow = typeof agentRunSteps.$inferSelect;

/** A pull request an agent opened on the workspace repository. Shown on the Pull Requests page. */
export const pullRequests = pgTable(
  "pull_requests",
  {
    id: serial("id").primaryKey(),
    workspaceId: integer("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    taskId: integer("task_id").references(() => tasks.id, { onDelete: "set null" }),
    runId: integer("run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    number: integer("number").notNull(),
    githubId: bigint("github_id", { mode: "number" }).notNull(),
    url: text("url").notNull(),
    title: text("title").notNull(),
    headBranch: text("head_branch").notNull(),
    baseBranch: text("base_branch").notNull(),
    // "open" | "merged" | "closed".
    state: text("state").notNull(),
    // The Reviewer's decision: "pending" | "approved" | "changes_requested".
    reviewStatus: text("review_status").notNull().default("pending"),
    // The final risk rating (the Reviewer's, raised to the floor): "low" | "medium" | "high"; null until reviewed.
    risk: text("risk"),
    // "pending" | "passed" | "failed".
    testStatus: text("test_status").notNull().default("pending"),
    // Why the last merge attempt failed (conflict, failing checks …); cleared on success.
    mergeError: text("merge_error"),
    // The commit the Tester tested and the Reviewer approved (set when the review is recorded); the merge gate refuses
    // a head that moved since, and pins the GitHub merge to it.
    reviewedHeadSha: text("reviewed_head_sha"),
    // The merge gate's latest attempt (lib/merge-gate.ts): verified, not verified (why), head moved, conflict, verify failed.
    gate: jsonb("gate").$type<MergeGate>(),
    // Card the tester filed for a failed merge.
    followUpTaskId: integer("follow_up_task_id").references(() => tasks.id, { onDelete: "set null" }),
    // Unused since the restructure (docs/improvement-plan.md); dropped in a later migration.
    // Closed without merging: what became of the question "Why was this rejected?" (REJECTION_PROMPTS in
    // lib/memory-signals.ts: "pending" | "answered" | "dismissed"). Null: never asked. Once set, never asked again.
    rejectionPrompt: text("rejection_prompt").$type<"pending" | "answered" | "dismissed">(),
    mergedAt: timestamp("merged_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    unique("pull_requests_workspace_number_unique").on(table.workspaceId, table.number),
    index("pull_requests_workspace_created_idx").on(table.workspaceId, table.createdAt),
  ]
);

export type PullRequestRow = typeof pullRequests.$inferSelect;

/**
 * Header bell notifications for a workspace's owner: a pull request is ready to merge, the analyst needs info, a run
 * stopped, the provider ran out of credit … Values of `kind` come from NOTIFICATION_KINDS in lib/notifications.ts.
 */
export const notifications = pgTable(
  "notifications",
  {
    id: serial("id").primaryKey(),
    workspaceId: integer("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    body: text("body"),
    // In-app path to open (e.g. the board with the card's agent log).
    href: text("href"),
    taskId: integer("task_id").references(() => tasks.id, { onDelete: "set null" }),
    readAt: timestamp("read_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("notifications_user_workspace_created_idx").on(table.userId, table.workspaceId, table.createdAt)]
);

export type NotificationRow = typeof notifications.$inferSelect;

/**
 * The model catalog (lib/model-catalog.ts): OpenRouter's public `/models`, filtered to the models TechTeam can offer,
 * one row per model. Shared by every workspace and computer: one refresh serves all. Rows are never deleted: a model
 * that leaves the catalog keeps its label and price (`listed` false) for agents that still use it.
 */
export const modelCatalog = pgTable("model_catalog", {
  // The catalog's id (anthropic/claude-opus-5.5); the route id agents store is derived from it (routeOf).
  openRouterId: text("openrouter_id").primaryKey(),
  label: text("label").notNull(),
  releasedAt: timestamp("released_at").notNull(),
  expiresAt: timestamp("expires_at"),
  vision: boolean("vision").notNull().default(false),
  contextLength: integer("context_length"),
  // USD per 1M tokens.
  pricing: jsonb("pricing").$type<ModelPricing>().notNull(),
  // The catalog's supported_parameters (tools, structured_outputs, reasoning_effort, verbosity …).
  parameters: jsonb("parameters").$type<string[]>().notNull().default([]),
  // reasoning.supported_efforts; null when the catalog lists none.
  efforts: jsonb("efforts").$type<Effort[] | null>(),
  // In the latest successful fetch.
  listed: boolean("listed").notNull().default(true),
  // The latest fetch that listed it: the newest seen_at is when the catalog was last refreshed.
  seenAt: timestamp("seen_at").notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type ModelCatalogRow = typeof modelCatalog.$inferSelect;

/**
 * The Brain's notes that live in the database (lib/memory.ts, docs/brain-plan.md): the owner's global notes
 * (`workspace_id` null) and, in `local` memory mode, a project's notes. In `repo` mode the repository's files are the
 * truth and this table holds only the global notes. A note is a short Markdown summary (at most 2,000 characters) that
 * agents read as reference data; never file contents or secrets. Tables here hold no secrets, so backups include it.
 */
// Unused since the restructure (docs/improvement-plan.md); dropped in a later migration.
export const memoryNotes = pgTable(
  "memory_notes",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // Null for a global note (every project of the owner reads it).
    workspaceId: integer("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    // "global" | "project" (MEMORY_SCOPES): global exactly when workspace_id is null.
    scope: text("scope").notNull(),
    // "convention" | "decision" | "pitfall" | "command" | "preference" | "lesson".
    type: text("type").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    // "always" | "on_demand": the core is in every prompt, the rest is searched.
    load: text("load").notNull(),
    // "active" | "stale" | "disabled": only active notes reach agents.
    status: text("status").notNull().default("active"),
    // Optional globs: the note ranks higher when a card touches matching files.
    paths: text("paths").array(),
    // Where it came from (MemorySource): a person, a run, a pull request.
    source: jsonb("source").$type<Record<string, string | number>>().notNull().default({}),
    // "owner" | "agent" | "bootstrap".
    origin: text("origin").notNull(),
    // sha256 of the normalized title and body (noteHash): the same note can't be saved twice in one place.
    contentHash: text("content_hash").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("memory_notes_user_idx").on(table.userId, table.scope),
    index("memory_notes_workspace_idx").on(table.workspaceId),
    // NULLs are distinct in a unique index, so a global note and a project note each get their own rule.
    uniqueIndex("memory_notes_global_unique").on(table.userId, table.contentHash).where(sql`${table.workspaceId} is null`),
    uniqueIndex("memory_notes_project_unique").on(table.userId, table.workspaceId, table.contentHash).where(sql`${table.workspaceId} is not null`),
  ]
);

export type MemoryNoteRow = typeof memoryNotes.$inferSelect;

/**
 * What happened that the Brain could learn from (lib/memory-signals.ts, docs/brain-plan.md): a rejected pull request, a
 * rework round, the owner's answer to the Analyst, a lesson the Lead suggested, "Remember this". Raw material only:
 * agents never read it, and nothing becomes memory without a review. `trusted` is true only for words the owner typed
 * in the app; the texts are capped and scanned and hold no secrets, so backups include it. At most 500 per workspace.
 * Cards are only marked removed, never deleted, so `task_id` keeps pointing at a removed card.
 */
// Unused since the restructure (docs/improvement-plan.md); dropped in a later migration.
export const memorySignals = pgTable(
  "memory_signals",
  {
    id: serial("id").primaryKey(),
    workspaceId: integer("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    // SIGNAL_KINDS: "pr_rejected" | "rework" | "answer" | "failure" | "lesson" | "remember".
    kind: text("kind").notNull(),
    // What it came from, e.g. "pr:12" or "run:41:round:0:lead": a retried step or a second sync can't record it twice.
    sourceKey: text("source_key").notNull(),
    runId: integer("run_id").references(() => agentRuns.id, { onDelete: "set null" }),
    prNumber: integer("pr_number"),
    taskId: integer("task_id").references(() => tasks.id, { onDelete: "set null" }),
    payload: jsonb("payload").$type<unknown>().notNull(),
    trusted: boolean("trusted").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    // When a successful librarian run used it. Null: not yet.
    consumedAt: timestamp("consumed_at"),
  },
  (table) => [
    unique("memory_signals_source_unique").on(table.workspaceId, table.kind, table.sourceKey),
    index("memory_signals_workspace_created_idx").on(table.workspaceId, table.createdAt),
  ]
);

export type MemorySignalRow = typeof memorySignals.$inferSelect;

/**
 * A change to the memory the librarian proposes (lib/librarian.ts, docs/brain-plan.md): add, update or retire a note,
 * waiting for the owner. Agents never read it: accepting writes a `memory_notes` row, and in `repo` mode project notes
 * go to the repository in the memory pull request. The texts are validated and scanned and hold no secrets, so backups
 * include it. Decided rows stay: a rejected proposal isn't made again.
 */
// Unused since the restructure (docs/improvement-plan.md); dropped in a later migration.
export const memoryProposals = pgTable(
  "memory_proposals",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // The project whose signals (or repository) it came from, also for a proposal about the owner's global memory.
    workspaceId: integer("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    // "add" | "update" | "retire" (PROPOSAL_KINDS).
    kind: text("kind").notNull(),
    // "project" | "global".
    scope: text("scope").notNull(),
    // Update and retire: the note it changes (`project/<name>`, `global/<name>-<id>`) …
    targetKey: text("target_key"),
    // … and that note as it was when proposed. A note that changed since then makes the proposal "superseded".
    target: jsonb("target").$type<unknown>(),
    // The proposed note; null for retire. The owner may edit it before accepting.
    note: jsonb("note").$type<unknown>(),
    rationale: text("rationale").notNull(),
    // What it is based on: signals (copied, they can be deleted) or the repository's files.
    evidence: jsonb("evidence").$type<unknown[]>().notNull(),
    // True when nothing in the evidence was typed by the owner: delivering it needs an explicit confirmation.
    untrustedOrigin: boolean("untrusted_origin").notNull(),
    // "agent" (learned from signals) | "bootstrap" (built from the repository): the note's origin when accepted.
    origin: text("origin").notNull(),
    // proposalHash of what the librarian proposed (never of the owner's edit): how a rejected one is recognized.
    contentHash: text("content_hash").notNull(),
    // "pending" | "accepted" | "in_pr" | "merged" | "rejected" | "superseded" (PROPOSAL_STATUSES).
    status: text("status").notNull().default("pending"),
    // The memory pull request that carries it. Null with status "in_pr": it is being sent right now.
    prNumber: integer("pr_number"),
    // The app writes both: the defaults write the database's local time, which reads back shifted.
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("memory_proposals_workspace_status_idx").on(table.workspaceId, table.status),
    index("memory_proposals_user_scope_idx").on(table.userId, table.scope),
  ]
);

export type MemoryProposalRow = typeof memoryProposals.$inferSelect;
