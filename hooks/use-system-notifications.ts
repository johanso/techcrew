"use client";

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

import type { NotificationView } from "@/lib/notifications";
import { systemNotificationsProblem, systemNotificationsToShow } from "@/lib/system-notifications";

const ENABLED_KEY = "tt_system_notifications";
const LAST_SHOWN_KEY = "tt_system_notifications_last";
const CHANGED = "tt-system-notifications";

// The state is the browser's permission plus the owner's choice, read as an external store (it differs per computer).
function subscribe(onChange: () => void) {
  window.addEventListener(CHANGED, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(CHANGED, onChange);
    window.removeEventListener("storage", onChange);
  };
}

const permissionNow = (): NotificationPermission | null => (typeof Notification === "undefined" ? null : Notification.permission);

function snapshot() {
  return `${permissionNow() ?? "none"}|${localStorage.getItem(ENABLED_KEY) === "1" ? "on" : "off"}`;
}

const readLastShown = () => Number(localStorage.getItem(LAST_SHOWN_KEY)) || 0;

/**
 * "Notify me on this computer": system notifications for the bell's items that need the owner, only while the tab is
 * hidden and never twice. `unsupported` is the reason to show instead of the toggle (no API, or permission denied).
 */
export function useSystemNotifications(items: readonly NotificationView[]) {
  const state = useSyncExternalStore(subscribe, snapshot, () => "pending|off");
  const [permission, choice] = state.split("|");
  const active = permission === "granted" && choice === "on";
  const pending = permission === "pending";
  const unsupported = pending ? null : systemNotificationsProblem(permission === "none" ? null : (permission as NotificationPermission));

  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  });

  useEffect(() => {
    if (!active) return;
    const { show, nextShownId } = systemNotificationsToShow(items, readLastShown(), document.visibilityState === "hidden");
    localStorage.setItem(LAST_SHOWN_KEY, String(nextShownId));
    // The title and body are the bell's own short text: never code, diffs or keys.
    for (const n of show) new Notification(n.title, { body: n.body, tag: `techteam-${n.id}` });
  }, [active, items]);

  const enable = useCallback(async () => {
    if (typeof Notification === "undefined") return;
    const result = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
    if (result === "granted") {
      // Start from now: what was already waiting doesn't pop up all at once.
      const newest = itemsRef.current.reduce((max, item) => Math.max(max, item.id), readLastShown());
      localStorage.setItem(LAST_SHOWN_KEY, String(newest));
      localStorage.setItem(ENABLED_KEY, "1");
    }
    window.dispatchEvent(new Event(CHANGED));
  }, []);

  const disable = useCallback(() => {
    localStorage.setItem(ENABLED_KEY, "0");
    window.dispatchEvent(new Event(CHANGED));
  }, []);

  return { pending, active, unsupported, enable, disable };
}
