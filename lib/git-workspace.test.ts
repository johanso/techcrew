import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { planConflicts } from "@/lib/git-workspace-config";
import type { GitTarget } from "@/lib/git-workspace";

// A local bare repository stands in for GitHub: the clone, the worktree, the merge and the push are real git. No
// network and no database.
const base = mkdtempSync(join(tmpdir(), "git-workspace-"));
const dataDir = join(base, "data");
const origin = join(base, "origin.git");
const seed = join(base, "seed");
const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, stdio: "pipe", env: ENV }).toString();
const write = (dir: string, file: string, text: string) => {
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), text);
};
/** A commit on origin's main, made through the seed clone (someone else's change). */
const commitOnMain = (files: Record<string, string>, message: string) => {
  git(seed, ["pull", "--quiet", "origin", "main"]);
  for (const [file, text] of Object.entries(files)) write(seed, file, text);
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "--quiet", "-m", message]);
  git(seed, ["push", "--quiet", "origin", "main"]);
};
const originFile = (ref: string, file: string) => git(origin, ["show", `${ref}:${file}`]);
const originHead = (ref: string) => git(origin, ["rev-parse", ref]).trim();

let mod: typeof import("@/lib/git-workspace");
const target = (runId: number): GitTarget => ({
  bare: join(dataDir, "repos", "1.git"),
  worktree: join(dataDir, "worktrees", String(runId)),
  remote: origin,
  token: "gho_notUsedByALocalRemote",
  author: { name: "octo", email: "1+octo@users.noreply.github.com" },
  globalConfig: join(dataDir, "repos", "gitconfig"),
  runId,
});
const plan = (dependencies: boolean) => (conflicts: { path: string; binary: boolean }[]) => planConflicts(conflicts, dependencies);

beforeAll(async () => {
  process.env.TECHTEAM_DATA_DIR = dataDir;
  git(base, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  git(base, ["init", "--quiet", "--initial-branch=main", seed]);
  git(seed, ["remote", "add", "origin", origin]);
  write(seed, "README.md", "hello\n");
  write(seed, "src/app.ts", "export const a = 1;\nexport const b = 2;\n");
  write(seed, "package-lock.json", '{"v":1}\n');
  write(seed, ".github/workflows/ci.yml", "on: push\n");
  git(seed, ["add", "-A"]);
  git(seed, ["commit", "--quiet", "-m", "init"]);
  git(seed, ["push", "--quiet", "origin", "main"]);
  mod = await import("@/lib/git-workspace");
}, 60_000);

afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));

describe("the worktree and the round's commit", () => {
  const t = target(11);
  const branch = "agent/acm-1-feature";

  it("creates the worktree from the default branch when the agent branch isn't on the remote", async () => {
    await mod.prepareWorktree(t, { branch, defaultBranch: "main" });
    expect(readFileSync(join(t.worktree, "README.md"), "utf8")).toBe("hello\n");
    expect(git(t.worktree, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe("techteam/run-11");
    // Prepared again (a retried step): nothing changes.
    await mod.prepareWorktree(t, { branch, defaultBranch: "main" });
    expect(existsSync(join(t.worktree, ".git"))).toBe(true);
  }, 60_000);

  it("keeps the token out of the clone's config", () => {
    const config = readFileSync(join(t.bare, "config"), "utf8");
    expect(config).not.toContain("gho_");
    expect(config).toContain("fetch = +refs/heads/*:refs/remotes/origin/*");
  });

  it("commits nothing when nothing changed", async () => {
    const result = await mod.commitAndPush(t, { branch, defaultBranch: "main", message: "ACM-1: nothing" });
    expect(result).toEqual({ ok: true, commit: null, note: null });
  }, 60_000);

  it("commits the round's changes once and pushes them to the agent branch only", async () => {
    write(t.worktree, "src/new.ts", "export const n = 1;\n");
    write(t.worktree, "README.md", "hello world\n");
    const result = await mod.commitAndPush(t, { branch, defaultBranch: "main", message: "ACM-1: Add n\n\nAdded n." });
    expect(result).toMatchObject({ ok: true, commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(originHead(`refs/heads/${branch}`)).toBe((result as { commit: string }).commit);
    expect(originFile(branch, "src/new.ts")).toBe("export const n = 1;\n");
    expect(git(origin, ["log", "-1", "--format=%an <%ae>|%s", branch]).trim()).toBe("octo <1+octo@users.noreply.github.com>|ACM-1: Add n");
    expect(originFile("main", "README.md")).toBe("hello\n");
    // Retried: no second commit, the push is a no-op.
    expect(await mod.commitAndPush(t, { branch, defaultBranch: "main", message: "again" })).toEqual({ ok: true, commit: null, note: null });
    expect(git(origin, ["rev-list", "--count", `main..${branch}`]).trim()).toBe("1");
  }, 60_000);

  it("refuses to push to the default branch", async () => {
    write(t.worktree, "src/other.ts", "x\n");
    expect(await mod.commitAndPush(t, { branch: "main", defaultBranch: "main", message: "x" })).toMatchObject({ ok: false });
    expect(originFile("main", "README.md")).toBe("hello\n");
  });

  it("refuses to commit a protected path, whatever wrote it", async () => {
    write(t.worktree, ".github/workflows/ci.yml", "on: [push, pull_request]\n");
    const result = await mod.commitAndPush(t, { branch, defaultBranch: "main", message: "x" });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/\.github\/workflows\/ci\.yml .*protected/) });
    git(t.worktree, ["checkout", "HEAD", "--", ".github/workflows/ci.yml"]);
    git(t.worktree, ["reset", "--quiet"]);
  }, 60_000);

  it("streams the working copy as it is now, uncommitted changes included", async () => {
    write(t.worktree, "src/draft.ts", "draft\n");
    const stream = await mod.worktreeArchive(t);
    const chunks: Uint8Array[] = [];
    for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) chunks.push(chunk);
    const tar = gunzipSync(Buffer.concat(chunks)).toString("latin1");
    expect(tar).toContain("repo/src/draft.ts");
    expect(tar).toContain("repo/src/new.ts");
    expect(tar).toContain("draft\n");
    // Nothing was committed or staged for it.
    expect(git(t.worktree, ["status", "--porcelain"]).trim()).toContain("?? src/draft.ts");
    expect(git(t.worktree, ["rev-list", "--count", `main..HEAD`]).trim()).not.toBe("0");
  }, 60_000);
});

describe("merging the default branch", () => {
  it("merges cleanly with a real merge commit", async () => {
    const t = target(21);
    const branch = "agent/acm-2-clean";
    await mod.prepareWorktree(t, { branch, defaultBranch: "main" });
    write(t.worktree, "src/mine.ts", "mine\n");
    commitOnMain({ "src/theirs.ts": "theirs\n" }, "theirs");
    const merged = await mod.mergeDefault(t, { branch, defaultBranch: "main", wipMessage: "ACM-2: wip", plan: plan(false) });
    expect(merged).toMatchObject({ kind: "merged" });
    expect(git(t.worktree, ["log", "-1", "--format=%P"]).trim().split(" ")).toHaveLength(2);
    expect(readFileSync(join(t.worktree, "src/theirs.ts"), "utf8")).toBe("theirs\n");
    // The work before the merge was committed first, so nothing is lost.
    expect(readFileSync(join(t.worktree, "src/mine.ts"), "utf8")).toBe("mine\n");
    expect(await mod.mergeDefault(t, { branch, defaultBranch: "main", wipMessage: "x", plan: plan(false) })).toEqual({ kind: "up_to_date" });
    const pushed = await mod.commitAndPush(t, { branch, defaultBranch: "main", message: "ACM-2: round" });
    expect(pushed).toMatchObject({ ok: true, commit: null });
    expect(originFile(branch, "src/theirs.ts")).toBe("theirs\n");
  }, 60_000);

  it("leaves conflicts as markers, refuses to finish with markers left, then commits the resolution", async () => {
    const t = target(22);
    const branch = "agent/acm-3-conflict";
    await mod.prepareWorktree(t, { branch, defaultBranch: "main" });
    write(t.worktree, "src/app.ts", "export const a = 10;\nexport const b = 2;\n");
    write(t.worktree, "package-lock.json", '{"v":"mine"}\n');
    commitOnMain({ "src/app.ts": "export const a = 100;\nexport const b = 2;\n", "package-lock.json": '{"v":"theirs"}\n' }, "change a");

    const merged = await mod.mergeDefault(t, { branch, defaultBranch: "main", wipMessage: "ACM-3: wip", plan: plan(false) });
    expect(merged).toEqual({ kind: "conflicts", toResolve: ["src/app.ts"], lockfiles: ["package-lock.json"], resumed: false });
    expect(readFileSync(join(t.worktree, "src/app.ts"), "utf8")).toMatch(/^<<<<<<< /m);
    expect(readFileSync(join(t.worktree, "package-lock.json"), "utf8")).toBe('{"v":"theirs"}\n');
    expect(await mod.mergeDefault(t, { branch, defaultBranch: "main", wipMessage: "x", plan: plan(false) })).toMatchObject({ kind: "conflicts", resumed: true, toResolve: ["src/app.ts"] });

    expect(await mod.finishMerge(t, "commit")).toEqual({ kind: "unresolved", files: ["src/app.ts"] });
    write(t.worktree, "src/app.ts", "export const a = 110;\nexport const b = 2;\n");
    const done = await mod.finishMerge(t, "commit");
    expect(done).toMatchObject({ kind: "merged", resolved: 1 });
    expect(git(t.worktree, ["log", "-1", "--format=%P"]).trim().split(" ")).toHaveLength(2);
    expect(git(t.worktree, ["log", "-1", "--format=%s"]).trim()).toBe(`Merge branch 'main' into ${branch}`);
    expect(await mod.finishMerge(t, "commit")).toEqual({ kind: "none" });
  }, 60_000);

  it("refuses a merge whose conflict is on a protected path, and undoes it", async () => {
    const t = target(23);
    const branch = "agent/acm-4-protected";
    // A branch on the remote that changed the workflow (made outside the agent's tools).
    git(seed, ["pull", "--quiet", "origin", "main"]);
    git(seed, ["checkout", "--quiet", "-b", branch]);
    write(seed, ".github/workflows/ci.yml", "on: [push]\n");
    git(seed, ["commit", "--quiet", "-am", "workflow on the branch"]);
    git(seed, ["push", "--quiet", "origin", branch]);
    git(seed, ["checkout", "--quiet", "main"]);
    commitOnMain({ ".github/workflows/ci.yml": "on: [pull_request]\n" }, "workflow on main");

    await mod.prepareWorktree(t, { branch, defaultBranch: "main" });
    const before = git(t.worktree, ["rev-parse", "HEAD"]).trim();
    const merged = await mod.mergeDefault(t, { branch, defaultBranch: "main", wipMessage: "x", plan: plan(true) });
    expect(merged).toMatchObject({ kind: "refused", reason: expect.stringMatching(/protected/) });
    expect(await mod.mergeInProgress(t)).toBe(false);
    expect(git(t.worktree, ["rev-parse", "HEAD"]).trim()).toBe(before);
  }, 60_000);

  it("undoes a merge left with markers at the end of the round instead of committing them", async () => {
    const t = target(24);
    const branch = "agent/acm-5-unfinished";
    await mod.prepareWorktree(t, { branch, defaultBranch: "main" });
    write(t.worktree, "README.md", "mine\n");
    commitOnMain({ "README.md": "theirs\n" }, "readme");
    expect(await mod.mergeDefault(t, { branch, defaultBranch: "main", wipMessage: "ACM-5: wip", plan: plan(false) })).toMatchObject({ kind: "conflicts" });
    const result = await mod.commitAndPush(t, { branch, defaultBranch: "main", message: "ACM-5: round" });
    expect(result).toMatchObject({ ok: true, note: expect.stringMatching(/undone/) });
    expect(originFile(branch, "README.md")).toBe("mine\n");
  }, 60_000);
});

describe("cleanup", () => {
  it("removes a run's worktree and its registration", async () => {
    const t = target(31);
    await mod.prepareWorktree(t, { branch: "agent/acm-6-x", defaultBranch: "main" });
    await mod.removeRunWorktree(31);
    expect(existsSync(t.worktree)).toBe(false);
    expect(git(t.bare, ["worktree", "list"])).not.toContain(join("worktrees", "31"));
  }, 60_000);

  it("sweeps the worktrees of runs that aren't active, and nothing else", async () => {
    await mod.prepareWorktree(target(41), { branch: "agent/acm-7-x", defaultBranch: "main" });
    await mod.prepareWorktree(target(42), { branch: "agent/acm-8-x", defaultBranch: "main" });
    mkdirSync(join(dataDir, "worktrees", "not-a-run"), { recursive: true });
    const removed = await mod.sweepWorktrees(async () => new Set([42]));
    expect(removed).toContain(41);
    expect(removed).not.toContain(42);
    expect(existsSync(target(41).worktree)).toBe(false);
    expect(existsSync(target(42).worktree)).toBe(true);
    expect(existsSync(join(dataDir, "worktrees", "not-a-run"))).toBe(true);
  }, 60_000);
});

describe("detecting git", () => {
  it("finds the installed git with the app's own empty global config (never os.devNull, which git for Windows refuses)", async () => {
    const version = await mod.detectGit();
    expect(version).toMatch(/^\d+\.\d+/);
    expect(existsSync(join(dataDir, "repos", "gitconfig"))).toBe(true);
  }, 30_000);
});

describe("the merge gate's checkout", () => {
  const gate = () => ({ ...mod.gateGitTarget({ workspaceId: 1, repo: "o/r", token: "gho_notUsedByALocalRemote", author: { name: "octo", email: "1+octo@users.noreply.github.com" } }), remote: origin });
  const archiveText = async (t: GitTarget) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of (await mod.worktreeArchive(t)) as unknown as AsyncIterable<Uint8Array>) chunks.push(chunk);
    return gunzipSync(Buffer.concat(chunks)).toString("latin1");
  };
  const pushBranch = (branch: string, files: Record<string, string>) => {
    git(seed, ["pull", "--quiet", "origin", "main"]);
    git(seed, ["checkout", "--quiet", "-B", branch, "origin/main"]);
    for (const [file, text] of Object.entries(files)) write(seed, file, text);
    git(seed, ["add", "-A"]);
    git(seed, ["commit", "--quiet", "-m", branch]);
    git(seed, ["push", "--quiet", "--force", "origin", branch]);
    const head = git(seed, ["rev-parse", "HEAD"]).trim();
    git(seed, ["checkout", "--quiet", "main"]);
    return head;
  };

  it("merges the current base into the reviewed commit without touching the remote, and archives the result", async () => {
    const head = pushBranch("agent/gate-clean", { "src/feature.ts": "feature\n" });
    commitOnMain({ "src/moved.ts": "moved on main\n" }, "main moved");
    const t = gate();
    const before = originHead("refs/heads/agent/gate-clean");
    const result = await mod.mergeBaseIntoHead(t, { head, defaultBranch: "main" });
    expect(result).toMatchObject({ kind: "clean", baseSha: originHead("refs/heads/main") });
    const tar = await archiveText(t);
    expect(tar).toContain("repo/src/feature.ts");
    expect(tar).toContain("repo/src/moved.ts");
    expect(git(t.worktree, ["log", "-1", "--format=%P"]).trim().split(" ")).toHaveLength(2);
    expect(originHead("refs/heads/agent/gate-clean")).toBe(before);
    await mod.removeGateWorktree(t);
    expect(existsSync(t.worktree)).toBe(false);
  }, 60_000);

  it("reports a conflict with the base and leaves nothing half-merged", async () => {
    commitOnMain({ "src/gate-conflict.ts": "one\n" }, "main adds the file");
    const head = pushBranch("agent/gate-conflict", { "src/gate-conflict.ts": "branch\n" });
    commitOnMain({ "src/gate-conflict.ts": "main\n" }, "main edits the same line");
    const t = gate();
    const result = await mod.mergeBaseIntoHead(t, { head, defaultBranch: "main" });
    expect(result).toMatchObject({ kind: "conflict", files: ["src/gate-conflict.ts"] });
    expect(git(t.worktree, ["status", "--porcelain"]).trim()).toBe("");
    await mod.removeGateWorktree(t);
  }, 60_000);

  it("is up to date when the reviewed commit already contains the base", async () => {
    const head = pushBranch("agent/gate-current", { "src/x.ts": "x\n" });
    const t = gate();
    const result = await mod.mergeBaseIntoHead(t, { head, defaultBranch: "main" });
    expect(result).toMatchObject({ kind: "clean", mergedSha: head });
    await mod.removeGateWorktree(t);
  }, 60_000);

  it("says so when the reviewed commit isn't there", async () => {
    const result = await mod.mergeBaseIntoHead(gate(), { head: "0".repeat(40), defaultBranch: "main" });
    expect(result).toMatchObject({ kind: "missing" });
  }, 60_000);
});
