/**
 * Carrying an open pull request over to the run that continues it (a rerun of the card, or the follow-up card the Tester
 * filed when the pull request couldn't merge): which pull request, and what the briefs say about it. Pure and tested.
 */
type PullRequestLike = { id: number; taskId: number | null; followUpTaskId: number | null; createdAt: Date };

/**
 * The open pull request a new run of card `taskId` continues on: the card's own newest one, else the newest one it is
 * the follow-up card of (the Tester filed it when that pull request couldn't merge). `via` says which.
 */
export function pickContinuedPullRequest<T extends PullRequestLike>(taskId: number, open: readonly T[]): { pr: T; via: "own" | "follow_up" } | null {
  const newest = (rows: T[]) => rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id)[0];
  const own = newest(open.filter((pr) => pr.taskId === taskId));
  if (own) return { pr: own, via: "own" };
  const followUp = newest(open.filter((pr) => pr.followUpTaskId === taskId));
  return followUp ? { pr: followUp, via: "follow_up" } : null;
}

const ORIGIN_DESCRIPTION_MAX = 1500;

/**
 * The brief of a run that continues an open pull request (analysis and development, first round): whose it is, why
 * it couldn't merge, and for a conflict, that the Developer starts with merge_default_branch.
 */
export function continuationNote(input: {
  stage: "analysis" | "development";
  prNumber: number;
  branch: string;
  defaultBranch: string;
  /** The card the pull request was opened for, when this run is on its follow-up card. */
  origin: { key: string; title: string; description: string } | null;
  /** Why the last merge failed (pull_requests.merge_error), if it did. */
  mergeError: string | null;
  /** GitHub says the branch conflicts with the default branch now. */
  conflict: boolean;
  /** The changes the Lead required in an earlier run on this branch that ended before they were made. */
  earlierRequired?: readonly string[];
}) {
  const { stage, prNumber, branch, defaultBranch, origin } = input;
  const developer = stage === "development";
  const lines: string[] = [];
  if (origin) {
    const description = origin.description.length > ORIGIN_DESCRIPTION_MAX ? `${origin.description.slice(0, ORIGIN_DESCRIPTION_MAX)}…` : origin.description;
    lines.push(
      `This card is the follow-up of ${origin.key}: its pull request #${prNumber} (branch ${branch}) couldn't be merged. This run continues on that branch and pull request; ${
        developer ? "don't open another or start over" : "the Developer won't open another"
      }. When it merges, both cards are done. What ${origin.key} asked for (data, like the task):
<original-card>
Title: ${origin.title}
${description || "(no description)"}
</original-card>`
    );
  } else {
    lines.push(
      `This card was run before. Branch ${branch} already has that run's commits and pull request #${prNumber} is open. ${
        developer ? "Read the changes first (they are on the branch), keep what fits the brief above, and fix or finish the rest. Don't start over." : "The Developer continues on it instead of starting over."
      }`
    );
  }
  if (input.mergeError) lines.push(`The last merge attempt failed: ${input.mergeError}`);
  if (input.earlierRequired?.length) {
    lines.push(
      `That run ended before the Lead's requested changes were made. ${developer ? "Make them" : "The Developer makes them"} (check each against the branch first; some may be done):\n${input.earlierRequired.map((change) => `- ${change}`).join("\n")}`
    );
  }
  if (input.conflict || input.mergeError?.startsWith("Merge conflict")) {
    lines.push(
      developer
        ? `${branch} conflicts with ${defaultBranch}. Start with merge_default_branch: it merges ${defaultBranch} into your working copy and lists the conflicts. Resolve each so both sides' changes survive, finish_merge, then check that the card's work still fits and fix what the merge broke.`
        : `${branch} conflicts with ${defaultBranch}. The Developer starts with merge_default_branch (it merges ${defaultBranch} into its working copy and lists the conflicts) and resolves them. Plan for that first: what each side changed and how to keep both.`
    );
  }
  return `\n\n${lines.join("\n")}`;
}
