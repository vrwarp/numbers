import { describe, expect, it } from "vitest";
import { applyMerge, applySplit, reuseUnchangedRows } from "@/components/ReviewClaim";

const row = (id: string, sortOrder: number, amountCents = 1000) => ({ id, sortOrder, amountCents });

describe("reuseUnchangedRows", () => {
  it("keeps the previous object for unchanged rows and takes the server's for the rest", () => {
    const prev = [row("a", 0), row("b", 1)];
    const next = [row("a", 0), row("b", 1, 1200), row("c", 2)];
    const out = reuseUnchangedRows(prev, next);
    expect(out).toEqual(next);
    expect(out[0]).toBe(prev[0]);
    expect(out[1]).toBe(next[1]);
    expect(out[2]).toBe(next[2]);
  });

  it("follows the server's order and drops rows it no longer returns", () => {
    const prev = [row("a", 0), row("b", 1), row("c", 2)];
    const out = reuseUnchangedRows(prev, [row("c", 2), row("a", 0)]);
    expect(out.map((r) => r.id)).toEqual(["c", "a"]);
  });

  it("does not reuse a row that gained or lost a field", () => {
    const prev = [{ id: "a", note: "x" } as { id: string; note?: string }];
    expect(reuseUnchangedRows(prev, [{ id: "a" }])[0]).toEqual({ id: "a" });
  });
});

describe("applySplit / applyMerge", () => {
  it("slots the new half under the original and renumbers what follows", () => {
    const rows = [row("c", 2), row("a", 0), row("b", 1)];
    const out = applySplit(rows, row("b", 1, 600), row("b2", 1, 400));
    expect(out).toEqual([row("a", 0), row("b", 1, 600), row("b2", 2, 400), row("c", 3)]);
    // Rows above the split are untouched objects, so they skip re-rendering.
    expect(out[0]).toBe(rows[1]);
  });

  it("is idempotent when the new half is already present", () => {
    const once = applySplit([row("a", 0)], row("a", 0, 600), row("a2", 0, 400));
    expect(applySplit(once, row("a", 0, 600), row("a2", 0, 400))).toEqual(once);
  });

  it("drops the merged row, keeps the survivor's sum and closes the gap", () => {
    const rows = [row("a", 0), row("b", 1, 600), row("b2", 2, 400), row("c", 3)];
    expect(applyMerge(rows, "b2", row("b", 1, 1000))).toEqual([
      row("a", 0),
      row("b", 1, 1000),
      row("c", 2),
    ]);
  });
});
