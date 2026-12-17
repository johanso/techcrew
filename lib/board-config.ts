import type { BoardCardRun } from "@/lib/agent-run-config";
import type { Agent } from "@/lib/agents";

/**
 * Board vocabulary shared by the server (data) and the client (board UI, create dialog).
 * No `server-only` here: these are plain constants and types.
 */

export const BOARD_COLUMNS = [
  { id: "todo", title: "Todo", hint: "Ready to be picked up" },
  // The stored id predates the Planner.
  { id: "analysis", title: "Planning", hint: "The Planner is planning it" },
  { id: "in_development", title: "In Development", hint: "The Builder is building it" },
  { id: "testing", title: "Testing", hint: "The Tester is verifying it" },
  { id: "in_review", title: "In Review", hint: "The Reviewer is reviewing it, or it waits for the merge" },
  { id: "done", title: "Done", hint: "Completed work" },
] as const;

export type BoardColumnId = (typeof BOARD_COLUMNS)[number]["id"];

export const ISSUE_TYPES = ["feature", "bug", "issue"] as const;
export type IssueType = (typeof ISSUE_TYPES)[number];

export const ISSUE_PRIORITIES = ["urgent", "high", "medium", "low"] as const;
export type IssuePriority = (typeof ISSUE_PRIORITIES)[number];

export type BoardCard = {
  id: string;
  /** Human-readable key, e.g. "ACM-142". */
  key: string;
  type: IssueType;
  title: string;
  description: string;
  priority: IssuePriority;
  /** The agent working on the card (set by the pipeline at each stage). */
  assignee: Agent | null;
  /** Latest agent run, or null if the card was never run. */
  run: BoardCardRun | null;
  labels: string[];
  /** Calendar date, "yyyy-MM-dd". */
  dueDate: string | null;
  /** ISO timestamps. */
  createdAt: string;
  updatedAt: string;
  /** The GitHub issue this card mirrors, or null for cards created in the app. */
  github: { number: number; url: string; state: "open" | "closed" } | null;
  /** How many references (files for the agents) the card has. */
  references: number;
  /** A pull request of this card that was closed without merging and still waits for the owner's reason, or null. */
  rejection: { pullRequestId: number; number: number } | null;
};

/** Fields a user can set when creating or editing a card. */
export type BoardCardInput = {
  type: IssueType;
  title: string;
  description: string;
  priority: IssuePriority;
  status: BoardColumnId;
  dueDate: string | null;
  labels: string[];
};

export const TITLE_MAX = 120;
export const DESCRIPTION_MAX = 5000;
export const LABELS_MAX = 5;
export const LABEL_LENGTH_MAX = 30;

/** Card ids per column, in display order. */
export type BoardColumns = Record<BoardColumnId, string[]>;

export type BoardData = {
  cards: Record<string, BoardCard>;
  columns: BoardColumns;
};

export function emptyColumns(): BoardColumns {
  return { todo: [], analysis: [], in_development: [], testing: [], in_review: [], done: [] };
}

export function isBoardColumnId(value: unknown): value is BoardColumnId {
  return BOARD_COLUMNS.some((column) => column.id === value);
}
