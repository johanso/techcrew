import type { Metadata } from "next";
import Link from "next/link";
import { ActivityIcon } from "lucide-react";

import { ActivityTimeline } from "@/components/activity/activity-timeline";
import { dashboardHref } from "@/components/dashboard/nav";
import { PageHeader } from "@/components/dashboard/page-header";
import { SectionEmpty } from "@/components/dashboard/section-empty";
import { MetricsView } from "@/components/metrics/metrics-view";
import { ReportTabs, parseReportTab } from "@/components/reports/report-tabs";
import { buttonVariants } from "@/components/ui/button";
import { ACTIVITY_MAX, ACTIVITY_PAGE_SIZE, getActivityFeed } from "@/lib/activity";
import { getWorkspaceMetrics } from "@/lib/metrics";
import { parsePeriod } from "@/lib/run-metrics";
import { getDashboardContext } from "@/lib/workspaces";

export const metadata: Metadata = { title: "Reports" };

/** `?show=` from the "Show older" link: how many events to list, in page-size steps up to the cap. */
function parseShow(value: string | string[] | undefined) {
  const n = typeof value === "string" ? Number.parseInt(value, 10) : NaN;
  if (!Number.isFinite(n) || n <= ACTIVITY_PAGE_SIZE) return ACTIVITY_PAGE_SIZE;
  return Math.min(Math.ceil(n / ACTIVITY_PAGE_SIZE) * ACTIVITY_PAGE_SIZE, ACTIVITY_MAX);
}

export default async function ReportsPage({ params, searchParams }: PageProps<"/dashboard/[workspaceId]/reports">) {
  const { user, workspace } = await getDashboardContext((await params).workspaceId);
  const query = await searchParams;
  const tab = parseReportTab(query.tab);

  return (
    <>
      <PageHeader
        eyebrow="Reports"
        title="Reports"
        description="How the agents are doing, and everything that happened in this workspace."
        actions={<ReportTabs workspaceId={workspace.id} tab={tab} />}
      />
      {tab === "summary" ? (
        <MetricsView workspaceId={workspace.id} metrics={await getWorkspaceMetrics(workspace, parsePeriod(query.days))} />
      ) : (
        <History workspaceId={workspace.id} workspace={workspace} viewerId={user.id} limit={parseShow(query.show)} />
      )}
    </>
  );
}

async function History({
  workspaceId,
  workspace,
  viewerId,
  limit,
}: {
  workspaceId: number;
  workspace: Parameters<typeof getActivityFeed>[0];
  viewerId: number;
  limit: number;
}) {
  const { items, hasMore } = await getActivityFeed(workspace, { limit, viewerId });
  if (items.length === 0) {
    return (
      <SectionEmpty
        icon={ActivityIcon}
        title="No activity yet"
        description="New cards, agent runs, pull requests and team changes will be logged here as your team starts working."
      >
        <Link href={dashboardHref(workspaceId, "board")} className={buttonVariants({ className: "h-9" })}>
          Open the board
        </Link>
      </SectionEmpty>
    );
  }
  return (
    <ActivityTimeline
      items={items}
      olderHref={hasMore && limit < ACTIVITY_MAX ? `${dashboardHref(workspaceId, "reports")}?tab=history&show=${limit + ACTIVITY_PAGE_SIZE}` : null}
    />
  );
}
