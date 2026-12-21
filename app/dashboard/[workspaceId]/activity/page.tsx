import { redirect } from "next/navigation";

import { dashboardHref } from "@/components/dashboard/nav";

/** Activity is the Reports page's History tab; `?show=` carries over. */
export default async function ActivityRedirect({ params, searchParams }: PageProps<"/dashboard/[workspaceId]/activity">) {
  const show = (await searchParams).show;
  const base = `${dashboardHref(Number((await params).workspaceId), "reports")}?tab=history`;
  redirect(typeof show === "string" ? `${base}&show=${encodeURIComponent(show)}` : base);
}
