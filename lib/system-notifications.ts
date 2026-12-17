// Which bell notifications also become a system notification on this computer (the header's "Notify me on this
// computer"). Pure and client-safe; the browser calls live in hooks/use-system-notifications.ts.

import type { NotificationKind } from "@/lib/notifications";

/** Only what needs the owner: a PR to merge, a question, a stopped or failed run (spending limits included), no credit. */
export const SYSTEM_NOTIFICATION_KINDS: readonly NotificationKind[] = ["pr_ready", "needs_info", "run_failed", "interrupted", "out_of_credit"];

type Item = { id: number; kind: NotificationKind; title: string; body: string | null; read: boolean };

/**
 * What to show for a fresh poll: unread items of the allowed kinds newer than `lastShownId`, oldest first, only while
 * the tab is hidden. `nextShownId` always moves past everything seen, shown or not, so none is ever repeated (an item
 * that arrived while the tab was in view is already on the bell).
 */
export function systemNotificationsToShow(items: readonly Item[], lastShownId: number, tabHidden: boolean) {
  const fresh = items.filter((item) => item.id > lastShownId);
  const nextShownId = fresh.reduce((max, item) => Math.max(max, item.id), lastShownId);
  const show = tabHidden
    ? fresh
        .filter((item) => !item.read && SYSTEM_NOTIFICATION_KINDS.includes(item.kind))
        .sort((a, b) => a.id - b.id)
        .map((item) => ({ id: item.id, title: item.title, body: item.body ?? "" }))
    : [];
  return { show, nextShownId };
}

/** Why the toggle is missing, or null when it can be offered. `permission` is Notification.permission, or null without the API. */
export function systemNotificationsProblem(permission: NotificationPermission | null): string | null {
  if (permission === null) return "This browser can't show system notifications.";
  if (permission === "denied") return "System notifications are blocked for this site. Allow them in your browser's site settings.";
  return null;
}
