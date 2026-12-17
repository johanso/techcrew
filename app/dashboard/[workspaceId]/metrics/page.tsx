import { redirect } from "next/navigation";

import { dashboardHref } from "@/components/dashboard/nav";

/** Metrics is the Reports page's Summary tab; `?days=` carries over. */
export default async function MetricsRedirect({ params, searchParams }: PageProps<"/dashboard/[workspaceId]/metrics">) {
  const days = (await searchParams).days;
  const base = `${dashboardHref(Number((await params).workspaceId), "reports")}?tab=summary`;
  redirect(typeof days === "string" ? `${base}&days=${encodeURIComponent(days)}` : base);
}
