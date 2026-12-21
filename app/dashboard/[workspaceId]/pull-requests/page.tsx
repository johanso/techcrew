import { redirect } from "next/navigation";

import { dashboardHref } from "@/components/dashboard/nav";

/** Pull requests live on the board's cards now. */
export default async function PullRequestsRedirect({ params }: PageProps<"/dashboard/[workspaceId]/pull-requests">) {
  redirect(dashboardHref(Number((await params).workspaceId), "board"));
}
