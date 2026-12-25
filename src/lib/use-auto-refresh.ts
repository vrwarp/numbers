"use client";

import { useEffect, useRef } from "react";

const RETURN_COALESCE_MS = 1_000;

/**
 * Keep a status surface live without a manual reload: re-run `refresh` on an
 * interval while the tab is visible, and immediately when the tab regains
 * visibility or focus (the moment people actually come back to check).
 * Switching back to a tab fires BOTH of those events, so a pair arriving
 * together counts as one return; the interval then restarts from it.
 *
 * `paused` suspends everything — pass it while a ceremony dialog is open so a
 * background reload never yanks state out from under a signature in progress.
 */
export function useAutoRefresh(
  refresh: () => void,
  { intervalMs = 60_000, paused = false }: { intervalMs?: number; paused?: boolean } = {}
) {
  const cb = useRef(refresh);
  cb.current = refresh;

  useEffect(() => {
    if (paused) return;
    const runIfVisible = () => {
      if (document.visibilityState === "visible") cb.current();
    };
    let id = setInterval(runIfVisible, intervalMs);
    let lastReturn = -Infinity;
    const onReturn = () => {
      if (document.visibilityState !== "visible") return;
      const now = performance.now();
      if (now - lastReturn < RETURN_COALESCE_MS) return;
      lastReturn = now;
      clearInterval(id);
      id = setInterval(runIfVisible, intervalMs);
      cb.current();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [intervalMs, paused]);
}
