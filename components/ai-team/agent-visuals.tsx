import { AgentFace } from "@/components/ai-team/agent-face";
import { AGENT_TONE_CLASS } from "@/components/dashboard/agent-avatar";
import type { AgentKey, AgentTone } from "@/lib/agent-config";
import type { AgentStatus } from "@/lib/agents";
import { cn } from "@/lib/utils";

export const AGENT_STATUS: Record<AgentStatus, { label: string; dot: string; hint: string }> = {
  ready: { label: "Ready", dot: "bg-success", hint: "Waiting for work" },
  working: { label: "Working", dot: "bg-brand-emphasis animate-pulse", hint: "Working on a card" },
  paused: { label: "Paused", dot: "bg-muted-foreground", hint: "Won't pick up new work" },
};

const PORTRAIT_SIZE = {
  xs: "size-6.5 text-[11px]",
  sm: "size-8 text-sm",
  md: "size-11 text-base",
  lg: "size-16 text-xl",
};

/**
 * Agent avatar: the agent's face with an optional status dot on its corner. `working` adds a brand ring that pulses
 * (still under reduced motion). `alt` stays empty when the agent's name is shown next to it.
 */
export function AgentPortrait({
  agent,
  status,
  working = false,
  size = "md",
  alt = "",
  className,
}: {
  agent: { id: AgentKey; name: string; tone: AgentTone };
  status?: AgentStatus;
  working?: boolean;
  size?: keyof typeof PORTRAIT_SIZE;
  alt?: string;
  className?: string;
}) {
  return (
    <span className={cn("relative inline-flex shrink-0", className)}>
      <AgentFace agent={agent} alt={alt} toneClass={AGENT_TONE_CLASS[agent.tone]} className={PORTRAIT_SIZE[size]} />
      {working && (
        <span aria-hidden className="pointer-events-none absolute -inset-1 rounded-full ring-2 ring-brand-emphasis motion-safe:animate-pulse" />
      )}
      {status && (
        <span
          aria-hidden
          className={cn("absolute -right-0.5 -bottom-0.5 size-3 rounded-full ring-2 ring-card", AGENT_STATUS[status].dot)}
        />
      )}
    </span>
  );
}

/** Status pill. The dot carries the color; the label stays high-contrast text. */
export function AgentStatusBadge({ status, className }: { status: AgentStatus; className?: string }) {
  const meta = AGENT_STATUS[status];
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full bg-muted/70 px-2.5 py-1 text-xs font-medium ring-1 ring-border/70",
        className
      )}
    >
      <span aria-hidden className={cn("size-1.5 rounded-full", meta.dot)} />
      {meta.label}
    </span>
  );
}
