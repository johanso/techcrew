import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

import { cleanRepoPath } from "@/lib/repo-paths";

/**
 * A repository path from a tool call, resolved inside a run's worktree (lib/git-workspace.ts). The path guards of
 * lib/repo-paths.ts decide what may be written; this decides that the file is really inside the worktree: no `..`,
 * no absolute path, nothing in `.git` (any case: Windows and macOS ignore it), and no symbolic link or junction on the
 * way, so a link committed to the repository can't lead a read or a write outside. Tested on real folders.
 */
export async function resolveWorktreePath(root: string, input: unknown): Promise<{ ok: true; path: string; abs: string } | { ok: false; error: string }> {
  const clean = cleanRepoPath(typeof input === "string" ? input.replace(/\\/g, "/") : input);
  if (!clean) return { ok: false, error: "Error: invalid path (relative to the repository root, without .. or a leading /)." };
  const parts = clean.split("/");
  if (parts.some((part) => part.toLowerCase() === ".git" || /[:*?"<>|\0]/.test(part))) return { ok: false, error: `Error: ${clean} can't be used.` };

  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return { ok: false, error: "Error: the working copy isn't available." };
  }
  let current = realRoot;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = await lstat(current).catch(() => null);
    // The rest doesn't exist yet (a new file or folder): nothing further can be a link.
    if (!stat) break;
    if (stat.isSymbolicLink()) return { ok: false, error: `Error: ${clean} goes through a symbolic link, which agents can't follow.` };
  }
  const abs = path.join(realRoot, ...parts);
  const relative = path.relative(realRoot, abs);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return { ok: false, error: `Error: ${clean} is outside the repository.` };
  return { ok: true, path: clean, abs };
}
