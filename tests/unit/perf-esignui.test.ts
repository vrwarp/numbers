import { describe, expect, it } from "vitest";
import { mirrorSettled } from "@/components/esign/chain";

// useClaimChain stops re-posting an unchanged ledger to /reconcile only once
// the server's reply agrees with the thread the client verified. Anything short
// of that must keep offering it, or a mirror gap would never be repaired.
describe("mirrorSettled", () => {
  const reply = (status: string, discrepancies: string[] = []) => ({ ok: true, status, discrepancies });

  it("settles when server status and verified thread agree", () => {
    expect(mirrorSettled(reply("submitted"), "open")).toBe(true);
    expect(mirrorSettled(reply("approved"), "approved")).toBe(true);
    expect(mirrorSettled(reply("rejected"), "rejected")).toBe(true);
    expect(mirrorSettled(reply("paid"), "paid")).toBe(true);
  });

  it("keeps offering while the server lags the ledger", () => {
    expect(mirrorSettled(reply("submitted"), "approved")).toBe(false);
    expect(mirrorSettled(reply("submitted"), "withdrawn")).toBe(false);
    expect(mirrorSettled(reply("approved"), "paid")).toBe(false);
    expect(mirrorSettled(reply("generated"), "withdrawn")).toBe(false);
  });

  it("keeps offering on discrepancies, a missing thread, or an unreadable reply", () => {
    expect(mirrorSettled(reply("approved", ["PAID: bad ref"]), "approved")).toBe(false);
    expect(mirrorSettled(reply("submitted"), undefined)).toBe(false);
    expect(mirrorSettled(null, "open")).toBe(false);
    expect(mirrorSettled({ status: "submitted" }, "open")).toBe(false);
  });
});
