import { describe, expect, it } from "vitest";

import {
  CREDENTIAL_HELPER,
  GIT_TOKEN_ENV,
  MERGE_CONFLICTS_MAX,
  gitArgs,
  gitEnv,
  hasConflictMarkers,
  planConflicts,
  pushRefspec,
  remoteUrl,
  roundCommitMessage,
  routeConflict,
  worktreeRunId,
} from "@/lib/git-workspace-config";

const TOKEN = "gho_SECRETtoken1234567890";

describe("gitArgs and gitEnv (the token never on argv)", () => {
  const argv = gitArgs(["push", "--porcelain", "origin", "HEAD:refs/heads/agent/acm-1-x"]);
  const env = gitEnv({ PATH: "/usr/bin", HOME: "/home/me", GITHUB_TOKEN: "other", OPENAI_API_KEY: "sk-x", GIT_DIR: "/evil" }, { token: TOKEN, globalConfig: "/data/repos/gitconfig" });

  it("puts no secret on argv: the helper names the variable, the shell expands it", () => {
    for (const arg of argv) expect(arg).not.toContain(TOKEN);
    expect(argv.join(" ")).toContain(`$${GIT_TOKEN_ENV}`);
    expect(CREDENTIAL_HELPER).not.toMatch(/gh[opsu]_/);
  });

  it("clears the owner's credential helpers before adding ours", () => {
    const helpers = argv.filter((arg) => arg.startsWith("credential.helper="));
    expect(helpers).toEqual(["credential.helper=", `credential.helper=${CREDENTIAL_HELPER}`]);
    expect(argv.slice(-4)).toEqual(["push", "--porcelain", "origin", "HEAD:refs/heads/agent/acm-1-x"]);
    expect(argv).toContain("core.autocrlf=false");
  });

  it("passes the token only in its variable, with an allowlisted environment", () => {
    expect(env[GIT_TOKEN_ENV]).toBe(TOKEN);
    expect(Object.entries(env).filter(([, value]) => value === TOKEN).map(([key]) => key)).toEqual([GIT_TOKEN_ENV]);
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.GIT_DIR).toBeUndefined();
    expect(env).toMatchObject({ PATH: "/usr/bin", HOME: "/home/me", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/data/repos/gitconfig" });
  });

  it("has no token variable at all without a token, and sets the author and index when given", () => {
    const plain = gitEnv({ PATH: "/bin" }, { globalConfig: "g", indexFile: "/tmp/i", author: { name: "octo", email: "1+octo@users.noreply.github.com" } });
    expect(GIT_TOKEN_ENV in plain).toBe(false);
    expect(plain).toMatchObject({ GIT_INDEX_FILE: "/tmp/i", GIT_AUTHOR_NAME: "octo", GIT_COMMITTER_EMAIL: "1+octo@users.noreply.github.com" });
  });
});

describe("remoteUrl", () => {
  it("is plain https without credentials", () => {
    const url = remoteUrl("octo/hello-world");
    expect(url).toBe("https://github.com/octo/hello-world.git");
    expect(new URL(url).username).toBe("");
    expect(new URL(url).password).toBe("");
  });

  it("refuses anything that isn't owner/repo", () => {
    for (const name of ["octo", "x-access-token:t@github.com/octo/r", "octo/../r", "octo/r/extra", "--upload-pack=x/r", "octo/r x"]) {
      expect(() => remoteUrl(name), name).toThrow();
    }
  });
});

describe("pushRefspec", () => {
  it("pushes HEAD to the run's agent branch", () => {
    expect(pushRefspec("agent/acm-1-add-login", "main")).toEqual({ ok: true, refspec: "HEAD:refs/heads/agent/acm-1-add-login" });
  });

  it("refuses the default branch and anything outside agent/", () => {
    for (const branch of ["main", "master", "agent/../main", "feature/x", "agent/x.lock", "agent/a b", "agent/", null]) {
      expect(pushRefspec(branch, "main").ok, String(branch)).toBe(false);
    }
    expect(pushRefspec("agent/x", "agent/x")).toMatchObject({ ok: false, error: expect.stringMatching(/default branch/) });
  });
});

describe("roundCommitMessage", () => {
  it("is the card's key and title, then the summary", () => {
    expect(roundCommitMessage({ key: "ACM-12", title: "Validate  email\non sign-up", summary: "Added a check." })).toBe("ACM-12: Validate email on sign-up\n\nAdded a check.");
    expect(roundCommitMessage({ key: "ACM-12", title: "x", summary: null })).toBe("ACM-12: x");
    expect(roundCommitMessage({ key: "ACM-12", title: "y".repeat(200), summary: "" }).length).toBe(72);
  });
});

describe("merge conflicts", () => {
  it("routes each conflict: lockfiles take the default branch's, protected paths and binaries refuse", () => {
    expect(routeConflict("package-lock.json", false, false)).toEqual({ route: "lockfile" });
    expect(routeConflict("src/app.ts", false, false)).toEqual({ route: "agent" });
    expect(routeConflict(".github/workflows/ci.yml", true, false).route).toBe("refused");
    expect(routeConflict(".GitHub/Workflows/ci.yml", true, false).route).toBe("refused");
    expect(routeConflict(".techteam/memory/conventions.md", true, false).route).toBe("refused");
    expect(routeConflict("logo.png", true, true).route).toBe("refused");
    expect(routeConflict("package.json", false, false).route).toBe("refused");
    expect(routeConflict("package.json", true, false)).toEqual({ route: "agent" });
  });

  it("refuses the whole merge on one refusal or too many conflicts", () => {
    expect(planConflicts([{ path: "a.ts", binary: false }, { path: "yarn.lock", binary: false }], false)).toEqual({ ok: true, lockfiles: ["yarn.lock"], toResolve: ["a.ts"] });
    expect(planConflicts([{ path: "a.ts", binary: false }, { path: ".env", binary: false }], true).ok).toBe(false);
    const many = Array.from({ length: MERGE_CONFLICTS_MAX + 1 }, (_, i) => ({ path: `f${i}.ts`, binary: false }));
    expect(planConflicts(many, true)).toMatchObject({ ok: false, reason: expect.stringMatching(/more than 20/) });
  });

  it("finds git's markers, not a markdown underline", () => {
    expect(hasConflictMarkers("a\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> origin/main\n")).toBe(true);
    expect(hasConflictMarkers("Title\n=======\n\ntext")).toBe(false);
    expect(hasConflictMarkers("const arrow = '<<<<<<<';")).toBe(false);
  });
});

describe("worktreeRunId", () => {
  it("reads a run id from a worktree folder's name only", () => {
    expect(worktreeRunId("42")).toBe(42);
    for (const name of ["0", "042", "x", "42.tmp", "..", ""]) expect(worktreeRunId(name), name).toBeNull();
  });
});
