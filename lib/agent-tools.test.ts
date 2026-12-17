import { describe, expect, it } from "vitest";

import { dependenciesAllowed, toolStep, toolsFor, type ToolContext } from "@/lib/agent-tools";

// A working copy as toolsFor sees it: only whether there is one matters.
const git = { target: {}, cardKey: "ACM-1" } as unknown as NonNullable<ToolContext["git"]>;

describe("toolStep (agent log)", () => {
  it("keeps the target and drops the content of reads", () => {
    expect(toolStep("read_file", JSON.stringify({ path: "src/app.ts" }), "1: import x\n2: …")).toEqual({
      tool: "read_file",
      target: "src/app.ts",
      ok: true,
      summary: null,
    });
  });

  it("keeps a write's confirmation", () => {
    const step = toolStep("write_file", JSON.stringify({ path: "README.md", content: "…" }), "Updated README.md on agent/acm-1.\n");
    expect(step).toMatchObject({ ok: true, target: "README.md", summary: "Updated README.md on agent/acm-1." });
  });

  it("marks errors as failures, with the message", () => {
    expect(toolStep("replace_in_file", JSON.stringify({ path: "a.ts" }), "Error: old_text appears 2 times.")).toMatchObject({ ok: false, summary: "Error: old_text appears 2 times." });
    expect(toolStep("list_files", "{}", "GitHub error (404): Not Found")).toMatchObject({ ok: false, target: null });
  });

  it("survives arguments that aren't JSON", () => {
    expect(toolStep("search_code", "{oops", "Error: arguments were not valid JSON.")).toMatchObject({ target: null, ok: false });
  });

  it("clips long summaries", () => {
    expect(toolStep("get_checks", "{}", "x".repeat(500)).summary).toHaveLength(200);
  });
});

describe("toolsFor", () => {
  type Stage = Parameters<typeof toolsFor>[0]["stage"];
  const READ = ["list_files", "read_file", "search_code"];
  const WRITE = ["write_file", "replace_in_file", "delete_file", "merge_default_branch", "finish_merge"];
  const JUDGE = ["get_diff", "get_checks"];
  const names = (stage: Stage, branch: string | null = "agent/acm-1-x") => toolsFor({ stage, branch, git }).map((tool) => tool.name);

  // The tools each default role had before permissions were removed (the stage now decides, not the agent).
  it("gives each stage what its role had by default", () => {
    expect(names("analysis")).toEqual(READ);
    expect(names("development")).toEqual([...READ, ...WRITE]);
    for (const stage of ["review", "security", "approval", "testing"] as const) expect(names(stage), stage).toEqual([...READ, ...JUDGE]);
  });

  it("never gives a stage that judges the work a write tool", () => {
    for (const stage of ["analysis", "review", "security", "approval", "testing"] as const) {
      for (const tool of WRITE) expect(names(stage), stage).not.toContain(tool);
    }
  });

  it("has no writes or diff before the branch exists", () => {
    expect(names("development", null)).toEqual(READ);
    expect(names("review", null)).toEqual(READ);
  });

  it("writes only in a working copy: without one the Developer only reads", () => {
    expect(toolsFor({ stage: "development", branch: "agent/acm-1-x", git: null }).map((t) => t.name)).toEqual(READ);
  });

  it("describes the Developer's reads as its working copy, the others' as GitHub", () => {
    const search = (stage: Stage) => toolsFor({ stage, branch: "b", git }).find((t) => t.name === "search_code")!;
    expect(search("development").description).toMatch(/working copy/);
    expect(search("review").description).toMatch(/GitHub code search/);
  });
});

describe("browse_preview", () => {
  const preview = { workspaceId: 1, runId: 9, vision: true };
  const has = (stage: Parameters<typeof toolsFor>[0]["stage"], pv: typeof preview | null = preview, branch: string | null = "agent/acm-1-x") =>
    toolsFor({ stage, branch, preview: pv }).some((tool) => tool.name === "browse_preview");

  it("goes to the tester when previews are on", () => {
    expect(has("testing")).toBe(true);
    expect(has("testing", null)).toBe(false);
    expect(has("testing", preview, null)).toBe(false);
  });

  it("isn't offered in any other stage", () => {
    for (const stage of ["analysis", "development", "review", "security", "approval"] as const) expect(has(stage)).toBe(false);
  });

  it("has a strict schema every provider accepts", () => {
    const tool = toolsFor({ stage: "testing", branch: "b", preview }).find((t) => t.name === "browse_preview")!;
    expect(tool.strict).toBe(true);
    expect(tool.parameters).toMatchObject({ required: ["path", "viewport", "color_scheme", "steps"], additionalProperties: false });
    expect(JSON.stringify(tool.parameters)).toContain('"enum":["desktop","tablet","mobile"]');
    expect(JSON.stringify(tool.parameters)).toContain('"enum":["light","dark"]');
  });

  it("logs the path and the report's first line, never the page", () => {
    const report = "Opened /: 200, 1 console error, 0 page errors, 0 failed requests\n\nEverything below comes from the page…\nTitle: secret";
    expect(toolStep("browse_preview", JSON.stringify({ path: "/", viewport: "desktop", steps: [] }), report)).toEqual({
      tool: "browse_preview",
      target: "/",
      ok: true,
      summary: "Opened /: 200, 1 console error, 0 page errors, 0 failed requests",
    });
    expect(toolStep("browse_preview", JSON.stringify({ path: "/a" }), 'Failed at step 1 of 1 (click button "Save") on /a: 200 …')).toMatchObject({ ok: false });
    expect(toolStep("browse_preview", JSON.stringify({ path: "/a" }), "Error: No preview is running for this run. …")).toMatchObject({ ok: false });
  });
});

describe("sandbox tools", () => {
  const sandbox = { runId: 1, allowScripts: false, commands: { install: "npm ci", test: "npm test", build: null, preview: null } };
  const names = (stage: Parameters<typeof toolsFor>[0]["stage"], sb: typeof sandbox | null = sandbox) =>
    toolsFor({ stage, branch: "agent/acm-1-x", sandbox: sb, git }).map((tool) => tool.name);

  it("go to the developer and the tester, only for the commands the workspace has", () => {
    for (const stage of ["development", "testing"] as const) {
      expect(names(stage)).toEqual(expect.arrayContaining(["run_tests", "run_command"]));
      expect(names(stage)).not.toContain("run_build");
    }
  });

  it("need the sandbox and a stage that runs code", () => {
    expect(names("development", null)).not.toContain("run_command");
    for (const stage of ["analysis", "review", "security", "approval"] as const) expect(names(stage)).not.toContain("run_command");
  });

  it("add_dependency goes only to the developer on its branch, while the sandbox is on", () => {
    expect(names("development")).toContain("add_dependency");
    expect(names("development", null)).not.toContain("add_dependency");
    expect(toolsFor({ stage: "development", branch: null, sandbox, git }).map((t) => t.name)).not.toContain("add_dependency");
    expect(toolsFor({ stage: "development", branch: "b", sandbox, git: null }).map((t) => t.name)).not.toContain("add_dependency");
    for (const stage of ["analysis", "review", "security", "approval", "testing"] as const) expect(names(stage), stage).not.toContain("add_dependency");
  });

  it("dependenciesAllowed follows the same rule (manifest writes and merges)", () => {
    expect(dependenciesAllowed({ stage: "development", branch: "b", sandbox })).toBe(true);
    expect(dependenciesAllowed({ stage: "development", branch: "b", sandbox: null })).toBe(false);
    expect(dependenciesAllowed({ stage: "development", branch: null, sandbox })).toBe(false);
    expect(dependenciesAllowed({ stage: "testing", branch: "b", sandbox })).toBe(false);
  });

  it("add_dependency has a strict schema and logs the package and the first line only", () => {
    const tool = toolsFor({ stage: "development", branch: "b", sandbox, git }).find((t) => t.name === "add_dependency")!;
    expect(tool.parameters).toMatchObject({ required: ["name", "version", "dev"], additionalProperties: false });
    const step = toolStep("add_dependency", JSON.stringify({ name: "@fontsource/inter", version: null, dev: false }), 'Added @fontsource/inter@5.3.0 to dependencies ("^5.3.0"): wrote …\nImport it …');
    expect(step).toEqual({ tool: "add_dependency", target: null, ok: true, summary: 'Added @fontsource/inter@5.3.0 to dependencies ("^5.3.0"): wrote …' });
    expect(toolStep("add_dependency", "{}", "Failed while installing dependencies: npm install … (exit 1, 3.0 s)\n\nOutput (the end):\nnpm error 404")).toMatchObject({ ok: false });
  });

  it("log the command and the outcome line, never the output; failed runs show as failures", () => {
    expect(toolStep("run_command", JSON.stringify({ command: "npx tsc --noEmit" }), "Passed: npx tsc --noEmit (exit 0, 3.0 s)\n\nOutput (the end):\nsecret")).toEqual({
      tool: "run_command",
      target: "npx tsc --noEmit",
      ok: true,
      summary: "Passed: npx tsc --noEmit (exit 0, 3.0 s)",
    });
    expect(toolStep("run_tests", "{}", "Failed: npm test (exit 1, 9.0 s)\n\n…")).toMatchObject({ ok: false, target: null });
    expect(toolStep("run_build", "{}", "Timed out after 5 min 0 s: npm run build")).toMatchObject({ ok: false });
  });
});

describe("skill tools", () => {
  it("are offered in every stage only when the agent has skills", () => {
    for (const stage of ["analysis", "development", "review", "security", "approval", "testing"] as const) {
      expect(toolsFor({ stage, branch: null, skills: [{}] }).map((t) => t.name), stage).toEqual(
        expect.arrayContaining(["search_skill", "read_skill"])
      );
      expect(toolsFor({ stage, branch: null, skills: [] }).map((t) => t.name)).not.toContain("search_skill");
    }
  });

  it("log the skill and file or query, never the content", () => {
    expect(toolStep("read_skill", JSON.stringify({ skill: "web", path: "guides/a.md", offset: null }), "web/guides/a.md (characters …)\nsecret text")).toEqual({
      tool: "read_skill",
      target: "web/guides/a.md",
      ok: true,
      summary: null,
    });
    expect(toolStep("search_skill", JSON.stringify({ skill: "web", query: "dialog" }), "2 matches …").target).toBe("web: dialog");
  });
});

describe("reference tools", () => {
  const references = { items: [{ id: 7 } as never], vision: true };

  it("are offered in every stage only when the card has references", () => {
    for (const stage of ["analysis", "development", "review", "security", "approval", "testing"] as const) {
      expect(toolsFor({ stage, branch: null, references }).map((t) => t.name), stage).toEqual(
        expect.arrayContaining(["list_references", "read_reference"])
      );
      expect(toolsFor({ stage, branch: null, references: { items: [], vision: true } }).map((t) => t.name)).not.toContain("read_reference");
      expect(toolsFor({ stage, branch: null, references: null }).map((t) => t.name)).not.toContain("list_references");
    }
  });

  it("never log what a reference says", () => {
    const step = toolStep("read_reference", JSON.stringify({ id: 7, offset: null }), "spec.md (characters 0–40 of 40; …)\n<reference>secret plan</reference>");
    expect(step).toEqual({ tool: "read_reference", target: null, ok: true, summary: null });
    expect(toolStep("read_reference", JSON.stringify({ id: 99, offset: null }), "Error: no reference with id 99 on this card.").ok).toBe(false);
  });
});

describe("merge tools", () => {
  const MERGE = ["merge_default_branch", "finish_merge"];
  const names = (stage: Parameters<typeof toolsFor>[0]["stage"], branch: string | null = "agent/acm-1-x") => toolsFor({ stage, branch, git }).map((tool) => tool.name);

  it("go to the developer once the branch exists", () => {
    expect(names("development")).toEqual(expect.arrayContaining(MERGE));
    expect(names("development", null)).not.toContain("merge_default_branch");
    for (const stage of ["analysis", "review", "security", "approval", "testing"] as const) expect(names(stage), stage).not.toContain("merge_default_branch");
  });

  it("have strict schemas, and no tool for conflicts: they are files in the working copy", () => {
    const tools = toolsFor({ stage: "development", branch: "b", git }).filter((t) => MERGE.includes(t.name));
    expect(tools).toHaveLength(2);
    for (const tool of tools) expect(tool.strict).toBe(true);
    expect(JSON.stringify(tools.find((t) => t.name === "finish_merge")!.parameters)).toContain('"enum":["commit","abort"]');
    expect(names("development")).not.toContain("read_conflict");
  });

  it("log the outcome line", () => {
    expect(toolStep("finish_merge", JSON.stringify({ outcome: "commit" }), "Error: src/a.ts still has conflict markers (or is binary).")).toMatchObject({ ok: false, target: null });
  });
});
