import "server-only";

import { and, desc, eq, or, sql } from "drizzle-orm";

import { agentRuns, db, pullRequests, tasks, workspaces, type PullRequestRow, type Workspace } from "@/db";
import { RISK_LEVELS, isActiveRun, type RiskLevel, type RunStatus } from "@/lib/agent-run-config";
import { createRun, finishRun, placeTask, replaceWaitingRuns, runningPreviewUrl } from "@/lib/agent-runs";
import { getAgentRow, logAgentActivity, taskKeyPrefix } from "@/lib/agents";
import { createAgentTask } from "@/lib/board";
import { GithubError, getCommitChecks, getGithubAccount, getGithubToken, getPullRequest, mergePullRequest } from "@/lib/github";
import { gateGitTarget, mergeBaseIntoHead, removeGateWorktree, worktreeArchive } from "@/lib/git-workspace";
import {
  buildGate,
  conflictMessage,
  gateLine,
  gateOf,
  headMoved,
  headMovedMessage,
  notVerifiedMessage,
  notVerifiedReason,
  outcomeLine,
  unverifiedAction,
  verifyFailedMessage,
  type GateResult,
  type MergeGate,
} from "@/lib/merge-gate";
import { pickContinuedPullRequest } from "@/lib/pull-request-continuation";
import { notify } from "@/lib/notifications";
import { allowInstallScriptsOf, sandboxCommandsOf, sandboxReport } from "@/lib/sandbox/config";
import { gateSandboxKey, removeGateSandbox, runRepoCommand, sandboxAvailable } from "@/lib/sandbox";
import { stopPullRequestPreviews } from "@/lib/sandbox/preview";
import { noreplyEmail } from "@/lib/user-identity";
import { verifyCommandsOf } from "@/lib/verify-config";

/**
 * Agent pull requests: merging (automatically after review + tests, or from the Pull Requests page), the tester's
 * follow-up card when a merge is blocked by a conflict or a failing build, carrying a pull request over to the next
 * run (a rerun of its card, or the run of its follow-up card) and keeping state in step with GitHub.
 */

type PrWorkspace = Pick<Workspace, "id" | "name" | "ownerId" | "githubRepoFullName">;

export type MergeOutcome =
  /** `note` says what the merge did not have (e.g. "Not verified: …"), for a manual merge. */
  | { status: "merged"; note?: string }
  /** Not decidable yet (mergeability being computed, checks running, another merge of the workspace in progress). */
  | { status: "pending"; reason: string }
  /** Conflict or failing build or checks: the tester filed a follow-up card. */
  | { status: "blocked"; reason: string; followUpKey: string | null }
  /** An automatic merge that couldn't be verified here: it waits for the owner instead of going ahead. */
  | { status: "unverified"; reason: string }
  | { status: "error"; reason: string };

async function loadWorkspace(workspaceId: number) {
  const [row] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
  return row ?? null;
}

/**
 * One merge at a time per workspace: a Postgres advisory lock held by a transaction that does nothing else. It is
 * released when the transaction ends, on every path (return, throw, a dropped connection). Not acquired: `held` false.
 */
async function withMergeLock<T>(workspaceId: number, work: () => Promise<T>): Promise<{ held: true; value: T } | { held: false }> {
  return db.transaction(async (tx) => {
    const rows = (await tx.execute(sql`select pg_try_advisory_xact_lock(hashtext('merge-gate'), ${workspaceId}) as locked`)) as unknown as { locked: boolean }[];
    if (!rows[0]?.locked) return { held: false } as const;
    return { held: true, value: await work() } as const;
  });
}

async function commitAuthor(ownerId: number) {
  const account = await getGithubAccount(ownerId);
  return account ? { name: account.login, email: noreplyEmail({ githubUserId: account.githubUserId, login: account.login }) } : null;
}

async function saveGate(pullRequestId: number, gate: MergeGate) {
  await db.update(pullRequests).set({ gate, updatedAt: new Date() }).where(eq(pullRequests.id, pullRequestId));
}

/**
 * The merge gate (docs/improvement-plan.md part 3). Merges an agent pull request, for automatic and manual merges
 * alike, one at a time per workspace. Inside the lock: GitHub must still say it can be merged with CI green, its
 * head must be the commit the Tester tested and the Reviewer approved, the workspace's verify commands must pass on
 * that commit with the current base merged in (when the sandbox can run them), and only then the merge on GitHub is
 * pinned to that commit (`sha`), so a push during the checks can't ride in. `automatic`: an unverifiable change
 * waits for the owner instead of merging.
 */
export async function mergeAgentPullRequest(pr: PullRequestRow, options: { automatic?: boolean } = {}): Promise<MergeOutcome> {
  const workspace = await loadWorkspace(pr.workspaceId);
  if (!workspace) return { status: "error", reason: "Workspace not found." };
  const token = await getGithubToken(workspace.ownerId).catch(() => null);
  if (!token) return { status: "error", reason: "Reconnect GitHub to merge." };

  try {
    const locked = await withMergeLock(workspace.id, () => mergeInLock(workspace, pr, token, options.automatic ?? false));
    if (!locked.held) return { status: "pending", reason: "Another pull request of this workspace is being merged." };
    return locked.value;
  } catch (error) {
    console.error("[pull-requests] merge failed", error);
    return { status: "error", reason: "The merge failed. Please try again." };
  }
}

async function mergeInLock(workspace: Workspace, pr: PullRequestRow, token: string, automatic: boolean): Promise<MergeOutcome> {
  const repo = workspace.githubRepoFullName;

  try {
    const live = await getPullRequest(token, repo, pr.number);
    if (live.merged) {
      await completeMerge(workspace, pr);
      return { status: "merged" };
    }
    if (live.state === "closed") {
      await closeWithoutMerge(pr);
      return { status: "error", reason: "The pull request was closed on GitHub." };
    }
    // The commit that was tested and reviewed (a pull request from before it was recorded: whatever it is now).
    const pinned = pr.reviewedHeadSha ?? live.headSha;
    if (headMoved(pr.reviewedHeadSha, live.headSha)) return refuseMovedHead(pr, pinned, live.headSha);

    if (live.mergeable === null) return { status: "pending", reason: "GitHub is still checking whether the pull request can be merged." };
    if (live.mergeable === false || live.mergeableState === "dirty") {
      return blockMerge(workspace, pr, `Merge conflict: ${pr.headBranch} conflicts with ${pr.baseBranch}.`);
    }

    const checks = await getCommitChecks(token, repo, pinned);
    if (checks.state === "failure") {
      const failed = checks.checks.filter((c) => c.status === "completed" && c.conclusion && !["success", "neutral", "skipped"].includes(c.conclusion));
      return blockMerge(
        workspace,
        pr,
        `Build failed: ${failed.map((c) => `${c.name} (${c.conclusion})`).join(", ")}.`,
        failed.map((c) => `- ${c.name}: ${c.conclusion}${c.url ? ` — ${c.url}` : ""}`).join("\n")
      );
    }
    if (checks.state === "pending") return { status: "pending", reason: "CI checks are still running." };

    const verified = await verifyAgainstBase(workspace, pr, token, pinned, automatic);
    if (verified.kind === "stop") return verified.outcome;

    try {
      await mergePullRequest(token, repo, pr.number, { title: `${pr.title} (#${pr.number})`, sha: pinned });
    } catch (error) {
      // 409: the head moved after we looked (during the checks, say). Not a merge conflict: nothing to fix, run again.
      if (error instanceof GithubError && error.status === 409) return refuseMovedHead(pr, pinned, null);
      throw error;
    }
    await completeMerge(workspace, pr);
    return verified.note ? { status: "merged", note: verified.note } : { status: "merged" };
  } catch (error) {
    if (error instanceof GithubError && error.status === 401) return { status: "error", reason: "GitHub rejected the token. Reconnect GitHub." };
    // 405: not mergeable (e.g. branch protection).
    if (error instanceof GithubError && error.status === 405) {
      return blockMerge(workspace, pr, `GitHub refused the merge: ${error.message}`);
    }
    console.error("[pull-requests] merge failed", error);
    return { status: "error", reason: "The merge failed. Please try again." };
  }
}

/** The branch changed after the review: no merge and no follow-up card; the owner runs the card again. */
async function refuseMovedHead(pr: PullRequestRow, reviewed: string, live: string | null): Promise<MergeOutcome> {
  const reason = live ? headMovedMessage(reviewed, live) : `The branch changed while it was being merged. Run the card again so the agents test and review the new commit.`;
  await saveGate(pr.id, buildGate({ at: new Date(), outcome: "head_moved", base: pr.baseBranch, head: reviewed, reason }));
  await db.update(pullRequests).set({ mergeError: reason, updatedAt: new Date() }).where(eq(pullRequests.id, pr.id));
  return { status: "error", reason };
}

/**
 * The verify step: merges the current base into the reviewed commit in a temporary worktree and runs every verify
 * command on the result in the sandbox. `proceed` carries what to say about the merge; `stop` is the outcome (a
 * conflict or a failing check files the follow-up card like a failing CI). The worktree and the gate's sandbox
 * volume are removed on every path.
 */
async function verifyAgainstBase(
  workspace: Workspace,
  pr: PullRequestRow,
  token: string,
  head: string,
  automatic: boolean
): Promise<{ kind: "proceed"; note: string | null } | { kind: "stop"; outcome: MergeOutcome }> {
  const base = pr.baseBranch;
  const checks = verifyCommandsOf(workspace.verifyCommands);
  const reason = notVerifiedReason({ checks, sandboxEnabled: workspace.sandboxEnabled, sandboxReady: checks && workspace.sandboxEnabled ? await sandboxAvailable() : false });
  if (reason || !checks) {
    const why = reason ?? "no checks are set (Settings → Checks)";
    await saveGate(pr.id, buildGate({ at: new Date(), outcome: "not_verified", base, head, reason: why }));
    if (unverifiedAction(automatic) === "wait_for_owner") return { kind: "stop", outcome: { status: "unverified", reason: notVerifiedMessage(why) } };
    return { kind: "proceed", note: notVerifiedMessage(why) };
  }

  const target = gateGitTarget({ workspaceId: workspace.id, repo: workspace.githubRepoFullName, token, author: await commitAuthor(workspace.ownerId) });
  try {
    const merged = await mergeBaseIntoHead(target, { head, defaultBranch: base });
    if (merged.kind === "missing") return { kind: "stop", outcome: { status: "error", reason: merged.error } };
    if (merged.kind === "conflict") {
      const reason = conflictMessage(pr.headBranch, base, merged.files);
      await saveGate(pr.id, buildGate({ at: new Date(), outcome: "conflict", base, baseSha: merged.baseSha, head, reason }));
      return { kind: "stop", outcome: await blockMerge(workspace, pr, reason) };
    }

    const commands = sandboxCommandsOf(workspace.sandboxCommands);
    const results: GateResult[] = [];
    for (const check of checks) {
      const run = await runRepoCommand({
        source: () => worktreeArchive(target),
        runId: 0,
        key: gateSandboxKey(workspace.id),
        install: commands?.install ?? null,
        allowScripts: allowInstallScriptsOf(workspace.sandboxCommands),
        command: check.command,
      });
      const passed = run.exitCode === 0 && !run.timedOut && run.failedStep === null;
      // Only the outcome line is kept, never the output.
      results.push({ label: check.label, passed, line: outcomeLine(sandboxReport(run)) });
      if (!passed) break;
    }
    const failed = results.find((r) => !r.passed);
    const gate = buildGate({ at: new Date(), outcome: failed ? "verify_failed" : "verified", base, baseSha: merged.baseSha, head, results });
    await saveGate(pr.id, gate);
    if (failed) return { kind: "stop", outcome: await blockMerge(workspace, pr, verifyFailedMessage(base, failed)) };
    return { kind: "proceed", note: null };
  } catch (error) {
    console.error("[pull-requests] the merge gate couldn't run the checks", error);
    return { kind: "stop", outcome: { status: "error", reason: "The checks couldn't run before merging. Try again." } };
  } finally {
    await removeGateWorktree(target);
    await removeGateSandbox(workspace.id);
  }
}

async function completeMerge(workspace: PrWorkspace, pr: PullRequestRow) {
  const now = new Date();
  await db
    .update(pullRequests)
    .set({ state: "merged", mergedAt: now, mergeError: null, updatedAt: now })
    .where(eq(pullRequests.id, pr.id));
  await stopPullRequestPreviews(workspace.id, pr.number, "The pull request was merged.");
  if (pr.taskId) await placeTask(workspace.id, pr.taskId, "done", null);
  // The Tester's follow-up card (conflict or failing build) was about this merge: it's done too.
  if (pr.followUpTaskId && pr.followUpTaskId !== pr.taskId) await placeTask(workspace.id, pr.followUpTaskId, "done", null);
  if (pr.runId) await finishRun(pr.runId, "completed");
  const tester = await getAgentRow(workspace.id, "tester");
  if (tester) {
    await logAgentActivity({
      workspaceId: workspace.id,
      agentId: tester.id,
      kind: "pull_request",
      title: `Merged PR #${pr.number}`,
      detail: pr.title,
      taskId: pr.taskId,
    });
  }
}

/**
 * A pull request closed on GitHub without merging (TechTeam never closes one itself): its run ends.
 */
async function closeWithoutMerge(pr: PullRequestRow) {
  await db.update(pullRequests).set({ state: "closed", updatedAt: new Date() }).where(eq(pullRequests.id, pr.id));
  await stopPullRequestPreviews(pr.workspaceId, pr.number, "The pull request was closed.");
  if (pr.runId) {
    const [run] = await db.select({ status: agentRuns.status }).from(agentRuns).where(eq(agentRuns.id, pr.runId));
    if (run && (run.status === "awaiting_merge" || isActiveRun(run.status as RunStatus))) {
      await finishRun(pr.runId, "failed", "The pull request was closed on GitHub without merging.");
    }
  }
}

/**
 * The merge can't happen: the tester files a follow-up card in Todo (on the board only, no GitHub issue) so the
 * problem gets picked up like any other task. One follow-up per pull request.
 */
async function blockMerge(workspace: PrWorkspace, pr: PullRequestRow, reason: string, details = ""): Promise<MergeOutcome> {
  const prefix = taskKeyPrefix(workspace.name);
  let followUpKey: string | null = null;

  if (pr.followUpTaskId) {
    const [existing] = await db.select({ number: tasks.number }).from(tasks).where(eq(tasks.id, pr.followUpTaskId));
    followUpKey = existing ? `${prefix}-${existing.number}` : null;
  } else {
    const [origin] = pr.taskId ? await db.select({ number: tasks.number, title: tasks.title }).from(tasks).where(eq(tasks.id, pr.taskId)) : [];
    const originKey = origin ? `${prefix}-${origin.number}` : null;
    const title = `Fix merge of PR #${pr.number}: ${reason.split(":")[0]}`;
    const description = [
      `The Tester couldn't merge [PR #${pr.number}](${pr.url}) (\`${pr.headBranch}\` → \`${pr.baseBranch}\`)${originKey ? ` for ${originKey}` : ""}.`,
      `**Reason:** ${reason}`,
      details,
      `**Expected:** the branch merges cleanly into \`${pr.baseBranch}\` with every check passing.`,
      `Running this card continues on \`${pr.headBranch}\` and PR #${pr.number}: the Developer brings \`${pr.baseBranch}\` into the branch and resolves the conflicts (or fixes the build), and the pull request is reviewed and tested again. When it merges, ${originKey ?? "the original card"} and this card are done.`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const tester = await getAgentRow(workspace.id, "tester");
    const created = await createAgentTask(workspace, { type: "bug", title, description, priority: "high", labels: ["bug", "merge"] });
    followUpKey = `${prefix}-${created.number}`;
    await db.update(pullRequests).set({ followUpTaskId: created.id }).where(eq(pullRequests.id, pr.id));
    if (tester) {
      await logAgentActivity({
        workspaceId: workspace.id,
        agentId: tester.id,
        kind: "issue_filed",
        title: `Filed ${followUpKey}`,
        detail: reason,
        taskId: created.id,
      });
    }
  }

  await db.update(pullRequests).set({ mergeError: reason, updatedAt: new Date() }).where(eq(pullRequests.id, pr.id));
  if (pr.runId) await finishRun(pr.runId, "failed", `Merge blocked. ${reason}${followUpKey ? ` Follow-up: ${followUpKey}.` : ""}`);
  await notify(workspace.id, {
    kind: "merge_blocked",
    title: `PR #${pr.number} couldn't be merged`,
    body: `${reason}${followUpKey ? ` The Tester filed ${followUpKey}: run it and the agents fix this pull request.` : ""}`,
    href: `/dashboard/${workspace.id}/pull-requests`,
    taskId: pr.taskId,
  });
  return { status: "blocked", reason, followUpKey };
}

/** The run's pull request (for the pipeline's auto-merge step). */
export async function getRunPullRequest(runId: number) {
  const [row] = await db.select().from(pullRequests).where(eq(pullRequests.runId, runId));
  return row ?? null;
}

/**
 * A new run takes over an open pull request: it works on the same branch and PR, whose review and test verdicts start
 * over. (openPullRequest then finds it by run id and reuses it, as in a rework round.) The last merge error stays
 * until then: the new run's brief says why the merge failed.
 */
export async function adoptPullRequest(pullRequestId: number, runId: number) {
  await db
    .update(pullRequests)
    .set({ runId, reviewStatus: "pending", testStatus: "pending", risk: null, reviewedHeadSha: null, gate: null, updatedAt: new Date() })
    .where(eq(pullRequests.id, pullRequestId));
}

/**
 * The open pull request a board card works on (Merge on the card, reruns): its own newest one, else the one it is the
 * follow-up card of (pickContinuedPullRequest).
 */
export async function getTaskOpenPullRequest(workspaceId: number, taskId: number) {
  if (!Number.isSafeInteger(taskId)) return null;
  const rows = await db
    .select()
    .from(pullRequests)
    .where(
      and(
        eq(pullRequests.workspaceId, workspaceId),
        eq(pullRequests.state, "open"),
        or(eq(pullRequests.taskId, taskId), eq(pullRequests.followUpTaskId, taskId))
      )
    );
  return pickContinuedPullRequest(taskId, rows)?.pr ?? null;
}

/**
 * Creates a run on a card (Run on the board, auto pickup). When the card has an open pull request, or is the
 * follow-up card of one, the run continues on its branch and PR (getRerunPullRequest, adoptPullRequest) and earlier
 * runs waiting on that PR end as replaced. Refused while another card's run works on the same PR.
 */
export async function createCardRun(
  workspace: PrWorkspace,
  input: { taskId: number; trigger: "manual" | "auto"; createdById?: number | null }
): Promise<{ ok: true; runId: number; pullRequest: number | null } | { ok: false; error: string }> {
  const openPr = await getRerunPullRequest(workspace, input.taskId);
  if (openPr?.runId) {
    const [current] = await db.select({ status: agentRuns.status, taskId: agentRuns.taskId }).from(agentRuns).where(eq(agentRuns.id, openPr.runId));
    if (current && isActiveRun(current.status as RunStatus)) {
      const [card] = await db.select({ number: tasks.number }).from(tasks).where(eq(tasks.id, current.taskId));
      const key = card ? `${taskKeyPrefix(workspace.name)}-${card.number}` : "another card";
      return { ok: false, error: `The agents are already working on PR #${openPr.number} (${key}). Wait for that run, or stop it first.` };
    }
  }
  const run = await createRun({ workspaceId: workspace.id, ...input, branch: openPr?.headBranch ?? null });
  // Another run started on this card meanwhile, maybe on the owner's other computer.
  if (!run) return { ok: false, error: "The agents are already working on this card. Wait for that run, or stop it first." };
  if (openPr) {
    await adoptPullRequest(openPr.id, run.id);
    await replaceWaitingRuns([...new Set([input.taskId, openPr.taskId ?? input.taskId])], run.id);
  }
  return { ok: true, runId: run.id, pullRequest: openPr?.number ?? null };
}

/**
 * A user's Merge (Pull Requests page or board card): only for PRs that passed review and tests, then the same checks
 * as auto-merge (mergeable, CI green). A conflict or failing build makes the Tester file a follow-up card instead.
 */
export async function mergeManually(pr: PullRequestRow): Promise<{ ok: true; note?: string } | { ok: false; error: string }> {
  if (pr.state !== "open") return { ok: false, error: "This pull request is no longer open." };
  if (pr.reviewStatus !== "approved" || pr.testStatus !== "passed") {
    return { ok: false, error: "Only pull requests that passed review and tests can be merged here. Merge others on GitHub." };
  }
  const outcome = await mergeAgentPullRequest(pr);
  switch (outcome.status) {
    case "merged":
      return outcome.note ? { ok: true, note: outcome.note } : { ok: true };
    case "pending":
      return { ok: false, error: `${outcome.reason} Try again in a moment.` };
    case "blocked":
      return { ok: false, error: `${outcome.reason}${outcome.followUpKey ? ` The Tester filed ${outcome.followUpKey} in Todo: run it and the agents fix this pull request.` : ""}` };
    case "unverified":
    case "error":
      return { ok: false, error: outcome.reason };
  }
}

/** An owner-scoped pull request (for the Merge action). */
export async function getWorkspacePullRequest(workspaceId: number, id: number) {
  if (!Number.isSafeInteger(id)) return null;
  const [row] = await db
    .select()
    .from(pullRequests)
    .where(and(eq(pullRequests.workspaceId, workspaceId), eq(pullRequests.id, id)));
  return row ?? null;
}

/** Re-reads one open pull request on GitHub and applies a merge or close done there. Returns whether it's still open. */
async function refreshPullRequest(workspace: PrWorkspace, pr: PullRequestRow, token: string) {
  const live = await getPullRequest(token, workspace.githubRepoFullName, pr.number);
  if (live.merged) await completeMerge(workspace, pr);
  else if (live.state === "closed") await closeWithoutMerge(pr);
  return !live.merged && live.state !== "closed";
}

/**
 * Picks up merges and closes done on GitHub directly, so the page and board don't show stale state.
 * Returns how many pull requests changed (the board reloads when any did).
 */
export async function refreshOpenPullRequests(workspace: PrWorkspace) {
  const open = await db
    .select()
    .from(pullRequests)
    .where(and(eq(pullRequests.workspaceId, workspace.id), eq(pullRequests.state, "open")));
  if (!open.length) return 0;
  const token = await getGithubToken(workspace.ownerId).catch(() => null);
  if (!token) return 0;
  const stillOpen = await Promise.all(
    open.map(async (pr) => {
      try {
        return await refreshPullRequest(workspace, pr, token);
      } catch (error) {
        console.warn(`[pull-requests] refresh of #${pr.number} failed`, error);
        return true;
      }
    })
  );
  return stillOpen.filter((isOpen) => !isOpen).length;
}

/**
 * The open pull request a run of the card continues on (its own, or the one it is the follow-up card of) — checked on
 * GitHub first, since it may have been closed or merged there (that change is applied, and null returned, so the run
 * starts a fresh branch).
 */
export async function getRerunPullRequest(workspace: PrWorkspace, taskId: number) {
  const pr = await getTaskOpenPullRequest(workspace.id, taskId);
  if (!pr) return null;
  const token = await getGithubToken(workspace.ownerId).catch(() => null);
  if (!token) return null;
  try {
    return (await refreshPullRequest(workspace, pr, token)) ? pr : null;
  } catch (error) {
    console.warn(`[pull-requests] rerun check of #${pr.number} failed`, error);
    return null;
  }
}

export type PullRequestView = {
  id: number;
  number: number;
  url: string;
  title: string;
  headBranch: string;
  baseBranch: string;
  state: "open" | "merged" | "closed";
  /** The Reviewer's decision. */
  reviewStatus: "pending" | "approved" | "changes_requested";
  /** The final risk rating (the Reviewer's, raised to the floor); null until reviewed. */
  risk: RiskLevel | null;
  testStatus: "pending" | "passed" | "failed";
  mergeError: string | null;
  /** What the merge gate last saw (checks on the current base, head moved …), shown on the row. */
  gate: { text: string; tone: "pass" | "fail" | "neutral" } | null;
  /** Merge is offered once the tests passed and the Reviewer approved. */
  canMerge: boolean;
  task: { key: string; title: string } | null;
  runStatus: RunStatus | null;
  /** The public URL of the run's preview while it's running, else null. */
  previewUrl: string | null;
  createdAt: string;
  mergedAt: string | null;
};

export async function listPullRequests(workspace: Pick<Workspace, "id" | "name">): Promise<PullRequestView[]> {
  const rows = await db
    .select({ pr: pullRequests, taskNumber: tasks.number, taskTitle: tasks.title, runStatus: agentRuns.status, preview: agentRuns.preview })
    .from(pullRequests)
    .leftJoin(tasks, eq(tasks.id, pullRequests.taskId))
    .leftJoin(agentRuns, eq(agentRuns.id, pullRequests.runId))
    .where(eq(pullRequests.workspaceId, workspace.id))
    .orderBy(desc(pullRequests.createdAt))
    .limit(100);
  const prefix = taskKeyPrefix(workspace.name);
  return rows.map(({ pr, taskNumber, taskTitle, runStatus, preview }) => ({
    id: pr.id,
    number: pr.number,
    url: pr.url,
    title: pr.title,
    headBranch: pr.headBranch,
    baseBranch: pr.baseBranch,
    state: pr.state as PullRequestView["state"],
    reviewStatus: pr.reviewStatus as PullRequestView["reviewStatus"],
    risk: (RISK_LEVELS as readonly string[]).includes(pr.risk ?? "") ? (pr.risk as RiskLevel) : null,
    testStatus: pr.testStatus as PullRequestView["testStatus"],
    mergeError: pr.mergeError,
    gate: gateLine(gateOf(pr.gate)),
    canMerge: pr.state === "open" && pr.reviewStatus === "approved" && pr.testStatus === "passed",
    task: taskNumber !== null && taskTitle !== null ? { key: `${prefix}-${taskNumber}`, title: taskTitle } : null,
    runStatus: (runStatus as RunStatus | null) ?? null,
    previewUrl: pr.state === "open" ? runningPreviewUrl(preview) : null,
    createdAt: pr.createdAt.toISOString(),
    mergedAt: pr.mergedAt?.toISOString() ?? null,
  }));
}

