import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cleanups: (() => void)[] = [];
vi.mock("react", () => ({
  useRef: <T,>(current: T) => ({ current }),
  useEffect: (run: () => void | (() => void)) => {
    const cleanup = run();
    if (cleanup) cleanups.push(cleanup);
  },
}));

import { useAutoRefresh } from "@/lib/use-auto-refresh";

let doc: EventTarget & { visibilityState: string };
let win: EventTarget;

beforeEach(() => {
  vi.useFakeTimers();
  doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  win = new EventTarget();
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
});
afterEach(() => {
  cleanups.splice(0).forEach((c) => c());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const comeBack = () => {
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  win.dispatchEvent(new Event("focus"));
};

describe("useAutoRefresh", () => {
  it("refreshes once per return to the tab, not once per event", () => {
    const refresh = vi.fn();
    useAutoRefresh(refresh, { intervalMs: 60_000 });
    comeBack();
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_000);
    comeBack();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("still ticks on the interval, a full one after a return", () => {
    const refresh = vi.fn();
    useAutoRefresh(refresh, { intervalMs: 60_000 });
    vi.advanceTimersByTime(60_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(55_000);
    comeBack();
    expect(refresh).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(59_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1_000);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("stays quiet while hidden, paused, or unmounted", () => {
    const refresh = vi.fn();
    useAutoRefresh(refresh, { paused: true });
    comeBack();
    useAutoRefresh(refresh, { intervalMs: 60_000 });
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(180_000);
    expect(refresh).not.toHaveBeenCalled();
    cleanups.splice(0).forEach((c) => c());
    comeBack();
    vi.advanceTimersByTime(180_000);
    expect(refresh).not.toHaveBeenCalled();
  });
});
