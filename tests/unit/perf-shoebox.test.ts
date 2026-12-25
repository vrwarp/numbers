import { describe, expect, it, vi } from "vitest";
import { reconcileReceipts, type ReceiptSummary } from "@/components/ReceiptGrid";
import { relativeDay } from "@/lib/date-label";
import { previousDayKey, zonedDayKey } from "@/lib/timezone";

function receipt(id: string, over: Partial<ReceiptSummary> = {}): ReceiptSummary {
  return {
    id,
    originalName: `${id}.jpg`,
    mimeType: "image/webp",
    sizeBytes: 1,
    status: "unassigned",
    note: "",
    merchant: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    claims: [],
    annotation: "pending",
    ...over,
  };
}
const refetch = (rows: ReceiptSummary[]) => JSON.parse(JSON.stringify(rows)) as ReceiptSummary[];

describe("reconcileReceipts", () => {
  it("returns the very same array when a refetch brought nothing new", () => {
    const prev = [receipt("a"), receipt("b", { claims: [{ id: "c", status: "draft", createdAt: "x" }] })];
    expect(reconcileReceipts(prev, refetch(prev))).toBe(prev);
  });

  it("replaces only the rows that changed", () => {
    const prev = [receipt("a"), receipt("b"), receipt("c")];
    const next = refetch(prev);
    next[1].annotation = "ready";
    next[1].merchant = "Costco";
    const merged = reconcileReceipts(prev, next);
    expect(merged).toEqual(next);
    expect(merged[0]).toBe(prev[0]);
    expect(merged[1]).toBe(next[1]);
    expect(merged[2]).toBe(prev[2]);
  });

  it("follows the server on additions, removals and reordering", () => {
    const prev = [receipt("a"), receipt("b"), receipt("c")];
    for (const ids of [["n", "a", "b", "c"], ["a", "c"], ["a", "b"], ["b", "a", "c"], []]) {
      const merged = reconcileReceipts(prev, ids.map((id) => receipt(id)));
      expect(merged.map((r) => r.id)).toEqual(ids);
      for (const r of merged) if (r.id !== "n") expect(prev).toContain(r);
    }
  });

  it("takes the first load as is", () => {
    const next = [receipt("a")];
    expect(reconcileReceipts(null, next)).toBe(next);
  });
});

describe("relativeDay shortcuts", () => {
  const reference = (date: Date, now: Date, tz: string) => {
    const [day, today] = [zonedDayKey(date, tz), zonedDayKey(now, tz)];
    return day === today ? "today" : day === previousDayKey(today) ? "yesterday" : null;
  };

  it("agrees with the plain calendar comparison around midnights and DST changes", () => {
    const zones = ["America/Los_Angeles", "UTC", "Asia/Kolkata", "Pacific/Kiritimati", "Australia/Lord_Howe"];
    const starts = ["2026-03-08T00:00:00Z", "2026-11-01T00:00:00Z", "2026-07-15T00:00:00Z", "2026-04-04T00:00:00Z"];
    for (const tz of zones) {
      for (const start of starts) {
        for (let h = 0; h < 48; h += 3) {
          const now = new Date(Date.parse(start) + h * 3_600_000);
          for (let age = -60; age <= 60; age += 1.5) {
            const date = new Date(now.getTime() - age * 3_600_000);
            expect(relativeDay(date, now, tz)).toBe(reference(date, now, tz));
          }
        }
      }
    }
  });

  it("does no Intl work for dates well outside the window", () => {
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts");
    const now = new Date("2026-07-15T12:00:00Z");
    expect(relativeDay(new Date("2026-06-01T12:00:00Z"), now, "UTC")).toBeNull();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("rolls over exactly at the zone's midnight", () => {
    const date = new Date("2026-07-15T20:00:00Z");
    expect(relativeDay(date, new Date("2026-07-15T23:59:59.999Z"), "UTC")).toBe("today");
    expect(relativeDay(date, new Date("2026-07-16T00:00:00Z"), "UTC")).toBe("yesterday");
    expect(relativeDay(date, new Date("2026-07-17T00:00:00Z"), "UTC")).toBeNull();
  });
});
