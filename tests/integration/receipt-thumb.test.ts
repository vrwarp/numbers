import { afterAll, beforeAll, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { NextRequest } from "next/server";
import { freshTestDb, removeTestDb } from "./db";

const session = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("@/auth", () => ({ currentUserId: async () => session.userId }));

const { dir } = freshTestDb("receipt-thumb");

let prisma: typeof import("@/lib/prisma")["prisma"];
let file: typeof import("@/app/api/receipts/[id]/file/route");
let one: typeof import("@/app/api/receipts/[id]/route");
let edit: typeof import("@/app/api/receipts/[id]/edit/route");
let storage: typeof import("@/lib/storage");
let owner: string;
let other: string;

beforeAll(async () => {
  process.env.DATA_DIR = dir;
  ({ prisma } = await import("@/lib/prisma"));
  storage = await import("@/lib/storage");
  file = await import("@/app/api/receipts/[id]/file/route");
  one = await import("@/app/api/receipts/[id]/route");
  edit = await import("@/app/api/receipts/[id]/edit/route");
  owner = (await prisma.user.create({ data: { email: "thumb-owner@example.com" } })).id;
  other = (await prisma.user.create({ data: { email: "thumb-other@example.com" } })).id;
});

afterAll(async () => {
  await prisma.$disconnect();
  removeTestDb(dir);
});

async function receipt(id: string, extra: { hash?: string; bytes?: Buffer } = {}) {
  const bytes =
    extra.bytes ??
    (await sharp({ create: { width: 1200, height: 1600, channels: 3, background: "#eee" } })
      .webp()
      .toBuffer());
  const filePath = await storage.saveReceiptFile(owner, `${id}.webp`, bytes);
  await prisma.receipt.create({
    data: {
      id,
      userId: owner,
      filePath,
      mimeType: "image/webp",
      originalName: `${id}.webp`,
      sizeBytes: bytes.length,
      fileSha256: extra.hash ?? createHash("sha256").update(bytes).digest("hex"),
    },
  });
  return bytes;
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
async function get(id: string, query = "", headers: Record<string, string> = {}, as = owner) {
  session.userId = as;
  return (await file.GET(
    new Request(`http://localhost/api/receipts/${id}/file${query}`, { headers }),
    ctx(id)
  )) as Response;
}
const thumbs = (id: string) =>
  fs.readdirSync(path.join(dir, "uploads", owner)).filter((f) => f.startsWith(`${id}.thumb-`));

it("serves a small rendition with its own validator, cached once", async () => {
  await receipt("t1");
  const [a, b] = await Promise.all([get("t1", "?thumb=1"), get("t1", "?thumb=1")]);
  const bytes = Buffer.from(await a.arrayBuffer());
  expect((await sharp(bytes).metadata()).width).toBe(560);
  expect(Buffer.from(await b.arrayBuffer()).equals(bytes)).toBe(true);
  expect(thumbs("t1")).toHaveLength(1);

  const full = await get("t1");
  expect(full.headers.get("etag")).not.toBe(a.headers.get("etag"));
  expect((await sharp(Buffer.from(await full.arrayBuffer())).metadata()).width).toBe(1200);
  const again = await get("t1", "?thumb=1", { "if-none-match": a.headers.get("etag")! });
  expect(again.status).toBe(304);
});

it("keeps the owner check", async () => {
  await receipt("t2");
  expect((await get("t2", "?thumb=1", {}, other)).status).toBe(404);
});

it("falls back to the stored bytes when there is no hash or no readable image", async () => {
  const plain = await receipt("t3", { hash: "" });
  expect(Buffer.from(await (await get("t3", "?thumb=1")).arrayBuffer()).equals(plain)).toBe(true);
  const junk = await receipt("t4", { bytes: Buffer.from("not an image") });
  expect(Buffer.from(await (await get("t4", "?thumb=1")).arrayBuffer()).equals(junk)).toBe(true);
});

it("never caches pixels under another version's hash", async () => {
  await receipt("t5", { hash: "0".repeat(64) });
  expect((await get("t5", "?thumb=1")).status).toBe(200);
  expect(thumbs("t5")).toEqual([]);
});

it("drops the rendition on edit and on delete", async () => {
  await receipt("t6");
  await get("t6", "?thumb=1");
  const [before] = thumbs("t6");
  const res = (await edit.POST(
    new NextRequest("http://localhost/api/receipts/t6/edit", {
      method: "POST",
      body: JSON.stringify({ rotate: 90 }),
    }),
    ctx("t6")
  )) as Response;
  expect(res.status).toBe(200);
  expect(thumbs("t6")).toEqual([]);
  await get("t6", "?thumb=1");
  expect(thumbs("t6")).toHaveLength(1);
  expect(thumbs("t6")).not.toContain(before);
  const del = (await one.DELETE(new Request("http://localhost"), ctx("t6"))) as Response;
  expect(del.status).toBe(200);
  expect(thumbs("t6")).toEqual([]);
});
