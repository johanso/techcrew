import Link from "next/link";

import { dashboardHref } from "@/components/dashboard/nav";
import { cn } from "@/lib/utils";

export const REPORT_TABS = [
  { id: "summary", label: "Summary" },
  { id: "history", label: "History" },
] as const;
export type ReportTab = (typeof REPORT_TABS)[number]["id"];

/** `?tab=`: Summary unless it says History. */
export function parseReportTab(value: string | string[] | undefined): ReportTab {
  return value === "history" ? "history" : "summary";
}

/** Summary / History as links (the page reads `?tab=`), styled like the board's segmented type tabs. */
export function ReportTabs({ workspaceId, tab }: { workspaceId: number; tab: ReportTab }) {
  return (
    <nav aria-label="Report" className="flex gap-1 rounded-lg bg-muted p-1 ring-1 ring-border/70">
      {REPORT_TABS.map(({ id, label }) => {
        const current = id === tab;
        return (
          <Link
            key={id}
            href={`${dashboardHref(workspaceId, "reports")}?tab=${id}`}
            aria-current={current ? "page" : undefined}
            className={cn(
              "flex h-8 items-center rounded-md px-3 text-sm font-medium whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground",
              "focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
              current && "bg-card text-foreground ring-1 ring-border"
            )}
          >
            {label}
          </Link>
        );
      })}
    </nav>
  );
}
