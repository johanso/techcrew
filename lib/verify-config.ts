/**
 * Verify commands: the checks agents run to prove a change works (Settings → Checks, `workspaces.verify_commands`).
 * Pure and client-safe; lib/sandbox/index.ts reads the repository to prefill them.
 */

import { detectCommands, SANDBOX_COMMAND_MAX, type SandboxCommands } from "@/lib/sandbox/config";

export type VerifyCommand = { label: string; command: string };

export const VERIFY_MAX_COMMANDS = 10;
export const VERIFY_LABEL_MAX = 40;
/** Same limit as the sandbox's commands: they run the same way, at the repository root. */
export const VERIFY_COMMAND_MAX = SANDBOX_COMMAND_MAX;

export type ParsedVerifyCommands = { ok: true; commands: VerifyCommand[] } | { ok: false; error: string; index: number | null; field: "label" | "command" | null };

/**
 * Validates verify commands from a form or JSON: trims, drops rows without a command, refuses newlines and NUL
 * (one line per command: join steps with &&) and caps length and count. A missing label becomes the command's start.
 */
export function parseVerifyCommands(input: unknown): ParsedVerifyCommands {
  if (input === null || input === undefined) return { ok: true, commands: [] };
  if (!Array.isArray(input)) return { ok: false, error: "Checks must be a list.", index: null, field: null };
  const commands: VerifyCommand[] = [];
  for (let index = 0; index < input.length; index++) {
    const row = input[index];
    const record = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
    const label = typeof record.label === "string" ? record.label.trim() : "";
    const command = typeof record.command === "string" ? record.command.trim() : "";
    if (!command) continue;
    if (/[\r\n\0]/.test(label)) return { ok: false, error: "Use a single line for the name.", index, field: "label" };
    if (/[\r\n\0]/.test(command)) return { ok: false, error: "Use a single line. Join steps with &&.", index, field: "command" };
    if (label.length > VERIFY_LABEL_MAX) return { ok: false, error: `Keep the name under ${VERIFY_LABEL_MAX} characters.`, index, field: "label" };
    if (command.length > VERIFY_COMMAND_MAX) return { ok: false, error: `Keep it under ${VERIFY_COMMAND_MAX} characters.`, index, field: "command" };
    commands.push({ label: label || command.slice(0, VERIFY_LABEL_MAX), command });
    if (commands.length > VERIFY_MAX_COMMANDS) return { ok: false, error: `Add at most ${VERIFY_MAX_COMMANDS} checks.`, index: null, field: null };
  }
  return { ok: true, commands };
}

/** A stored value read back: the valid commands, or null when nothing usable is saved. */
export function verifyCommandsOf(value: unknown): VerifyCommand[] | null {
  const parsed = parseVerifyCommands(value);
  return parsed.ok && parsed.commands.length > 0 ? parsed.commands : null;
}

/** Whether a workspace has at least one check (what automatic merge and the checklist need). */
export function hasVerifyCommands(value: unknown) {
  return verifyCommandsOf(value) !== null;
}

/** package.json scripts that stand for a check, in the order they run: cheap and fast first. */
const SCRIPT_CHECKS: { label: string; scripts: readonly string[] }[] = [
  { label: "Typecheck", scripts: ["typecheck", "type-check", "tsc"] },
  { label: "Lint", scripts: ["lint"] },
];

/**
 * The checks to start from: typecheck and lint scripts when the package has them, then what the sandbox detects for
 * tests and build. Nothing detected: an empty list (the owner adds their own).
 */
export function defaultVerifyCommands(detected: SandboxCommands, scripts: Record<string, unknown> = {}): VerifyCommand[] {
  const commands: VerifyCommand[] = [];
  for (const check of SCRIPT_CHECKS) {
    const script = check.scripts.find((name) => typeof scripts[name] === "string");
    if (script) commands.push({ label: check.label, command: `npm run ${script}` });
  }
  if (detected.test) commands.push({ label: "Tests", command: detected.test });
  if (detected.build) commands.push({ label: "Build", command: detected.build });
  return commands;
}

/** Default checks from a repository's root package.json (text, or null when absent) and root file names. */
export function detectVerifyCommands(packageJson: string | null, rootFiles: readonly string[]): VerifyCommand[] {
  let scripts: Record<string, unknown> = {};
  try {
    const parsed: unknown = packageJson === null ? null : JSON.parse(packageJson);
    const raw = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).scripts : null;
    if (raw && typeof raw === "object") scripts = raw as Record<string, unknown>;
  } catch {
    // Unparseable package.json: nothing to read scripts from.
  }
  return defaultVerifyCommands(detectCommands(packageJson, rootFiles), scripts);
}
