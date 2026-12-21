import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { resolveWorktreePath } from "@/lib/worktree-paths";

const base = mkdtempSync(join(tmpdir(), "worktree-paths-"));
const root = join(base, "wt");
const outside = join(base, "outside");
mkdirSync(join(root, "src"), { recursive: true });
mkdirSync(join(root, ".git"), { recursive: true });
mkdirSync(outside, { recursive: true });
writeFileSync(join(root, "src", "app.ts"), "x");
writeFileSync(join(outside, "secret.txt"), "s");
// A directory link committed to the repository ("junction" needs no privilege on Windows; ignored elsewhere).
symlinkSync(outside, join(root, "link"), "junction");

afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("resolveWorktreePath", () => {
  it("resolves files inside the worktree, existing or new", async () => {
    expect(await resolveWorktreePath(root, "src/app.ts")).toMatchObject({ ok: true, path: "src/app.ts" });
    expect(await resolveWorktreePath(root, "./src/new/dir/file.ts")).toMatchObject({ ok: true, path: "src/new/dir/file.ts" });
    expect(await resolveWorktreePath(root, "src\\win.ts")).toMatchObject({ ok: true, path: "src/win.ts" });
  });

  it("refuses paths that leave the worktree", async () => {
    for (const input of ["../outside/secret.txt", "src/../../outside/secret.txt", "/etc/passwd", "", 42, null]) {
      expect((await resolveWorktreePath(root, input)).ok, String(input)).toBe(false);
    }
  });

  it("refuses anything in .git, in any case", async () => {
    for (const input of [".git/config", ".GIT/hooks/pre-commit", "sub/.Git/config"]) {
      expect(await resolveWorktreePath(root, input), input).toMatchObject({ ok: false, error: expect.stringMatching(/can't be used/) });
    }
  });

  it("refuses a path through a link", async () => {
    expect(await resolveWorktreePath(root, "link/secret.txt")).toMatchObject({ ok: false, error: expect.stringMatching(/symbolic link/) });
    expect(await resolveWorktreePath(root, "link")).toMatchObject({ ok: false });
  });
});
