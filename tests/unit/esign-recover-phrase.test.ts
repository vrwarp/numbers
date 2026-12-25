import { beforeEach, describe, expect, it, vi } from "vitest";

const cp = { recoverAmkWithPhrase: vi.fn(), registerCurrentDevice: vi.fn() };
vi.mock("@/lib/esign/custody", () => ({ esignCharproof: async () => cp }));

import { recoverWithPhrase, type DeviceEnv } from "@/lib/esign/devices";

const env = { backend: "mock", me: { userId: "u", email: "e", name: "n" } } as unknown as DeviceEnv;

beforeEach(() => {
  cp.recoverAmkWithPhrase.mockReset();
  cp.registerCurrentDevice.mockReset();
});

describe("recoverWithPhrase", () => {
  it("starts again from the new key when a removal rotated it meanwhile", async () => {
    cp.recoverAmkWithPhrase
      .mockResolvedValueOnce({ amk: "old", amkId: "amk_v1" })
      .mockResolvedValueOnce({ amk: "new", amkId: "amk_2" });
    cp.registerCurrentDevice.mockRejectedValueOnce(new Error("permission-denied"));
    await recoverWithPhrase(env, " Word  word ");
    expect(cp.registerCurrentDevice.mock.calls).toEqual([["old", "amk_v1"], ["new", "amk_2"]]);
  });

  it("reports a failure that no rotation explains", async () => {
    cp.recoverAmkWithPhrase.mockResolvedValue({ amk: "a", amkId: "amk_v1" });
    cp.registerCurrentDevice.mockRejectedValue(new Error("offline"));
    await expect(recoverWithPhrase(env, "word")).rejects.toThrow("offline");
    expect(cp.registerCurrentDevice).toHaveBeenCalledTimes(1);
  });
});
