import { describe, expect, it } from "vitest";

import { systemNotificationsProblem, systemNotificationsToShow } from "@/lib/system-notifications";
import type { NotificationKind } from "@/lib/notifications";

const item = (id: number, kind: NotificationKind, read = false) => ({ id, kind, title: `t${id}`, body: id % 2 ? null : `b${id}`, read });

describe("systemNotificationsToShow", () => {
  it("shows unread items of the allowed kinds, oldest first, when the tab is hidden", () => {
    const out = systemNotificationsToShow([item(9, "pr_ready"), item(8, "needs_info"), item(7, "run_failed")], 6, true);
    expect(out.show.map((s) => s.id)).toEqual([7, 8, 9]);
    expect(out.nextShownId).toBe(9);
  });
  it("skips merged, provider switches, read items and items already shown", () => {
    const out = systemNotificationsToShow(
      [item(12, "merged"), item(11, "provider_switched"), item(10, "out_of_credit", true), item(5, "pr_ready"), item(13, "interrupted")],
      5,
      true
    );
    expect(out.show.map((s) => s.id)).toEqual([13]);
    expect(out.nextShownId).toBe(13);
  });
  it("shows nothing while the tab is in view, but still moves past what it saw", () => {
    const out = systemNotificationsToShow([item(20, "pr_ready")], 10, false);
    expect(out.show).toEqual([]);
    expect(out.nextShownId).toBe(20);
  });
  it("never repeats: the same list again shows nothing", () => {
    const items = [item(3, "run_failed")];
    const first = systemNotificationsToShow(items, 0, true);
    expect(systemNotificationsToShow(items, first.nextShownId, true).show).toEqual([]);
  });
  it("gives an empty body when there is none", () => {
    expect(systemNotificationsToShow([item(1, "pr_ready")], 0, true).show[0]!.body).toBe("");
  });
});

describe("systemNotificationsProblem", () => {
  it("explains a missing API and a denied permission, not the rest", () => {
    expect(systemNotificationsProblem(null)).toMatch(/can't show/);
    expect(systemNotificationsProblem("denied")).toMatch(/blocked/);
    expect(systemNotificationsProblem("default")).toBeNull();
    expect(systemNotificationsProblem("granted")).toBeNull();
  });
});
