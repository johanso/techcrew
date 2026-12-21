import "server-only";

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import {
  globalConfigFile,
  gitArgs,
  gitEnv,
  hasConflictMarkers,
  isBinary,
  localBranch,
  mergeMessage,
  pushRefspec,
  remoteUrl,
  repoDir,
  worktreeDir,
  worktreeRunId,
  worktreesRoot,
  reposRoot,
  type GitAuthor,
} from "@/lib/git-workspace-config";
import { resolveDataDir } from "@/lib/local-db-config.mjs";
import { isProtectedPath } from "@/lib/repo-paths";

/**
 * The Developer's local working copy (docs/sandbox.md#the-developers-working-copy): one bare partial clone per
 * workspace (`<data dir>/repos/<workspaceId>.git`, `--filter=blob:none`) and one worktree per run
 * (`<data dir>/worktrees/<runId>`) on a local branch of its own, pushed to the run's `agent/…` branch at the end of each
 * round. The Developer's file tools read and write the worktree; nothing is committed until the round ends.
 *
 * Every call is git through execFile-style argv (no shell for our arguments), with a deadline, the allowlisted
 * environment of gitEnv and the settings of gitArgs: the owner's token reaches git only as TECHTEAM_GIT_TOKEN in the
 * child's environment, read by our credential helper. It is never on argv, in a remote URL, in a config file, in an
 * error message or in a log (scrubbed from git's output to be sure).
 *
 * Each model turn is its own Inngest step and may be retried, so everything here is idempotent and reloads its state
 * from disk: the worktree persists between steps.
 */

/** Where one run's git work happens, and as whom. */
export type GitTarget = {
  /** The workspace's bare clone. */
  bare: string;
  /** The run's worktree. */
  worktree: string;
  /** The clone's remote (https://github.com/owner/repo.git; a local path in tests). */
  remote: string;
  token: string | null;
  author: GitAuthor | null;
  /** The empty file git reads as its global config. */
  globalConfig: string;
  runId: number;
};

const dataDir = () => resolveDataDir(process.env);

/** The run's target on this computer. */
export function runGitTarget(input: { runId: number; workspaceId: number; repo: string; token: string | null; author: GitAuthor | null }): GitTarget {
  const dir = dataDir();
  return {
    bare: repoDir(dir, input.workspaceId),
    worktree: worktreeDir(dir, input.runId),
    remote: remoteUrl(input.repo),
    token: input.token,
    author: input.author,
    globalConfig: globalConfigFile(dir),
    runId: input.runId,
  };
}

const FETCH_TIMEOUT_MS = 10 * 60_000;
const LOCAL_TIMEOUT_MS = 2 * 60_000;
const OUTPUT_MAX = 2_000_000;

type GitResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean };

export class GitCommandError extends Error {}

/** git's output for a message: the token scrubbed out (it should never be there), clipped. */
function scrub(text: string, token: string | null) {
  const clean = token ? text.split(token).join("***") : text;
  return clean.trim().slice(0, 600);
}

/** Runs one git command to completion. Never throws for git's own failures: the code says. */
function runGit(target: Pick<GitTarget, "token" | "author" | "globalConfig">, args: string[], options: { cwd: string; timeoutMs?: number; input?: string; indexFile?: string } ): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = spawn("git", gitArgs(args), {
      cwd: options.cwd,
      env: gitEnv(process.env, { token: target.token, globalConfig: target.globalConfig, author: target.author, indexFile: options.indexFile }),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < OUTPUT_MAX) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < OUTPUT_MAX) stderr += chunk.toString("utf8");
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs ?? LOCAL_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}\n${error.message}`, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr: scrub(stderr, target.token), timedOut });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? "");
  });
}

/** Runs git and returns stdout; throws a GitCommandError (scrubbed) when it fails. */
async function git(target: GitTarget, args: string[], options: { cwd: string; timeoutMs?: number; input?: string; indexFile?: string }) {
  const result = await runGit(target, args, options);
  if (result.code !== 0) {
    const what = args.find((arg) => !arg.startsWith("-")) ?? "git";
    throw new GitCommandError(result.timedOut ? `git ${what} timed out.` : `git ${what} failed: ${scrub(result.stderr || result.stdout, target.token) || `exit ${result.code}`}`);
  }
  return result.stdout;
}

const exists = (file: string) => stat(file).then(() => true, () => false);

let gitVersion: Promise<string | null> | null = null;

/** git's version on this computer, or null when it isn't installed (the development stage then can't run). */
export function detectGit(): Promise<string | null> {
  gitVersion ??= ensureGlobalConfig(globalConfigFile(dataDir()))
    .then((globalConfig) => runGit({ token: null, author: null, globalConfig }, ["--version"], { cwd: os.tmpdir(), timeoutMs: 15_000 }))
    .then((result) => (result.code === 0 ? result.stdout.trim().replace(/^git version\s+/, "") : null))
    .catch(() => null);
  return gitVersion;
}

/**
 * Creates the empty file git reads as its global config, and returns its path. Never os.devNull: git for Windows
 * refuses `\\.\nul` as GIT_CONFIG_GLOBAL ("unable to access"), which made every development stage stop as if git
 * weren't installed.
 */
async function ensureGlobalConfig(file: string) {
  await mkdir(path.dirname(file), { recursive: true });
  if (!(await exists(file))) await writeFile(file, "");
  return file;
}

// One clone/fetch/worktree change at a time per bare repository: git locks its refs, and two runs of one workspace
// may prepare at once.
const queues = new Map<string, Promise<unknown>>();
function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
  queues.set(key, next);
  void next.finally(() => {
    if (queues.get(key) === next) queues.delete(key);
  });
  return next;
}

/** The bare partial clone, created once (atomically: a half-made clone never looks done), then its refs fetched. */
async function ensureClone(target: GitTarget) {
  await ensureGlobalConfig(target.globalConfig);
  if (!(await exists(path.join(target.bare, "HEAD")))) {
    await mkdir(path.dirname(target.bare), { recursive: true });
    const temp = `${target.bare}.tmp-${randomBytes(4).toString("hex")}`;
    try {
      await git(target, ["clone", "--bare", "--filter=blob:none", "--no-tags", "--", target.remote, temp], { cwd: path.dirname(target.bare), timeoutMs: FETCH_TIMEOUT_MS });
      await rename(temp, target.bare).catch(async (error) => {
        // Another run of the workspace finished its clone first: use that one.
        if (!(await exists(path.join(target.bare, "HEAD")))) throw error;
      });
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  // A bare clone maps the remote's branches onto its own heads; the worktrees need remote-tracking refs instead.
  await git(target, ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], { cwd: target.bare });
  await git(target, ["fetch", "--prune", "--no-tags", "origin"], { cwd: target.bare, timeoutMs: FETCH_TIMEOUT_MS });
}

const refExists = async (target: GitTarget, cwd: string, ref: string) => (await runGit(target, ["rev-parse", "-q", "--verify", `${ref}^{commit}`], { cwd })).code === 0;

/** The worktree exists and git knows it. */
async function isWorktree(target: GitTarget) {
  if (!(await exists(path.join(target.worktree, ".git")))) return false;
  return (await runGit(target, ["rev-parse", "--is-inside-work-tree"], { cwd: target.worktree })).stdout.trim() === "true";
}

/** A merge of the default branch is open in the worktree. */
export const mergeInProgress = async (target: GitTarget) => refExists(target, target.worktree, "MERGE_HEAD");

/** Uncommitted changes (tracked or new files). */
export async function hasChanges(target: GitTarget) {
  return (await git(target, ["status", "--porcelain", "--untracked-files=all"], { cwd: target.worktree })).trim().length > 0;
}

/**
 * The run's worktree, ready for a development stage: the clone fetched, the worktree created on the remote agent branch
 * (or the default branch when the branch isn't on GitHub yet), or caught up with the remote branch when it moved and
 * nothing local is waiting (a rerun's retry, or a commit the owner pushed). Idempotent; returns the worktree's path.
 */
export function prepareWorktree(target: GitTarget, input: { branch: string; defaultBranch: string }) {
  return serialized(target.bare, async () => {
    await ensureClone(target);
    const remoteBranch = `refs/remotes/origin/${input.branch}`;
    if (await isWorktree(target)) {
      const clean = !(await mergeInProgress(target)) && !(await hasChanges(target));
      if (clean && (await refExists(target, target.worktree, remoteBranch))) {
        const behind = (await runGit(target, ["merge-base", "--is-ancestor", "HEAD", remoteBranch], { cwd: target.worktree })).code === 0;
        if (behind) await git(target, ["reset", "--hard", "--quiet", remoteBranch], { cwd: target.worktree, timeoutMs: FETCH_TIMEOUT_MS });
      }
      return target.worktree;
    }
    await removeFolder(target.worktree);
    await runGit(target, ["worktree", "prune"], { cwd: target.bare });
    const start = (await refExists(target, target.bare, remoteBranch)) ? remoteBranch : `refs/remotes/origin/${input.defaultBranch}`;
    if (!(await refExists(target, target.bare, start))) throw new GitCommandError(`The branch ${input.defaultBranch} wasn't found on GitHub.`);
    await mkdir(path.dirname(target.worktree), { recursive: true });
    await git(target, ["worktree", "add", "--force", "-B", localBranch(target.runId), target.worktree, start], { cwd: target.bare, timeoutMs: FETCH_TIMEOUT_MS });
    return target.worktree;
  });
}

/** The worktree when it's there, else prepared again (a stage resumed after a sweep, or on another computer). */
export async function ensureWorktree(target: GitTarget, input: { branch: string; defaultBranch: string }) {
  if (await isWorktree(target)) return target.worktree;
  return prepareWorktree(target, input);
}

// ── Reads ─────────────────────────────────────────────────────────────────────

const nulList = (text: string) => text.split("\0").filter(Boolean);

/** The worktree's files (tracked and new, minus ignored and deleted ones). */
export async function listWorktreeFiles(target: GitTarget) {
  const [all, deleted] = await Promise.all([
    git(target, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: target.worktree }),
    git(target, ["ls-files", "-z", "--deleted"], { cwd: target.worktree }),
  ]);
  const gone = new Set(nulList(deleted));
  return [...new Set(nulList(all))].filter((file) => !gone.has(file)).sort();
}

const SEARCH_LINES_MAX = 200;

/** Lines matching `query` (fixed string, case-insensitive) in the worktree's text files, as `path:line: text`. */
export async function searchWorktree(target: GitTarget, query: string) {
  const result = await runGit(target, ["grep", "-n", "-I", "-i", "-F", "--untracked", "--max-count=20", "-e", query, "--"], { cwd: target.worktree });
  if (result.code === 1) return { lines: [], total: 0 };
  if (result.code !== 0) throw new GitCommandError(`git grep failed: ${result.stderr || `exit ${result.code}`}`);
  const lines = result.stdout.split("\n").filter(Boolean);
  return { lines: lines.slice(0, SEARCH_LINES_MAX).map((line) => (line.length > 300 ? `${line.slice(0, 300)}…` : line)), total: lines.length };
}

// ── The sandbox's snapshot ────────────────────────────────────────────────────

/**
 * The worktree as it is now, as the gzip tarball the sandbox unpacks (one top-level folder, like GitHub's): a tree
 * written from the working files through a temporary index (the real index and the branch are untouched, nothing is
 * committed), then `git archive` of that tree, streamed.
 */
export async function worktreeArchive(target: GitTarget): Promise<ReadableStream<Uint8Array>> {
  const indexFile = path.join(os.tmpdir(), `techteam-index-${target.runId}-${randomBytes(4).toString("hex")}`);
  try {
    const realIndex = path.resolve(target.worktree, (await git(target, ["rev-parse", "--git-path", "index"], { cwd: target.worktree })).trim());
    // Starting from the real index lets git skip unchanged files instead of hashing every one.
    await copyFile(realIndex, indexFile).catch(() => undefined);
    await git(target, ["add", "-A"], { cwd: target.worktree, indexFile });
    const tree = (await git(target, ["write-tree"], { cwd: target.worktree, indexFile })).trim();
    return archiveStream(target, tree);
  } finally {
    await rm(indexFile, { force: true }).catch(() => undefined);
  }
}

function archiveStream(target: GitTarget, tree: string): ReadableStream<Uint8Array> {
  const child = spawn("git", gitArgs(["archive", "--format=tar.gz", "--prefix=repo/", tree]), {
    cwd: target.worktree,
    env: gitEnv(process.env, { token: target.token, globalConfig: target.globalConfig }),
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  const timer = setTimeout(() => child.kill(), FETCH_TIMEOUT_MS);
  child.on("close", () => clearTimeout(timer));
  child.on("error", () => clearTimeout(timer));
  return Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
}

// ── Merging the default branch ────────────────────────────────────────────────

/** Unmerged paths of the open merge. */
export async function unmergedPaths(target: GitTarget) {
  return nulList(await git(target, ["diff", "--name-only", "-z", "--diff-filter=U"], { cwd: target.worktree }));
}

/** Of the open merge's files, those still unresolved: conflict markers left, or binary (git leaves no markers in those). */
export async function unresolvedFiles(target: GitTarget, files: readonly string[]) {
  const left: string[] = [];
  for (const file of files) {
    const bytes = await readFile(path.join(target.worktree, file)).catch(() => null);
    // A deleted file is a resolution (one side deleted it).
    if (bytes && (isBinary(bytes) || hasConflictMarkers(bytes.toString("utf8")))) left.push(file);
  }
  return left;
}

/**
 * Files staged for the next commit that touch a protected path (lib/repo-paths.ts), against the branch's head and,
 * during a merge, the default branch's too (a protected file the default branch changed comes in with the merge).
 */
async function stagedProtected(target: GitTarget) {
  const changed = async (ref: string) =>
    nulList(await git(target, ["diff", "--cached", "--name-only", "-z", "--no-renames", ref], { cwd: target.worktree }));
  let paths = await changed("HEAD");
  if (await mergeInProgress(target)) {
    const fromDefault = new Set(await changed("MERGE_HEAD"));
    paths = paths.filter((file) => fromDefault.has(file));
  }
  return paths.filter((file) => isProtectedPath(file) || isProtectedPath(file.toLowerCase()));
}

/** Commits what is staged plus every change in the worktree, when there is any. Returns the new commit or null. */
async function commitAll(target: GitTarget, message: string | null): Promise<{ ok: true; commit: string | null } | { ok: false; error: string }> {
  await git(target, ["add", "-A"], { cwd: target.worktree });
  const blocked = await stagedProtected(target);
  if (blocked.length) {
    return { ok: false, error: `Refused to commit: ${blocked.join(", ")} ${blocked.length === 1 ? "is" : "are"} protected (CI workflows, env files, git internals and TechTeam's folder).` };
  }
  const merging = await mergeInProgress(target);
  const staged = (await runGit(target, ["diff", "--cached", "--quiet"], { cwd: target.worktree })).code === 1;
  if (!merging && !staged) return { ok: true, commit: null };
  // A merge commits with git's own message (MERGE_MSG); a round with the card's.
  const args = merging && !message ? ["commit", "--no-verify", "--no-edit", "--quiet"] : ["commit", "--no-verify", "--quiet", "-F", "-"];
  await git(target, args, { cwd: target.worktree, input: message ?? undefined });
  return { ok: true, commit: (await git(target, ["rev-parse", "HEAD"], { cwd: target.worktree })).trim() };
}

/**
 * merge_default_branch: fetch, then `git merge` of the default branch. Uncommitted work is committed first (git can't
 * merge over it safely), so a round may hold that commit and the merge commit. Clean → the merge commit is made.
 * Conflicts → `plan` decides (lib/git-workspace-config.ts: planConflicts); a refusal aborts the merge, lockfiles take
 * the default branch's version, the rest keep their markers for the Developer.
 */
export async function mergeDefault(
  target: GitTarget,
  input: {
    branch: string;
    defaultBranch: string;
    wipMessage: string;
    plan: (conflicts: { path: string; binary: boolean }[]) => { ok: true; lockfiles: string[]; toResolve: string[] } | { ok: false; reason: string };
  }
): Promise<
  | { kind: "merged"; commit: string; lockfiles: string[] }
  | { kind: "up_to_date" }
  | { kind: "conflicts"; toResolve: string[]; lockfiles: string[]; resumed: boolean }
  | { kind: "refused"; reason: string }
> {
  if (await mergeInProgress(target)) {
    const open = await unresolvedFiles(target, await unmergedPaths(target));
    return { kind: "conflicts", toResolve: open, lockfiles: [], resumed: true };
  }
  if (await hasChanges(target)) {
    const wip = await commitAll(target, input.wipMessage);
    if (!wip.ok) return { kind: "refused", reason: wip.error };
  }
  await serialized(target.bare, () => git(target, ["fetch", "--prune", "--no-tags", "origin"], { cwd: target.bare, timeoutMs: FETCH_TIMEOUT_MS }));
  const theirs = `refs/remotes/origin/${input.defaultBranch}`;
  if ((await runGit(target, ["merge-base", "--is-ancestor", theirs, "HEAD"], { cwd: target.worktree })).code === 0) return { kind: "up_to_date" };

  const merged = await runGit(target, ["merge", "--no-ff", "--no-verify", "--no-edit", "-m", mergeMessage(input.defaultBranch, input.branch), theirs], {
    cwd: target.worktree,
    timeoutMs: FETCH_TIMEOUT_MS,
  });
  if (merged.code === 0) return { kind: "merged", commit: (await git(target, ["rev-parse", "HEAD"], { cwd: target.worktree })).trim(), lockfiles: [] };
  if (!(await mergeInProgress(target))) throw new GitCommandError(`git merge failed: ${merged.stderr || merged.stdout}`.slice(0, 600));

  const conflicted = await unmergedPaths(target);
  const conflicts = await Promise.all(
    conflicted.map(async (file) => {
      const bytes = await readFile(path.join(target.worktree, file)).catch(() => null);
      return { path: file, binary: Boolean(bytes && isBinary(bytes)) };
    })
  );
  const plan = input.plan(conflicts);
  if (!plan.ok) {
    await git(target, ["merge", "--abort"], { cwd: target.worktree });
    return { kind: "refused", reason: plan.reason };
  }
  for (const file of plan.lockfiles) {
    // A lockfile both sides changed: the default branch's version (a side the merge deleted: deleted).
    const taken = await runGit(target, ["checkout", "--theirs", "--", file], { cwd: target.worktree });
    if (taken.code === 0) await git(target, ["add", "--", file], { cwd: target.worktree });
    else await git(target, ["rm", "--quiet", "--cached", "--ignore-unmatch", "--", file], { cwd: target.worktree });
  }
  if (!plan.toResolve.length) {
    const done = await commitAll(target, null);
    if (!done.ok) return { kind: "refused", reason: done.error };
    return { kind: "merged", commit: done.commit ?? "", lockfiles: plan.lockfiles };
  }
  return { kind: "conflicts", toResolve: plan.toResolve, lockfiles: plan.lockfiles, resumed: false };
}

/** finish_merge: commit the open merge once no file has markers left, or abort it. */
export async function finishMerge(
  target: GitTarget,
  outcome: "commit" | "abort"
): Promise<{ kind: "none" } | { kind: "aborted" } | { kind: "unresolved"; files: string[] } | { kind: "refused"; reason: string } | { kind: "merged"; commit: string; resolved: number }> {
  if (!(await mergeInProgress(target))) return { kind: "none" };
  if (outcome === "abort") {
    await git(target, ["merge", "--abort"], { cwd: target.worktree });
    return { kind: "aborted" };
  }
  const unmerged = await unmergedPaths(target);
  const left = await unresolvedFiles(target, unmerged);
  if (left.length) return { kind: "unresolved", files: left };
  const done = await commitAll(target, null);
  if (!done.ok) return { kind: "refused", reason: done.error };
  return { kind: "merged", commit: done.commit ?? "", resolved: unmerged.length };
}

// ── End of a round ────────────────────────────────────────────────────────────

/**
 * The end of a Developer round: everything in the worktree in one commit (none when nothing changed), then a push of
 * the local branch to the run's agent branch, never anywhere else (pushRefspec). A merge left unresolved is undone
 * first (its markers would be committed); one left resolved is committed as the merge. Idempotent: on a retry nothing
 * is left to commit and the push is a no-op. Returns the commit made (null: none) and a note for the agent log.
 */
export async function commitAndPush(
  target: GitTarget,
  input: { branch: string | null; defaultBranch: string; message: string }
): Promise<{ ok: true; commit: string | null; note: string | null } | { ok: false; error: string }> {
  const refspec = pushRefspec(input.branch, input.defaultBranch);
  if (!refspec.ok) return refspec;
  if (!(await isWorktree(target))) return { ok: true, commit: null, note: "No working copy on this computer: nothing to commit." };
  let note: string | null = null;
  if (await mergeInProgress(target)) {
    if ((await unresolvedFiles(target, await unmergedPaths(target))).length) {
      await git(target, ["merge", "--abort"], { cwd: target.worktree });
      note = `The merge of ${input.defaultBranch} still had conflicts, so it was undone.`;
    }
  }
  const committed = await commitAll(target, input.message);
  if (!committed.ok) return committed;
  const pushed = await runGit(target, ["push", "--porcelain", "--no-verify", "origin", refspec.refspec], { cwd: target.worktree, timeoutMs: FETCH_TIMEOUT_MS });
  if (pushed.code !== 0) {
    const rejected = /\[rejected\]|non-fast-forward|fetch first/.test(`${pushed.stdout}\n${pushed.stderr}`);
    return {
      ok: false,
      error: rejected
        ? `${input.branch} moved on GitHub while the Developer worked, so its commit couldn't be pushed. Run the card again.`
        : `Couldn't push to ${input.branch}: ${scrub(pushed.stderr || pushed.stdout, target.token) || `exit ${pushed.code}`}`,
    };
  }
  return { ok: true, commit: committed.commit, note };
}

// ── The merge gate's checkout ─────────────────────────────────────────────────

/** The merge gate's target: one temporary worktree per workspace (the gate runs one merge at a time), no run. */
export function gateGitTarget(input: { workspaceId: number; repo: string; token: string | null; author: GitAuthor | null }): GitTarget {
  const dir = dataDir();
  return {
    bare: repoDir(dir, input.workspaceId),
    worktree: path.join(worktreesRoot(dir), `gate-${input.workspaceId}`),
    remote: remoteUrl(input.repo),
    token: input.token,
    author: input.author,
    globalConfig: globalConfigFile(dir),
    runId: 0,
  };
}

/**
 * The merge gate's checkout: the reviewed commit in a detached temporary worktree with the current default branch
 * merged in (a real merge commit, nothing pushed). A conflict is aborted and reported. The caller archives
 * the worktree for the sandbox (worktreeArchive) and always calls removeGateWorktree afterwards.
 */
export function mergeBaseIntoHead(
  target: GitTarget,
  input: { head: string; defaultBranch: string }
): Promise<{ kind: "clean"; baseSha: string; mergedSha: string } | { kind: "conflict"; files: string[]; baseSha: string } | { kind: "missing"; error: string }> {
  return serialized(target.bare, async () => {
    await ensureClone(target);
    const theirs = `refs/remotes/origin/${input.defaultBranch}`;
    if (!(await refExists(target, target.bare, theirs))) return { kind: "missing" as const, error: `The branch ${input.defaultBranch} wasn't found on GitHub.` };
    if (!(await refExists(target, target.bare, input.head))) {
      // The head may not be on a branch the clone follows (a branch deleted or renamed): ask for the commit itself.
      await runGit(target, ["fetch", "--no-tags", "origin", input.head], { cwd: target.bare, timeoutMs: FETCH_TIMEOUT_MS });
      if (!(await refExists(target, target.bare, input.head))) return { kind: "missing" as const, error: "The reviewed commit isn't on GitHub any more." };
    }
    const baseSha = (await git(target, ["rev-parse", theirs], { cwd: target.bare })).trim();
    await removeFolder(target.worktree);
    await runGit(target, ["worktree", "prune"], { cwd: target.bare });
    await mkdir(path.dirname(target.worktree), { recursive: true });
    await git(target, ["worktree", "add", "--force", "--detach", target.worktree, input.head], { cwd: target.bare, timeoutMs: FETCH_TIMEOUT_MS });
    const upToDate = (await runGit(target, ["merge-base", "--is-ancestor", theirs, "HEAD"], { cwd: target.worktree })).code === 0;
    if (!upToDate) {
      const merged = await runGit(target, ["merge", "--no-ff", "--no-verify", "--no-edit", "-m", mergeMessage(input.defaultBranch, "the reviewed commit"), theirs], {
        cwd: target.worktree,
        timeoutMs: FETCH_TIMEOUT_MS,
      });
      if (merged.code !== 0) {
        if (!(await mergeInProgress(target))) throw new GitCommandError(`git merge failed: ${merged.stderr || merged.stdout}`.slice(0, 600));
        const files = await unmergedPaths(target);
        await runGit(target, ["merge", "--abort"], { cwd: target.worktree });
        return { kind: "conflict" as const, files, baseSha };
      }
    }
    return { kind: "clean" as const, baseSha, mergedSha: (await git(target, ["rev-parse", "HEAD"], { cwd: target.worktree })).trim() };
  });
}

/** Removes the gate's temporary worktree and its registration. Never throws. */
export async function removeGateWorktree(target: GitTarget) {
  try {
    if (!(await exists(target.worktree))) return;
    await runGit(target, ["worktree", "remove", "--force", "--force", target.worktree], { cwd: target.bare });
    await removeFolder(target.worktree);
    await runGit(target, ["worktree", "prune"], { cwd: target.bare });
  } catch (error) {
    console.warn("[git] couldn't remove the merge gate's worktree", error instanceof Error ? error.message : error);
  }
}

// ── Cleanup ───────────────────────────────────────────────────────────────────

/** Removes a folder, only when it is inside the data dir's worktrees folder. */
async function removeFolder(folder: string) {
  const root = path.resolve(worktreesRoot(dataDir()));
  const relative = path.relative(root, path.resolve(folder));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return;
  await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}

/** The bare clone a worktree belongs to (from its `.git` file), only when it is one of ours. */
async function bareOf(worktree: string) {
  const text = await readFile(path.join(worktree, ".git"), "utf8").catch(() => null);
  const gitdir = text && /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim();
  if (!gitdir) return null;
  const bare = path.resolve(worktree, gitdir, "..", "..");
  const relative = path.relative(path.resolve(reposRoot(dataDir())), bare);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? bare : null;
}

/** Removes a run's worktree, its registration and its local branch. Never throws. */
export async function removeRunWorktree(runId: number) {
  const dir = dataDir();
  const worktree = worktreeDir(dir, runId);
  const target = { token: null, author: null, globalConfig: globalConfigFile(dir) };
  try {
    if (!(await exists(worktree))) return;
    const bare = await bareOf(worktree);
    if (bare) await runGit(target, ["worktree", "remove", "--force", "--force", worktree], { cwd: bare });
    await removeFolder(worktree);
    if (bare) {
      await runGit(target, ["worktree", "prune"], { cwd: bare });
      await runGit(target, ["branch", "-D", localBranch(runId)], { cwd: bare });
    }
  } catch (error) {
    console.warn(`[git] couldn't remove the worktree of run ${runId}`, error instanceof Error ? error.message : error);
  }
}

/** Removes the worktrees of runs that aren't active any more (the run sweeper). Returns the run ids it removed. */
export async function sweepWorktrees(isActive: (runIds: number[]) => Promise<Set<number>>) {
  const entries = await readdir(worktreesRoot(dataDir())).catch(() => [] as string[]);
  const runIds = entries.map(worktreeRunId).filter((id): id is number => id !== null);
  if (!runIds.length) return [];
  const active = await isActive(runIds);
  const removed: number[] = [];
  for (const runId of runIds) {
    if (active.has(runId)) continue;
    await removeRunWorktree(runId);
    removed.push(runId);
  }
  return removed;
}
