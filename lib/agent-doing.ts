import { AGENT_ROLES, type TeamAgentKey } from "@/lib/agent-config";
import { AGENT_STAGE, type AgentStage } from "@/lib/agent-run-config";

/**
 * The sentence on a working agent's card ("The Builder is editing src/app.ts."), from its latest tool call. Pure and
 * client-safe; only tool names and targets are ever used, never tool content.
 */

/** A logged tool call: its name and target. */
export type LiveAction = { tool: string; target: string | null };

/** The run an agent works on, as the sentence needs it. */
export type DoingRun = { key: string; pullRequest: number | null; branch: string | null };

/** How an agent is named at the start of a sentence. */
const subject = (agent: TeamAgentKey) => `The ${AGENT_ROLES[agent].name}`;

const prLabel = (run: Pick<DoingRun, "pullRequest" | "branch">) =>
  run.pullRequest ? `PR #${run.pullRequest}` : run.branch ? run.branch : "the pull request";

/** What an agent is doing now, from its latest tool call: "reading src/app.ts", "reading the diff of PR #11". */
function doing(stage: AgentStage, last: LiveAction | undefined, run: DoingRun) {
  const target = last?.target;
  switch (last?.tool) {
    case "list_files":
      return target ? `looking through ${target}` : "looking through the repository";
    case "read_file":
      return target ? `reading ${target}` : "reading the code";
    case "search_code":
      return target ? `searching the code for “${target}”` : "searching the code";
    case "write_file":
      return target ? `writing ${target}` : "writing code";
    case "replace_in_file":
      return target ? `editing ${target}` : "editing code";
    case "delete_file":
      return target ? `deleting ${target}` : "deleting a file";
    case "get_diff":
      return `reading the diff of ${prLabel(run)}`;
    case "get_checks":
      return `checking CI on ${prLabel(run)}`;
    case "run_tests":
      return "running the tests";
    case "run_build":
      return "running the build";
    case "run_command":
      return target ? `running ${target}` : "running a check";
    case "browse_preview":
      return target ? `opening ${target} in the preview` : "opening the preview";
    case "search_skill":
      return target ? `searching the skill ${target}` : "searching its skills";
    case "read_skill":
      return target ? `reading the skill guide ${target}` : "reading a skill guide";
  }
  switch (stage) {
    case "analysis":
      return `reading ${run.key} and the repository to plan it`;
    case "development":
      return run.branch ? `working on branch ${run.branch}` : "setting up its branch";
    case "testing":
      return `verifying ${prLabel(run)} against the plan`;
    case "review":
      return `starting on ${prLabel(run)}`;
  }
}

/** "The Builder is editing src/styles.css." for an agent card. `last`: the agent's latest logged tool call this round. */
export function agentDoingSentence(agent: TeamAgentKey, run: DoingRun, last?: LiveAction) {
  return `${subject(agent)} is ${doing(AGENT_STAGE[agent], last, run)}.`;
}
