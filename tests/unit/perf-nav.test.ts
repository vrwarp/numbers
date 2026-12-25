import { describe, expect, it } from "vitest";
import { keepUnchangedClaims, type ClaimRowData } from "@/components/esign/ClaimSummaryRow";

const TZ = "America/Los_Angeles";
type Claim = ClaimRowData & { id: string };

function claim(id: string, over: Partial<Claim> = {}): Claim {
  return {
    id,
    ownerName: "Ann",
    claimDescription: "Retreat",
    totalCents: 1234,
    status: "submitted",
    submittedAt: "2026-03-10T18:00:00.000Z",
    decidedAt: null,
    paidAt: null,
    rows: [{ event: "Retreat" }],
    ...over,
  };
}
const at = (iso: string) => new Date(iso).getTime();

describe("keepUnchangedClaims", () => {
  const t0 = at("2026-03-10T20:00:00Z");
  const t1 = at("2026-03-10T20:01:00Z");

  it("keeps the previous object for unchanged claims, in the new order", () => {
    const prev = [claim("a"), claim("b")];
    const out = keepUnchangedClaims(prev, [claim("b"), claim("a")], t0, t1, TZ);
    expect(out.map((c) => c.id)).toEqual(["b", "a"]);
    expect(out[0]).toBe(prev[1]);
    expect(out[1]).toBe(prev[0]);
  });

  it("takes the new object for changed or added claims and drops removed ones", () => {
    const prev = [claim("a"), claim("gone")];
    const changed = claim("a", { rows: [{ event: "Picnic" }] });
    const added = claim("c");
    const out = keepUnchangedClaims(prev, [changed, added], t0, t1, TZ);
    expect(out).toHaveLength(2);
    expect(out[0]).toBe(changed);
    expect(out[1]).toBe(added);
  });

  it("passes the first load through", () => {
    const next = [claim("a")];
    expect(keepUnchangedClaims(null, next, 0, t1, TZ)).toBe(next);
  });

  it("refreshes every row when the app-zone calendar day rolls over", () => {
    // Midnight in Los Angeles (PDT) is 07:00Z — "Today" becomes "Yesterday".
    const next = [claim("a")];
    const out = keepUnchangedClaims(
      [claim("a")],
      next,
      at("2026-03-11T06:59:30Z"),
      at("2026-03-11T07:00:30Z"),
      TZ
    );
    expect(out).toBe(next);
  });

  it("refreshes a row when its waiting-days count ticks over mid-day", () => {
    const prev = [claim("a"), claim("b", { submittedAt: "2026-03-10T10:00:00.000Z" })];
    const next = [claim("a"), claim("b", { submittedAt: "2026-03-10T10:00:00.000Z" })];
    // "a" reaches its third full day at 18:00Z on the 13th.
    const out = keepUnchangedClaims(prev, next, at("2026-03-13T17:59:30Z"), at("2026-03-13T18:00:30Z"), TZ);
    expect(out[0]).toBe(next[0]);
    expect(out[1]).toBe(prev[1]);
  });
});
