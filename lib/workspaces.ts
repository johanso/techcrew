import "server-only";

import { cache } from "react";
import { notFound } from "next/navigation";
import { and, desc, eq } from "drizzle-orm";

import { db, workspaces, type NewWorkspace } from "@/db";
import type { AgentProvider } from "@/lib/agent-config";
import type { MergeMode } from "@/lib/agent-run-config";
import { requireUser } from "@/lib/current-user";
import type { MemoryMode } from "@/lib/memory-config";
import type { StoredSandboxCommands } from "@/lib/sandbox/config";
import type { VerifyCommand } from "@/lib/verify-config";

export function listWorkspaces(ownerId: number) {
  return db.select().from(workspaces).where(eq(workspaces.ownerId, ownerId)).orderBy(desc(workspaces.createdAt));
}

export async function hasWorkspaces(ownerId: number) {
  const [row] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.ownerId, ownerId)).limit(1);
  return Boolean(row);
}

/** The workspace only if `ownerId` owns it — use for every id that comes from a request. */
export async function getOwnedWorkspace(ownerId: number, id: number) {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const [row] = await db
    .select()
    .from(workspaces)
    .where(and(eq(workspaces.id, id), eq(workspaces.ownerId, ownerId)));
  return row ?? null;
}

/** Settings → Agents. The caller has already checked ownership. */
export async function updateAgentAutomation(workspaceId: number, values: { agentAutoPickup: boolean; agentMergeMode: MergeMode }) {
  await db
    .update(workspaces)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(workspaces.id, workspaceId));
}

/** Settings → Spending limits: the cap per card run and the optional monthly cap (null = none), in cents. */
export async function updateCostCaps(workspaceId: number, values: { runCostCapCents: number; monthlyCostCapCents: number | null }) {
  await db
    .update(workspaces)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(workspaces.id, workspaceId));
}

/** Settings → Checks: the commands agents run to prove a change works. Empty = not set up (null). */
export async function updateVerifyCommands(workspaceId: number, commands: VerifyCommand[]) {
  await db
    .update(workspaces)
    .set({ verifyCommands: commands.length > 0 ? commands : null, updatedAt: new Date() })
    .where(eq(workspaces.id, workspaceId));
}

/** Settings → AI providers: switch to another company on its own when the current one runs out of credit. */
export async function updateAutoFailover(workspaceId: number, enabled: boolean) {
  await db.update(workspaces).set({ aiAutoFailover: enabled, updatedAt: new Date() }).where(eq(workspaces.id, workspaceId));
}

/** Settings → AI → This workspace only: the order companies are tried in when one runs out. Null = the built-in order. */
export async function updateFallbackOrder(workspaceId: number, order: AgentProvider[] | null) {
  await db.update(workspaces).set({ aiFallbackOrder: order, updatedAt: new Date() }).where(eq(workspaces.id, workspaceId));
}

/** Settings → Sandbox: the switch and the commands, saved together so a run never guesses them. */
/** Brain → Settings: where the project's memory lives and automatic learning. The caller has already checked ownership. */
export async function updateMemoryMode(workspaceId: number, values: { memoryMode: MemoryMode; memoryAutoLearn: boolean }) {
  await db
    .update(workspaces)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(workspaces.id, workspaceId));
}

export async function updateSandbox(
  workspaceId: number,
  values: { sandboxEnabled: boolean; sandboxCommands: StoredSandboxCommands; sandboxPreview: boolean }
) {
  await db
    .update(workspaces)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(workspaces.id, workspaceId));
}

export async function insertWorkspace(values: NewWorkspace) {
  const [row] = await db.insert(workspaces).values(values).returning();
  return row!;
}

/**
 * Everything a /dashboard/[workspaceId] route needs: the signed-in user, the workspace from the
 * URL (404 unless they own it) and all their workspaces for the switcher. Deduplicated per request,
 * so the layout and the page share one lookup.
 */
export const getDashboardContext = cache(async (workspaceIdParam: string) => {
  const user = await requireUser(`/dashboard/${workspaceIdParam}`);
  const all = await listWorkspaces(user.id);
  const workspace = all.find((w) => String(w.id) === workspaceIdParam);
  if (!workspace) notFound();
  return { user, workspace, workspaces: all };
});
