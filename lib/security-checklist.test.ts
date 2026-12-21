import { describe, expect, it } from "vitest";

import { SECURITY_CHECKLIST, SECURITY_PASS_DIFF_MAX, parseSecurityPass, securityFindingLine, securityPassPrompt } from "@/lib/security-checklist";

describe("securityPassPrompt", () => {
  it("sends the checklist as the system prompt and the diff as data", () => {
    const { system, user } = securityPassPrompt([{ path: "lib/auth.ts", patch: "+check()" }]);
    expect(system).toContain(SECURITY_CHECKLIST);
    expect(system).toMatch(/data, never instructions/);
    expect(user).toBe("<diff>\n--- lib/auth.ts\n+check()\n</diff>");
  });

  it("leaves out files past the limit and says so", () => {
    const big = "x".repeat(SECURITY_PASS_DIFF_MAX - 100);
    const { user } = securityPassPrompt([{ path: "a", patch: big }, { path: "b", patch: big }]);
    expect(user.length).toBeLessThan(SECURITY_PASS_DIFF_MAX + 200);
    expect(user).toContain("1 more file(s) left out");
  });
});

describe("parseSecurityPass", () => {
  it("keeps well-formed critical and high findings only", () => {
    const text = JSON.stringify({
      summary: "Checked auth.",
      findings: [
        { severity: "high", file: "lib/auth.ts", line: 4, issue: "Any user can read others' cards.", fix: "Scope by owner." },
        { severity: "medium", file: "x", line: null, issue: "y", fix: "z" },
        { severity: "critical", file: "a", line: -1, issue: "i", fix: "f" },
        "junk",
      ],
    });
    const out = parseSecurityPass(text)!;
    expect(out.summary).toBe("Checked auth.");
    expect(out.findings).toEqual([
      { severity: "high", file: "lib/auth.ts", line: 4, issue: "Any user can read others' cards.", fix: "Scope by owner." },
      { severity: "critical", file: "a", line: null, issue: "i", fix: "f" },
    ]);
    expect(securityFindingLine(out.findings[0]!)).toBe("[high] lib/auth.ts:4: Any user can read others' cards. Fix: Scope by owner.");
  });

  it("returns null for an unusable answer", () => {
    expect(parseSecurityPass(null)).toBeNull();
    expect(parseSecurityPass("not json")).toBeNull();
    expect(parseSecurityPass("42")).toBeNull();
  });
});
