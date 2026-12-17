import type { DiffScanFinding } from "@/lib/agent-run-config";
import { CREDENTIAL, PIPE_SHELL } from "@/lib/skill-scan";

/**
 * A deterministic scan of a pull request's diff for likely secrets and dangerous patterns, on the lines it adds. Its
 * findings raise the risk floor (riskFloor) and reach the Reviewer as facts it must answer. Pure and free: patterns,
 * not judgment, so it errs towards flagging and never decides on its own whether the work goes back.
 */

export type DiffFile = { path: string; patch?: string | null };

type Rule = {
  id: string;
  severity: DiffScanFinding["severity"];
  title: string;
  /** Matched against each added line; `path` lets a rule skip files where the pattern is expected. */
  test: (line: string, path: string) => boolean;
};

// Test files and fixtures hold fake secrets and deliberate bad input on purpose.
const TEST_PATH = /(^|\/)(__tests__|__fixtures__|fixtures?|test|tests|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$/i;

const GENERIC_SECRET = /\b(api[_-]?key|secret|passw(or)?d|access[_-]?token|auth[_-]?token|client[_-]?secret)\b\s*[:=]\s*["'`][^"'`\s]{12,}["'`]/i;
const EVAL = /(^|[^.\w])eval\s*\(|\bnew Function\s*\(/;
const SHELL_INTERPOLATION = /\b(exec|execSync|spawn|spawnSync|execa)\s*\(\s*`[^`]*\$\{/;
const SHELL_TRUE = /\bshell\s*:\s*true\b/;
const SQL_INTERPOLATION = /`[^`]*\b(select|insert\s+into|update|delete\s+from)\b[^`]*\$\{/i;
const RAW_SQL = /\b(sql\.raw|\.unsafe|\$queryRawUnsafe|\$executeRawUnsafe)\s*\(/;
const RAW_HTML = /\bdangerouslySetInnerHTML\b|\.(innerHTML|outerHTML)\s*=(?!=)/;
const TLS_OFF = /\brejectUnauthorized\s*:\s*false\b|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0|\bverify\s*=\s*False\b|InsecureSkipVerify\s*:\s*true/;
const CORS_ANY = /Access-Control-Allow-Origin["']?\s*[:,]\s*["']\*["']|\borigin\s*:\s*["']\*["']/i;

const RULES: Rule[] = [
  { id: "credential", severity: "high", title: "Looks like a real credential (API key, token or private key)", test: (line) => CREDENTIAL.test(line) },
  {
    id: "hardcoded-secret",
    severity: "medium",
    title: "A secret-looking value assigned in code",
    test: (line, path) => !TEST_PATH.test(path) && GENERIC_SECRET.test(line),
  },
  { id: "tls-off", severity: "high", title: "Turns off TLS certificate checks", test: (line) => TLS_OFF.test(line) },
  { id: "pipe-to-shell", severity: "high", title: "Pipes a download into a shell", test: (line) => PIPE_SHELL.test(line) },
  { id: "eval", severity: "medium", title: "Evaluates a string as code (eval, new Function)", test: (line, path) => !TEST_PATH.test(path) && EVAL.test(line) },
  {
    id: "shell-injection",
    severity: "medium",
    title: "Builds a shell command from interpolated values",
    test: (line, path) => !TEST_PATH.test(path) && (SHELL_INTERPOLATION.test(line) || SHELL_TRUE.test(line)),
  },
  {
    id: "sql-injection",
    severity: "medium",
    title: "Builds SQL from interpolated values or runs raw SQL",
    test: (line, path) => !TEST_PATH.test(path) && (SQL_INTERPOLATION.test(line) || RAW_SQL.test(line)),
  },
  { id: "raw-html", severity: "medium", title: "Writes raw HTML into the page", test: (line, path) => !TEST_PATH.test(path) && RAW_HTML.test(line) },
  { id: "cors-any", severity: "medium", title: "Allows any origin (CORS *)", test: (line) => CORS_ANY.test(line) },
];

// An environment file with real values (.env, .env.local …); the documented example is fine.
const ENV_FILE = /(^|\/)\.env(\.[^/]*)?$/i;
const ENV_EXAMPLE = /\.(example|sample|template|dist)$/i;

const MAX_FINDINGS = 25;
const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** The lines a patch adds, with their line numbers in the new file. */
export function addedLines(patch: string): { line: number; text: string }[] {
  const added: { line: number; text: string }[] = [];
  let next = 0;
  for (const raw of patch.split("\n")) {
    const hunk = HUNK.exec(raw);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith("+") && !raw.startsWith("+++")) added.push({ line: next++, text: raw.slice(1) });
    else if (!raw.startsWith("-")) next++;
  }
  return added;
}

/** Findings for a diff: one per rule and file (the first added line that matches), the worst first, capped. */
export function scanDiff(files: readonly DiffFile[]): DiffScanFinding[] {
  const findings: DiffScanFinding[] = [];
  for (const file of files) {
    if (ENV_FILE.test(file.path) && !ENV_EXAMPLE.test(file.path)) {
      findings.push({ rule: "env-file", severity: "high", path: file.path, line: null, title: "Adds or changes an environment file" });
    }
    if (!file.patch) continue;
    const lines = addedLines(file.patch);
    for (const rule of RULES) {
      const hit = lines.find(({ text }) => rule.test(text, file.path));
      if (hit) findings.push({ rule: rule.id, severity: rule.severity, path: file.path, line: hit.line, title: rule.title });
    }
  }
  return findings.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "high" ? -1 : 1)).slice(0, MAX_FINDINGS);
}

/** A finding as one line for the Reviewer's brief and the PR comment. */
export function diffScanLine(finding: DiffScanFinding) {
  return `[${finding.severity}] ${finding.path}${finding.line ? `:${finding.line}` : ""}: ${finding.title} (${finding.rule})`;
}
