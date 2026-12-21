import { redirect } from "next/navigation";

import { dashboardHref } from "@/components/dashboard/nav";

/** The workspace's home is its board; this stays so old links and notifications still land somewhere. */
export default async function WorkspaceHomePage({ params }: PageProps<"/dashboard/[workspaceId]">) {
  redirect(dashboardHref(Number((await params).workspaceId), "board"));
}
