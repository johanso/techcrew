# Improvement plan (2026-12-17)

What to change in TechTeam so it does more with less: fewer agents and stages, fewer settings, fewer dependencies, and
output that can be trusted without watching it. Written for the agent that implements it. Each workstream is its own
pull request; follow [AGENTS.md](../AGENTS.md) for every change (conventions, design system, CHANGELOG under
**Unreleased**, docs kept current, migrations through `npm run db:generate`, `npm run check` green before each commit).

**Decided by the owner (2026-12-17):** the four-agent team in part 1, with the Tester before the Reviewer; remove
per-agent permissions and the Trust Score; remove the S3 import; **keep** the remote sandbox mode for now; **remove the Brain** (code and UI; its tables stay unused until a later migration drops them). Work lands
on the local branch `restructure`, one commit per workstream, no push. Nothing is open.

**Follow-up decisions (2026-12-17):** the Tester's report is always posted on the PR, like the other agents'; a
blocked merge files a board card only (no GitHub issue); the sandbox being on is what lets the Builder change
dependencies (no extra setting).

Principles every item follows:

- **Code checks, models judge.** Anything a rule can decide (risk from paths and size, secrets in a diff, whether the
  build passes, whether to merge) is code. A model is used only for judgment, and never to repeat a check code made.
- **Proof over opinion.** Nothing merges without the project's own verify commands passing on the exact commit that
  was reviewed, against the base as it is at merge time.
- **Don't fence the agents in.** Limits live in the environment (worktree, sandbox, branch, caps), not in permission
  matrices and prompt rules. Inside those limits an agent gets real tools.
- **One setting, not eighteen.** A new option needs a default that works for most owners. Prefer deriving a value
  (difficulty → model tier) to asking for it.

---

## 1. The team: four agents and a gate

```
Planner → Builder → Tester → Reviewer → Merge gate (code, not an agent)
   ↑         ↑_________|__________|
   │          sends the work back (at most MAX_REWORK_ROUNDS)
   └ asks the owner when the card is unclear
```

| Agent | Replaces | Does | Model |
| --- | --- | --- | --- |
| **Planner** | Analyst | Rates difficulty, rewrites the acceptance criteria as a checklist, asks the owner when the card is ambiguous, proposes a split when the card is too big. | Always the fast tier. |
| **Builder** | Developer | Works in a local worktree (part 2), runs the verify commands, one commit per round, opens or updates the PR. | Tier from the difficulty. |
| **Tester** | Tester | Runs the verify commands on the pushed commit, maps every acceptance criterion to the test that proves it (or "none"), checks the preview in the browser, lists test gaps. Writes no code: High gaps go back to the Builder. | Fast or balanced. |
| **Reviewer** | Reviewer, Security, Lead | Correctness, security, scope, risk and the verdict (below). | A different model from the Builder's (other company, else other tier) so it doesn't share its blind spots. |

The Tester runs **before** the Reviewer: checking that the change works is cheaper and objective, the Reviewer never
spends turns on a broken build, and it reads the Tester's results as evidence.

### 1.1 What the Security agent and the Lead become

**Code (no model, no cost):**
- The risk floor (`riskFloor`, `SENSITIVE_PATHS` in `lib/agent-run-config.ts`): sensitive paths, diff size, plus a
  deterministic scan of the diff for secrets and dangerous patterns (reuse the rules style of `lib/skill-scan.ts`).
- The merge decision: the gate (part 3) applies the merge mode, the risk and the verify result. This was most of what
  the Lead did.

**The Reviewer's finish tool (strict schema), every section required:**

```
prior_findings: [{ id, status: fixed | not_fixed | no_longer_applies, evidence }]   // file:line, read in the code
findings:       [{ id, category: correctness | security | scope | tests,
                   severity: blocker | should | nit, file, line, evidence, fix }]
security:       { areas_checked: string[], summary: string }                        // required even when clean
verdict:        approve | request_changes
risk:           low | medium | high                                                 // raised to the floor, never lowered
```

Only a `blocker` sends the work back; `nit` never does. A `not_fixed` prior finding is a blocker again with its
original id. The required `security` section is what keeps the merged role from skipping security.

**Escalation, not a standing role:** when the diff touches `SENSITIVE_PATHS` or the card is `hard`, the Reviewer runs
a second, security-only pass: a separate call that sees only the diff and the security checklist, and reports only
high-confidence, exploitable issues. A normal card pays nothing for it. The checklist ships as a built-in,
always-loaded skill of the Reviewer (`agent-skills/`, vendored with `npm run skills:sync`).
*Done (restructure): the checklist is a constant in `lib/security-checklist.ts` instead (vendoring needs the network),
and the pass runs as its own step before the review.*

### 1.2 Difficulty drives the run

The Planner's finish tool gains `difficulty: easy | medium | hard` and a one-line reason. From it:

- The Builder's model tier: easy → fast, medium → balanced, hard → flagship, through `pickInTier` on the Builder's
  company. No new setting; an agent's configured model becomes "the model for medium". The run stores the tier used.
- The security pass (above): `hard` or sensitive paths only.
- An `easy` card with a low risk floor gets a minimal brief. *(Not done yet.)*
- Metrics shows cost and outcome per difficulty.

### 1.3 Implementation notes

- Keep the stored agent keys `analyst`, `developer`, `reviewer`, `tester` (names, faces and history stay valid); change
  their display names and prompts. Retire `security` and `lead`: their rows stop being created by
  `ensureDefaultAgents`, existing rows are kept for history and hidden. Their past `agent_activity` still shows.
- `AGENT_KEYS`, `AGENT_STAGES`, `STAGE_META`, `RUN_STAGES` and `PHASE_META` lose the security and approval stages; the
  board columns become Todo, Planning, In Development, Testing, In Review, Done. Runs in flight on the old stages
  finish on the old code path or stop as `interrupted`; don't migrate them.
- `recordApproval`'s job (risk, `pull_requests.review_status`, the lessons signal) moves to the Reviewer's result.
- Update the live process (six steps → four), `liveProcessSteps` and its tests, the Metrics rework causes, simulated
  mode, `npm run smoke`, AI Team, docs/features.md and AGENTS.md.

**Acceptance.** A card runs Planner → Builder → Tester → Reviewer → gate in simulated mode and in one real run; a
`blocker` sends it back, a `nit` doesn't; a diff touching auth triggers the security pass; risk is never below the
floor. Unit tests for the new stage tables, the Reviewer schema parsing and the difficulty → tier mapping.

---

## 2. The Builder works in a local git worktree

**Problem.** `write_file`, `replace_in_file` and `delete_file` (`lib/agent-tools.ts`) go through the contents API,
one commit per call. The Builder can't run anything unless the sandbox is on, and the conflict merge is a hand-built
three-way merge over the API (`lib/branch-merge.ts`, `lib/merge-config.ts`, `lib/diff3.ts`, ~880 lines).

**Proposal.**
- One bare clone per workspace (`<TECHTEAM_DATA_DIR>/repos/<workspaceId>.git`, `--filter=blob:none`), one worktree
  per run (`<TECHTEAM_DATA_DIR>/worktrees/<runId>`) on the run's `agent/...` branch.
- Git authenticates through `GIT_ASKPASS` (or a credential helper) fed by the environment: **never** the token on argv,
  in a remote URL, in `.git/config` or in a log. The child environment is an allowlist, like `childEnv` in `lib/cli/`.
- The file tools read and write the worktree. Path guards stay on every write (`lib/repo-paths.ts`: protected paths,
  manifests, lockfiles), on the resolved real path; anything outside the worktree or through a link is refused.
- Commands run in the worktree inside the local sandbox (mounted instead of the tarball). Without Docker, only if the
  owner switched on "Run commands on this computer" (new, off by default, with the risk spelled out).
- On the Claude plan route, Claude Code may use its own edit, search and run tools **inside the worktree** instead of
  TechTeam's file tools over MCP. This changes the isolation policy in docs/cli-agents.md: write down what is allowed
  (working directory, no network for commands, no owner settings) before enabling it.
- End of a Builder round: one commit, push to the agent branch. Pushing to the default branch is refused in code.
- Merging the default branch becomes a local `git merge`; conflicts are files with markers in the worktree that the
  Builder resolves with its normal tools. Delete `lib/branch-merge.ts`, `lib/merge-config.ts`, `lib/diff3.ts` and
  `agent_runs.pending_merge` (migration).
- No contents-API fallback: `git` is already required and `npm run doctor` checks it.
- `finishRun` removes the worktree; the run sweeper (`lib/run-sweep.ts`) removes orphans.

**Acceptance.** One commit per Builder round (plus merge commits); verify output in the agent log; no token on disk,
argv or logs (test the command builder); worktrees gone after a run and after a crash; a conflict resolved end to end
in `npm run smoke`.

**Risks.** Disk use on large repos; Windows path length and line endings; two runs on one workspace (one worktree per
run, one run per branch).

---

## 3. Verify commands and the merge gate

**Done** (the gate: `lib/merge-gate.ts`, `mergeAgentPullRequest`; migration 0027). Not done yet: the smoke run where the
base moves under a reviewed PR; a head that moved sends the owner to run the card again rather than back to the Reviewer
automatically.

**Problem.** The only executed checks are CI and the sandbox, both optional, so an automatic merge can happen with
nothing run. And a PR checked earlier can break the base when another PR merged in between: GitHub's `mergeable` says
nothing about whether it still compiles.

**Proposal.**
- `workspaces.verify_commands` (jsonb, ordered `{ label, command }`), prefilled from `detectCommands`
  (`lib/sandbox/config.ts`) when the workspace is created, editable in Settings.
- The Builder runs them before pushing, the Tester on the pushed commit.
- **The gate** (replaces the merge step of `mergeAgentPullRequest`): one merge at a time per workspace (a lock); inside
  the lock, merge the current base into the reviewed commit locally, run the verify commands, then merge on GitHub
  pinned to that commit (`sha` on the merge call). Outcomes: merged; verify failed or conflict → back to the Builder
  (a rework round, not a failure); head moved since review → back to the Reviewer; policy says a person merges →
  ready to merge.
- `mergeDecision`: automatic modes need verify commands that passed at the gate, plus CI when the repo has it
  (`lib/ci-gate.ts`). With no verify commands, automatic modes are unavailable and Settings says why. Manual merge
  still works and shows the verify result on the PR row.
- The Get started checklist (`lib/setup-status.ts`) gains "Tell agents how to check the project works".

**Acceptance.** Unit tests for the decision matrix and the gate's outcomes; migration; Settings UI; one smoke run where
the base moves under a reviewed PR and the gate catches it.

---

## 4. Simpler limits and notifications

- Replace the six monthly budgets per agent (`agents.monthly_budget_cents`) with **two numbers per workspace**: a cap
  per card run and a monthly cap. Checked where the budget is checked today (`lib/agent-pipeline.ts`); a run that
  hits one stops as `stopped` with the reason and a notification. Plan routes keep the max turns per stage.
- Browser notifications (Notifications API, permission asked from the bell) for ready to merge, needs your answer,
  stopped at a cap, failed. An outbound webhook comes later, if asked for.

**Acceptance.** Unit tests for the caps; the cap reason in the agent log.

---

## 5. Remove and simplify

Each line is its own PR; ask the owner before deleting.

| What | Why | Note |
| --- | --- | --- |
| S3 import (`scripts/import-s3.mjs`, `npm run storage:import-s3`, `@aws-sdk/client-s3`) | One-time migration from the hosted version. | The heaviest dependency. Confirm no data is left first. |
| The `cn` package | Duplicates `cn()` in `lib/utils.ts`. | Point `components/ui/*` at `@/lib/utils`. |
| ~~Remote sandbox mode~~ | **Kept** by the owner's decision (2026-12-17). | Revisit later; link captures are remote-only. |
| Per-agent permissions and the Trust Score (`lib/agent-trust.ts`, trust panel, AI trust reviews) | With a worktree, a sandbox and a protected branch, the real limits are the environment; a permission matrix mostly blocks agents. | Keep the path guards and the protected paths: those are environment, not permissions. |
| AI review of uploaded skills | Uploaded skills are text the agents read, scanned by deterministic rules already. | Keep the rule scan. |
| The six-agent pipeline's leftovers | Part 1. | Security and Lead prompts, stages, live-process steps, docs. |
| **Brain** (decided: remove) | ~6,000 lines: notes, signals, librarian, proposals; not used. | Remove the page, Remember this, the rejection prompt, signals, librarian, proposals, memory settings, `search_memory` / `read_memory` and the Memory prompt block. Tables stay (unused) until a later migration; `.techteam/` stays a protected path. With the worktree, agents read the repository's own AGENTS.md / CLAUDE.md instead. After part 1. |
| Housekeeping (owner, not code) | 44 local branches, stale `.claude/worktrees/`. | Delete merged branches; refresh docs/status.md. |

AI settings get progressive disclosure: one recommended route (the Claude plan when Claude Code is found, else one API
key), with other companies, the fallback order and automatic failover under "Advanced". No behavior change.

---

## 6. Later

- **Finder**: a scheduled function (off by default) that proposes cards from signals TechTeam already reads (failing
  CI on the default branch, open issues without a card, stale agent PRs). Proposed cards never run until accepted;
  capped per day, deduped by source, text scanned. Sentry and PostHog afterwards.
- **Card linting before a run**: the Planner's checks (checkable criteria, size, `Blocked by`) offered on the card
  before Run, so a card is fixed before it costs anything.
- **Dependencies between cards** (`Blocked by`) and more than one card in flight per workspace.
- Restore a removed card; edit the workspace's name and icon; delete a workspace (typed confirmation, never touches
  GitHub); refresh the repository's default branch and visibility.

## Not in scope

Multi-user hosting, a desktop installer, replacing Inngest, creating GitHub issues from app cards.

## Order

1. Removals that cost nothing: S3, `cn`, housekeeping.
2. Part 2 (worktree) and part 3 (gate): the base the Builder and the Tester need.
3. Part 1 (four agents, difficulty → tier).
4. Part 4 (caps, notifications), then the rest of part 5 one PR at a time (Brain included).
5. Part 6.
