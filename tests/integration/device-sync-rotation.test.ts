import { afterAll, expect, it, vi } from "vitest";
import { freshTestDb, removeTestDb } from "./db";

const { dir } = freshTestDb("device-sync-rotation");
process.env.ESIGN_MOCK = "1";
let userId = "";
vi.mock("@/auth", () => ({ currentUserId: async () => userId }));

const put = (doc: unknown) =>
  new Request("http://x/api", { method: "PUT", body: JSON.stringify({ doc }) });

afterAll(async () => {
  const { prisma } = await import("@/lib/prisma");
  await prisma.$disconnect();
  removeTestDb(dir);
});

it("refuses a stale registration that would undo a device removal", async () => {
  const { prisma } = await import("@/lib/prisma");
  const { PUT, GET } = await import("@/app/api/esign-mock/device-sync/account-keys/route");
  userId = (await prisma.user.create({ data: { email: "a@example.com" } })).id;

  const before = { activeAmkId: "amk_v1", devices: { phone: {} }, keyring: { amk_v1: {} } };
  const rotated = { activeAmkId: "amk_2", devices: {}, keyring: { amk_v1: {}, amk_2: {} } };
  expect((await PUT(put(before))).status).toBe(200);
  expect((await PUT(put(rotated))).status).toBe(200);
  expect((await PUT(put(before))).status).toBe(409);
  expect((await (await GET()).json()).doc).toEqual(rotated);
});
