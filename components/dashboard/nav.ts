import {
  BotIcon,
  ChartColumnIcon,
  SettingsIcon,
  SquareKanbanIcon,
  type LucideIcon,
} from "lucide-react";

export type DashboardSection = { segment: string; label: string; icon: LucideIcon };

/** Sidebar menu, in order. `segment` is the path under /dashboard/[workspaceId]. */
export const DASHBOARD_NAV: DashboardSection[] = [
  { segment: "board", label: "Board", icon: SquareKanbanIcon },
  { segment: "ai-team", label: "AI Team", icon: BotIcon },
  { segment: "reports", label: "Reports", icon: ChartColumnIcon },
];

export const SETTINGS_SECTION: DashboardSection = { segment: "settings", label: "Settings", icon: SettingsIcon };

/** A dashboard URL; with no segment, the workspace's home: its board. */
export function dashboardHref(workspaceId: number, segment = "board") {
  return `/dashboard/${workspaceId}/${segment}`;
}
