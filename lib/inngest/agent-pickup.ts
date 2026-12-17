import "server-only";

import { eq } from "drizzle-orm";

import { db, tasks, workspaces } from "@/db";
import { agentOnPlan, pipelineModelProblem, referenceModelProblem } from "@/lib/agent-pipeline";
import { findAutoPickupCandidates, nextPickupTask } from "@/lib/agent-runs";
import { checkAgentCanRun, logAgentActivity, taskKeyPrefix } from "@/lib/agents";
import { inngest } from "@/lib/inngest/client";
import { AGENT_TASK_RUN, type AgentTaskRunData } from "@/lib/inngest/agent-run";
import { createCardRun } from "@/lib/pull-requests";

/**
 * Auto pickup (Settings → Agents): every two minutes, the analyst takes the top Todo card that was never run, in
 * each workspace that has it on and no run in flight. One card at a time per workspace keeps spend predictable. Two
 * computers picking the same card can't both start it (one run in flight per card, createRun).
 */
export const agentAutoPickup = inngest.createFunction(
  { id: "agent-auto-pickup", name: "Agents: pick up Todo cards" },
  { cron: "*/2 * * * *" },
  async ({ step }) => {
    // Every computer whose Inngest is up runs this cron (they share the database): AGENTS_AUTO_PICKUP=false opts one out.
    if (process.env.AGENTS_AUTO_PICKUP?.trim().toLowerCase() === "false") return { started: 0, skipped: "AGENTS_AUTO_PICKUP=false" };
    const runs = await step.run("start-runs", async () => {
      const started: AgentTaskRunData[] = [];
      for (const pick of await findAutoPickupCandidates()) {
        // Paused analysts, or a workspace at its monthly cap, skip their turn; the card waits for the next tick. On the
        // owner's plan (this computer) the cap doesn't apply.
        const [owner] = await db.select({ ownerId: workspaces.ownerId }).from(workspaces).where(eq(workspaces.id, pick.workspaceId));
        if (!owner) continue;
        const onPlan = await agentOnPlan({ id: pick.workspaceId, ownerId: owner.ownerId }, "analyst");
        const allowed = await checkAgentCanRun(pick.workspaceId, "analyst", { onPlan });
        if (!allowed.ok) continue;
        // No key for an agent's model (Settings → AI providers): don't start a run that would stop halfway.
        if (await pipelineModelProblem(pick.workspaceId)) continue;
        // Images or links on the card and an agent that must see them but can't: like Run, that card waits for a
        // model change, and the next card without them goes instead.
        if (await referenceModelProblem(pick.workspaceId, pick.taskId, `#${pick.taskId}`)) {
          const next = await nextPickupTask(pick.workspaceId, { withoutVisual: true });
          if (next === null) continue;
          pick.taskId = next;
        }
        const [card] = await db
          .select({ number: tasks.number, title: tasks.title, workspace: workspaces })
          .from(tasks)
          .innerJoin(workspaces, eq(workspaces.id, tasks.workspaceId))
          .where(eq(tasks.id, pick.taskId));
        if (!card) continue;
        const key = `${taskKeyPrefix(card.workspace.name)}-${card.number}`;
        // A follow-up card the Tester filed for a pull request that couldn't merge continues on that PR, like Run.
        const run = await createCardRun(card.workspace, { taskId: pick.taskId, trigger: "auto" });
        if (!run.ok) continue;
        started.push({ workspaceId: pick.workspaceId, taskId: pick.taskId, runId: run.runId });
        // Like Run on the board, the activity feed says who took the card; here nobody clicked, so it says why.
        await logAgentActivity({
          workspaceId: pick.workspaceId,
          agentId: allowed.row.id,
          kind: "task_assigned",
          title: `Picked up ${key}`,
          detail: `${card.title} (auto pickup)`,
          taskId: pick.taskId,
        }).catch((error) => console.error("[pickup] activity not logged", error));
      }
      return started;
    });
    if (runs.length) await step.sendEvent("queue-runs", runs.map((data) => ({ name: AGENT_TASK_RUN, data })));
    return { started: runs.length };
  }
);
