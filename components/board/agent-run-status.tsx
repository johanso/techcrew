import {
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleStopIcon,
  CircleXIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  HourglassIcon,
  LoaderCircleIcon,
  MessageCircleQuestionIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  ShieldIcon,
  UnplugIcon,
  WalletIcon,
  type LucideIcon,
} from "lucide-react";

import { PROVIDERS } from "@/lib/agent-config";
import { PHASE_META, type BoardCardPullRequest, type BoardCardRun } from "@/lib/agent-run-config";
import { CLI_META } from "@/lib/cli-agents-config";
import { INTERRUPTED_LABEL } from "@/lib/run-recovery-config";
import { cn } from "@/lib/utils";

// "3:40 PM" today, else "Nov 21, 3:40 PM": when the owner's plan resets.
function resetTime(iso: string) {
  const at = new Date(iso);
  const sameDay = at.toDateString() === new Date().toDateString();
  return at.toLocaleString("en-US", sameDay ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** Label, icon and tone for a card's latest agent run. Tones color the icon only; the text stays neutral (contrast). */
export function runStatusMeta(run: BoardCardRun): { label: string; icon: LucideIcon; tone: string; spin?: boolean } {
  const pr = run.pullRequest ? `PR #${run.pullRequest.number}` : null;
  switch (run.status) {
    case "queued":
      return { label: "Queued for the agents", icon: LoaderCircleIcon, tone: "text-muted-foreground", spin: true };
    case "running":
      if (run.waiting?.kind === "plan_limit") {
        return { label: `Waiting for your ${CLI_META[run.waiting.cli].plan} · resets ${resetTime(run.waiting.until)}`, icon: HourglassIcon, tone: "text-warning" };
      }
      if (run.ci === "waiting" && run.stage === "development") {
        return { label: pr ? `Waiting for CI on ${pr}…` : "Waiting for CI…", icon: LoaderCircleIcon, tone: "text-action", spin: true };
      }
      // The Planner's rating once it planned the card: it picked the Builder's model.
      return {
        label: `${run.stage ? PHASE_META[run.stage].verb : "Working"}…${run.difficulty ? ` · ${run.difficulty}` : ""}`,
        icon: LoaderCircleIcon,
        tone: "text-action",
        spin: true,
      };
    case "awaiting_merge":
      return { label: pr ? `${pr} ready to merge` : "Ready to merge", icon: GitPullRequestIcon, tone: "text-success" };
    case "completed":
      return { label: pr ? `Merged ${pr}` : "Completed", icon: GitMergeIcon, tone: "text-success" };
    case "needs_info":
      return { label: "Planner needs info", icon: MessageCircleQuestionIcon, tone: "text-warning" };
    case "cancelled":
      return { label: "Stopped", icon: CircleStopIcon, tone: "text-muted-foreground" };
    case "failed":
      if (run.failure?.kind === "out_of_credit") {
        return { label: `Out of ${PROVIDERS[run.failure.provider].label} credit`, icon: WalletIcon, tone: "text-warning" };
      }
      if (run.failure?.kind === "plan_limit") {
        return { label: `Your ${CLI_META[run.failure.cli].plan} ran out`, icon: HourglassIcon, tone: "text-warning" };
      }
      if (run.failure?.kind === "interrupted") {
        return { label: INTERRUPTED_LABEL, icon: UnplugIcon, tone: "text-warning" };
      }
      return { label: "Agents stopped", icon: CircleAlertIcon, tone: "text-error" };
  }
}

const VERDICT = {
  pending: { icon: CircleDashedIcon, tone: "text-muted-foreground" },
  pass: { icon: CircleCheckIcon, tone: "text-success" },
  fail: { icon: CircleXIcon, tone: "text-error" },
} as const;

const RISK = {
  low: { icon: ShieldCheckIcon, tone: "text-success", label: "Low" },
  medium: { icon: ShieldIcon, tone: "text-warning", label: "Medium" },
  high: { icon: ShieldAlertIcon, tone: "text-error", label: "High" },
} as const;

/** "Tests: Passed" chip. Color sits on the icon; the text stays neutral for contrast. */
function Chip({ label, value, icon: Icon, tone }: { label: string; value: string; icon: LucideIcon; tone: string }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-card px-1.5 py-0.5 ring-1 ring-border/70">
      <Icon aria-hidden className={cn("size-3", tone)} />
      <span className="text-muted-foreground">{label}:</span>
      <span className="font-medium">{value}</span>
    </span>
  );
}

/** Tests, Review and Risk of the card's pull request (the verdicts the Pull Requests page used to list). */
function PullRequestVerdicts({ pr }: { pr: BoardCardPullRequest }) {
  const tests = pr.testStatus === "passed" ? "pass" : pr.testStatus === "failed" ? "fail" : "pending";
  const review = pr.reviewStatus === "approved" ? "pass" : pr.reviewStatus === "changes_requested" ? "fail" : "pending";
  return (
    <div className="flex flex-wrap gap-1">
      <Chip label="Tests" value={tests === "pass" ? "Passed" : tests === "fail" ? "Failed" : "Pending"} {...VERDICT[tests]} />
      <Chip label="Review" value={review === "pass" ? "Approved" : review === "fail" ? "Changes" : "Pending"} {...VERDICT[review]} />
      {pr.risk && <Chip label="Risk" value={RISK[pr.risk].label} icon={RISK[pr.risk].icon} tone={RISK[pr.risk].tone} />}
    </div>
  );
}

/** One line on the card about its run, plus the reason when the agents stopped or need an answer. */
export function AgentRunStatus({ run, className }: { run: BoardCardRun; className?: string }) {
  const meta = runStatusMeta(run);
  const showReason = run.error && (run.status === "failed" || run.status === "needs_info" || run.status === "awaiting_merge");
  return (
    <div className={cn("flex min-w-0 flex-col gap-1 rounded-lg bg-muted/60 px-2.5 py-2 text-xs", className)}>
      <span className="flex min-w-0 items-center gap-1.5 font-medium">
        <meta.icon aria-hidden className={cn("size-3.5 shrink-0", meta.tone, meta.spin && "animate-spin")} />
        <span className="truncate">{meta.label}</span>
      </span>
      {showReason && <p className="line-clamp-2 text-muted-foreground">{run.error}</p>}
      {run.status === "awaiting_merge" && run.pullRequest && (
        <>
          <PullRequestVerdicts pr={run.pullRequest} />
          {run.pullRequest.gate && <p className="line-clamp-2 text-muted-foreground">{run.pullRequest.gate}</p>}
          {run.pullRequest.mergeError && <p className="line-clamp-2 text-muted-foreground">{run.pullRequest.mergeError}</p>}
        </>
      )}
    </div>
  );
}
