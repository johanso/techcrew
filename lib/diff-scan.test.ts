import { describe, expect, it } from "vitest";

import { addedLines, diffScanLine, scanDiff } from "@/lib/diff-scan";

const patch = (...added: string[]) => `@@ -1,2 +10,${added.length + 1} @@\n context\n${added.map((line) => `+${line}`).join("\n")}\n-removed`;

describe("addedLines", () => {
  it("numbers added lines in the new file across hunks", () => {
    const text = "@@ -1,3 +1,4 @@\n a\n-b\n+c\n+d\n e\n@@ -20 +21,2 @@\n x\n+y";
    expect(addedLines(text)).toEqual([
      { line: 2, text: "c" },
      { line: 3, text: "d" },
      { line: 22, text: "y" },
    ]);
  });
});

describe("scanDiff", () => {
  it("finds nothing in an ordinary change", () => {
    expect(scanDiff([{ path: "src/footer.css", patch: patch(".footer { color: var(--footer-bg); }") }])).toEqual([]);
  });

  it("flags credentials and TLS checks turned off as high, with file and line", () => {
    const out = scanDiff([
      { path: "src/config.ts", patch: patch('const key = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAA";') },
      { path: "src/http.ts", patch: patch("const agent = new Agent({ rejectUnauthorized: false });") },
    ]);
    expect(out.map((f) => [f.rule, f.severity, f.path, f.line])).toEqual([
      ["credential", "high", "src/config.ts", 11],
      ["tls-off", "high", "src/http.ts", 11],
    ]);
  });

  it("flags an environment file but not the documented example", () => {
    expect(scanDiff([{ path: ".env.local", patch: patch("A=1") }]).map((f) => f.rule)).toEqual(["env-file"]);
    expect(scanDiff([{ path: ".env.example", patch: patch("A=") }])).toEqual([]);
  });

  it("flags risky code patterns as medium, outside tests", () => {
    const rules = (path: string, line: string) => scanDiff([{ path, patch: patch(line) }]).map((f) => f.rule);
    expect(rules("lib/run.ts", "execSync(`git checkout ${branch}`);")).toEqual(["shell-injection"]);
    expect(rules("lib/db.ts", "await db.execute(`SELECT * FROM users WHERE id = ${id}`);")).toEqual(["sql-injection"]);
    expect(rules("app/page.tsx", "<div dangerouslySetInnerHTML={{ __html: html }} />")).toEqual(["raw-html"]);
    expect(rules("lib/x.ts", "const fn = eval(code);")).toEqual(["eval"]);
    expect(rules("lib/x.test.ts", "const fn = eval(code);")).toEqual([]);
    expect(rules("lib/x.ts", "if (a.innerHTML === b) {}")).toEqual([]);
  });

  it("reports one finding per rule and file, the worst first", () => {
    const out = scanDiff([{ path: "lib/a.ts", patch: patch("eval(a);", "eval(b);", "const k = \"ghp_" + "a".repeat(36) + "\";") }]);
    expect(out.map((f) => f.rule)).toEqual(["credential", "eval"]);
    expect(diffScanLine(out[1]!)).toBe("[medium] lib/a.ts:11: Evaluates a string as code (eval, new Function) (eval)");
  });

  it("ignores removed lines", () => {
    expect(scanDiff([{ path: "lib/a.ts", patch: "@@ -1 +1 @@\n-eval(a);\n+run(a);" }])).toEqual([]);
  });
});
