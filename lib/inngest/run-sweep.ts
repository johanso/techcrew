import "server-only";

import { inngest } from "@/lib/inngest/client";
import { sweepRunWorktrees, sweepStaleRuns } from "@/lib/run-sweep";

/**
 * Every 5 minutes: ends runs left behind when TechTeam (the app or the Inngest Dev Server) stopped mid-run, so the
 * card can be run again, then removes the git worktrees of runs that aren't active any more (lib/run-sweep.ts).
 */
export const runSweep = inngest.createFunction(
  { id: "run-sweep", name: "Agents: end interrupted runs" },
  { cron: "*/5 * * * *" },
  async ({ step }) => {
    const ended = await step.run("sweep", async () => ({ ended: await sweepStaleRuns() }));
    const worktrees = await step.run("sweep-worktrees", async () => ({ removed: await sweepRunWorktrees() }));
    return { ...ended, ...worktrees };
  }
);
