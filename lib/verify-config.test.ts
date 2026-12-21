import { describe, expect, it } from "vitest";

import {
  VERIFY_COMMAND_MAX,
  VERIFY_LABEL_MAX,
  VERIFY_MAX_COMMANDS,
  defaultVerifyCommands,
  detectVerifyCommands,
  hasVerifyCommands,
  parseVerifyCommands,
  verifyCommandsOf,
} from "@/lib/verify-config";

describe("parseVerifyCommands", () => {
  it("trims, keeps the order and drops rows without a command", () => {
    expect(
      parseVerifyCommands([
        { label: "  Tests ", command: " npm test " },
        { label: "Empty", command: "   " },
        { label: "Build", command: "npm run build" },
      ]),
    ).toEqual({
      ok: true,
      commands: [
        { label: "Tests", command: "npm test" },
        { label: "Build", command: "npm run build" },
      ],
    });
  });

  it("names a check after its command when the label is empty", () => {
    expect(parseVerifyCommands([{ label: "", command: "npm test" }])).toEqual({ ok: true, commands: [{ label: "npm test", command: "npm test" }] });
  });

  it("reads nothing and junk rows as an empty list", () => {
    expect(parseVerifyCommands(null)).toEqual({ ok: true, commands: [] });
    expect(parseVerifyCommands([null, 3, "x", {}])).toEqual({ ok: true, commands: [] });
  });

  it("refuses a non-list", () => {
    expect(parseVerifyCommands("npm test")).toMatchObject({ ok: false });
  });

  it.each(["npm test\nrm -rf /", "npm\rtest", "npm\0test"])("refuses line breaks and NUL in a command: %j", (command) => {
    expect(parseVerifyCommands([{ label: "x", command }])).toMatchObject({ ok: false, index: 0, field: "command" });
  });

  it("refuses line breaks in a label", () => {
    expect(parseVerifyCommands([{ label: "a\nb", command: "npm test" }])).toMatchObject({ ok: false, index: 0, field: "label" });
  });

  it("caps lengths and count, and reports which row", () => {
    expect(parseVerifyCommands([{ label: "ok", command: "ok" }, { label: "x".repeat(VERIFY_LABEL_MAX + 1), command: "ok" }])).toMatchObject({ ok: false, index: 1, field: "label" });
    expect(parseVerifyCommands([{ label: "x", command: "y".repeat(VERIFY_COMMAND_MAX + 1) }])).toMatchObject({ ok: false, index: 0, field: "command" });
    const many = Array.from({ length: VERIFY_MAX_COMMANDS + 1 }, (_, i) => ({ label: `c${i}`, command: `echo ${i}` }));
    expect(parseVerifyCommands(many)).toMatchObject({ ok: false });
    expect(parseVerifyCommands(many.slice(0, VERIFY_MAX_COMMANDS))).toMatchObject({ ok: true });
  });
});

describe("verifyCommandsOf / hasVerifyCommands", () => {
  it("is null for nothing usable", () => {
    for (const value of [null, undefined, [], [{ label: "a", command: "" }], "x"]) {
      expect(verifyCommandsOf(value)).toBeNull();
      expect(hasVerifyCommands(value)).toBe(false);
    }
  });

  it("returns saved commands", () => {
    expect(hasVerifyCommands([{ label: "Tests", command: "npm test" }])).toBe(true);
  });
});

describe("defaultVerifyCommands", () => {
  const none = { install: null, test: null, build: null, preview: null };

  it("builds typecheck, lint, test and build in that order", () => {
    expect(defaultVerifyCommands({ ...none, install: "npm ci", test: "npm test", build: "npm run build" }, { typecheck: "tsc", lint: "eslint ." })).toEqual([
      { label: "Typecheck", command: "npm run typecheck" },
      { label: "Lint", command: "npm run lint" },
      { label: "Tests", command: "npm test" },
      { label: "Build", command: "npm run build" },
    ]);
  });

  it("is empty when nothing is detected", () => {
    expect(defaultVerifyCommands(none)).toEqual([]);
  });
});

describe("detectVerifyCommands", () => {
  it("reads package.json scripts", () => {
    const pkg = JSON.stringify({ scripts: { lint: "eslint .", test: "vitest run", build: "next build" } });
    expect(detectVerifyCommands(pkg, ["package-lock.json"]).map((c) => c.command)).toEqual(["npm run lint", "npm test", "npm run build"]);
  });

  it("skips npm's placeholder test and survives a broken or missing package.json", () => {
    expect(detectVerifyCommands(JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }), [])).toEqual([]);
    expect(detectVerifyCommands("{nope", [])).toEqual([]);
    expect(detectVerifyCommands(null, [])).toEqual([]);
  });
});
