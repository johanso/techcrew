import path from "node:path";

import { isLockfile, isManifestPath, isProtectedPath } from "@/lib/repo-paths";

/**
 * The Developer's local git working copy (lib/git-workspace.ts), as pure rules: where the clone and the worktrees live,
 * how git is called without the token ever reaching argv, a remote URL, a file or a log, which branch a round may push
 * to, the commit message, and what a merge of the default branch does with each conflict. Tested.
 */

/** The environment variable that carries the owner's GitHub token to git's credential helper (and nowhere else). */
export const GIT_TOKEN_ENV = "TECHTEAM_GIT_TOKEN";

/**
 * git's credential helper: a shell function that answers `get` with the token from the environment. The token is
 * expanded by the helper's shell at request time, so argv only ever holds the variable's name.
 */
export const CREDENTIAL_HELPER = `!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$${GIT_TOKEN_ENV}"; }; f`;

/**
 * Settings on every git call: the owner's own credential helpers are cleared first (an empty value resets the list),
 * then ours; files are checked out byte for byte (no CRLF conversion on Windows), long paths work on Windows, and git
 * never prompts or runs a filesystem monitor.
 */
const CONFIG = [
  "credential.helper=",
  `credential.helper=${CREDENTIAL_HELPER}`,
  "core.autocrlf=false",
  "core.longpaths=true",
  "core.fsmonitor=false",
  "gc.auto=0",
  "advice.detachedHead=false",
];

/** The argv of one git call: our settings, then the command's own arguments. Never contains a secret. */
export function gitArgs(args: readonly string[]): string[] {
  return [...CONFIG.flatMap((setting) => ["-c", setting]), ...args];
}

// The child's environment: only what git and its helper's shell need to start, nothing else from ours.
const ENV_KEYS = ["PATH", "Path", "HOME", "USERPROFILE", "SYSTEMROOT", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LANG", "PATHEXT", "ComSpec"];

/**
 * The environment of one git call (an allowlist, like childEnv in lib/cli): no prompt, no system config, the owner's
 * global config replaced by an empty file of ours, the token (when given) only in GIT_TOKEN_ENV, and an index file for
 * the sandbox's snapshot (GIT_INDEX_FILE).
 */
export function gitEnv(
  base: Partial<NodeJS.ProcessEnv>,
  options: { token?: string | null; globalConfig: string; indexFile?: string; author?: GitAuthor | null }
): NodeJS.ProcessEnv {
  // NODE_ENV only because Node's type requires it; git ignores it.
  const env: NodeJS.ProcessEnv = { NODE_ENV: process.env.NODE_ENV };
  for (const key of ENV_KEYS) if (base[key]) env[key] = base[key];
  env.GIT_TERMINAL_PROMPT = "0";
  env.GCM_INTERACTIVE = "never";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = options.globalConfig;
  if (options.token) env[GIT_TOKEN_ENV] = options.token;
  if (options.indexFile) env.GIT_INDEX_FILE = options.indexFile;
  if (options.author) {
    env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = options.author.name;
    env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = options.author.email;
  }
  return env;
}

export type GitAuthor = { name: string; email: string };

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** The repository's clone URL: plain https, never with credentials in it. Throws on a name that isn't owner/repo. */
export function remoteUrl(fullName: string) {
  if (!REPO_NAME.test(fullName) || fullName.includes("..")) throw new Error(`Not a repository name: ${fullName}`);
  return `https://github.com/${fullName}.git`;
}

/** Where the workspace's bare partial clone and the runs' worktrees live, under the data dir. */
export const reposRoot = (dataDir: string) => path.join(dataDir, "repos");
export const worktreesRoot = (dataDir: string) => path.join(dataDir, "worktrees");
export const repoDir = (dataDir: string, workspaceId: number) => path.join(reposRoot(dataDir), `${workspaceId}.git`);
export const worktreeDir = (dataDir: string, runId: number) => path.join(worktreesRoot(dataDir), String(runId));
/** The empty file git reads as its global config (GIT_CONFIG_GLOBAL), so the owner's settings and hooks never apply. */
export const globalConfigFile = (dataDir: string) => path.join(reposRoot(dataDir), "gitconfig");

/** A run's worktree folder name back to its run id (the sweeper), or null for anything else. */
export function worktreeRunId(name: string): number | null {
  return /^[1-9]\d{0,9}$/.test(name) ? Number(name) : null;
}

/**
 * The run's local branch in the worktree. Its own name, never the agent branch's: two worktrees can't hold one branch,
 * and a rerun on the same agent branch gets a fresh worktree while the old one may still be on disk.
 */
export const localBranch = (runId: number) => `techteam/run-${runId}`;

const SAFE_REF = /^[A-Za-z0-9._\/-]+$/;

/**
 * The refspec a round pushes with, or why it may not push: only the run's own `agent/…` branch, never the default
 * branch or anything outside agent/.
 */
export function pushRefspec(branch: string | null, defaultBranch: string): { ok: true; refspec: string } | { ok: false; error: string } {
  if (!branch) return { ok: false, error: "The run has no working branch." };
  const valid =
    branch.startsWith("agent/") &&
    SAFE_REF.test(branch) &&
    !branch.includes("..") &&
    !branch.includes("//") &&
    !branch.endsWith("/") &&
    !branch.endsWith(".lock");
  if (!valid) return { ok: false, error: `Refused to push to ${branch}: agents push only to their own agent/ branch.` };
  if (branch === defaultBranch) return { ok: false, error: `Refused to push to ${branch}: it is the default branch.` };
  return { ok: true, refspec: `HEAD:refs/heads/${branch}` };
}

const SUBJECT_MAX = 72;
const BODY_MAX = 2000;

/** One round's commit message: the card's key and title, then the Developer's summary. */
export function roundCommitMessage(input: { key: string; title: string; summary: string | null }) {
  const subject = `${input.key}: ${input.title.replace(/\s+/g, " ").trim()}`;
  const clipped = subject.length > SUBJECT_MAX ? `${subject.slice(0, SUBJECT_MAX - 1)}…` : subject;
  const summary = input.summary?.trim() ?? "";
  return summary ? `${clipped}\n\n${summary.length > BODY_MAX ? `${summary.slice(0, BODY_MAX)}…` : summary}` : clipped;
}

/** The merge commit's message, as git writes it. */
export const mergeMessage = (defaultBranch: string, branch: string) => `Merge branch '${defaultBranch}' into ${branch}`;

// ── Merging the default branch ────────────────────────────────────────────────

/** Above this many conflicted files, merge_default_branch refuses and the owner merges by hand. */
export const MERGE_CONFLICTS_MAX = 20;

/**
 * What happens to one conflicted file: `lockfile` takes the default branch's version (lockfiles are regenerated, never
 * merged by hand), `agent` is left with markers for the Developer, `refused` stops the merge with a reason.
 */
export type ConflictRoute = { route: "lockfile" } | { route: "agent" } | { route: "refused"; reason: string };

export function routeConflict(filePath: string, dependencies: boolean, binary: boolean): ConflictRoute {
  if (isProtectedPath(filePath) || isProtectedPath(filePath.toLowerCase())) {
    return { route: "refused", reason: `${filePath} is protected (CI workflows, env files, git internals and TechTeam's folder), so agents can't merge it` };
  }
  if (isLockfile(filePath)) return { route: "lockfile" };
  if (binary) return { route: "refused", reason: `${filePath} is a binary file, which agents can't merge` };
  if (isManifestPath(filePath) && !dependencies) {
    return { route: "refused", reason: `${filePath} is a dependency manifest, and the Developer changes dependencies only when the workspace's sandbox is on` };
  }
  return { route: "agent" };
}

/** The plan for a merge that stopped on conflicts: refuse it all, or the lockfiles to take and the files to resolve. */
export function planConflicts(
  conflicts: readonly { path: string; binary: boolean }[],
  dependencies: boolean
): { ok: true; lockfiles: string[]; toResolve: string[] } | { ok: false; reason: string } {
  if (conflicts.length > MERGE_CONFLICTS_MAX) return { ok: false, reason: `${conflicts.length} files conflict (more than ${MERGE_CONFLICTS_MAX})` };
  const lockfiles: string[] = [];
  const toResolve: string[] = [];
  for (const conflict of conflicts) {
    const route = routeConflict(conflict.path, dependencies, conflict.binary);
    if (route.route === "refused") return { ok: false, reason: route.reason };
    (route.route === "lockfile" ? lockfiles : toResolve).push(conflict.path);
  }
  return { ok: true, lockfiles, toResolve };
}

// git writes "<<<<<<< ours-label" and ">>>>>>> theirs-label" (always with a label); "=======" alone is too common.
const MARKER = /^(<{7}|>{7}|\|{7}) /m;

/** The file still has git's conflict markers. */
export const hasConflictMarkers = (text: string) => MARKER.test(text);

/** Git's heuristic for binary content: a NUL byte in the first 8000 bytes. */
export const isBinary = (bytes: Uint8Array) => bytes.subarray(0, 8000).includes(0);

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** merge_default_branch stopped on conflicts the Developer resolves with its file tools. The first line is what the agent log keeps. */
export function conflictsReport(input: { defaultBranch: string; branch: string; toResolve: string[]; lockfiles: string[]; canAddDependency: boolean; resumed?: boolean }) {
  const { defaultBranch, toResolve } = input;
  const first = input.resumed
    ? `A merge of ${defaultBranch} is in progress: ${plural(toResolve.length, "file")} still conflicted.`
    : `Merging ${defaultBranch} into ${input.branch}: ${plural(toResolve.length, "conflict")} to resolve.`;
  return `${first}
${toResolve.map((file) => `- ${file}`).join("\n")}${lockfileNote(input.lockfiles, defaultBranch, input.canAddDependency)}
Each file has git's conflict markers: your branch's lines after "<<<<<<<", ${defaultBranch}'s after "=======", up to ">>>>>>>". Read each file (read_file), rewrite the conflicted parts with write_file or replace_in_file so no marker is left, keeping both sides' intent (${defaultBranch}'s changes are merged work: never drop them to keep yours), then finish_merge with outcome "commit".`;
}

function lockfileNote(lockfiles: readonly string[], defaultBranch: string, canAddDependency: boolean) {
  if (!lockfiles.length) return "";
  return `\n${lockfiles.join(", ")} conflicted: took ${defaultBranch}'s version (lockfiles are regenerated, never merged by hand). ${
    canAddDependency
      ? "If your branch added or changed packages, call add_dependency for each after the merge so the lockfile pins them again."
      : "If your branch added or changed packages, the lockfile no longer pins them: say so in your summary."
  }`;
}

/** The merge commit is made (pushed with the round). */
export function mergedReport(input: { defaultBranch: string; branch: string; commit: string; resolved: number; lockfiles: string[]; canAddDependency: boolean }) {
  return `Merged ${input.defaultBranch} into ${input.branch}: commit ${input.commit.slice(0, 7)}${
    input.resolved ? ` (${plural(input.resolved, "conflict")} resolved)` : ""
  }. It is pushed with the rest of your work when you submit.${lockfileNote(input.lockfiles, input.defaultBranch, input.canAddDependency)}
Check that the card's work still fits what ${input.defaultBranch} changed (read the files both sides touched; run the tests and the build when you can), then continue.`;
}
