import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { gunzipSync } from "node:zlib";
import { freshTestDb, removeTestDb } from "./db";

const session = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("@/auth", () => ({ currentUserId: async () => session.userId }));

const { dir } = freshTestDb("perf-receiptsapi");

type Prisma = typeof import("@/lib/prisma")["prisma"];
let prisma: Prisma;
let storage: typeof import("@/lib/storage");
let list: typeof import("@/app/api/receipts/route");
let one: typeof import("@/app/api/receipts/[id]/route");
let file: typeof import("@/app/api/receipts/[id]/file/route");
let preview: typeof import("@/app/api/receipts/[id]/preview/route");
let pdfPreview: typeof import("@/lib/pdf/preview");
let userId: string;

beforeAll(async () => {
  process.env.DATA_DIR = dir;
  ({ prisma } = await import("@/lib/prisma"));
  storage = await import("@/lib/storage");
  pdfPreview = await import("@/lib/pdf/preview");
  list = await import("@/app/api/receipts/route");
  one = await import("@/app/api/receipts/[id]/route");
  file = await import("@/app/api/receipts/[id]/file/route");
  preview = await import("@/app/api/receipts/[id]/preview/route");
  userId = (await prisma.user.create({ data: { email: "perf-receipts@example.com" } })).id;
});

beforeEach(() => {
  session.userId = userId;
});

afterAll(async () => {
  await prisma.$disconnect();
  removeTestDb(dir);
});

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const req = (path: string, init?: ConstructorParameters<typeof NextRequest>[1]) =>
  new NextRequest(`http://localhost${path}`, init);

async function png(name: string, shade: number): Promise<File> {
  const bytes = await sharp({
    create: { width: 300, height: 400, channels: 3, background: { r: shade, g: shade, b: shade } },
  })
    .png()
    .toBuffer();
  return new File([new Uint8Array(bytes)], name, { type: "image/png" });
}

async function pdf(name: string, pages: number): Promise<File> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([200, 260]);
  return new File([new Uint8Array(await doc.save())], name, { type: "application/pdf" });
}

async function upload(files: File[]) {
  const form = new FormData();
  for (const f of files) form.append("files", f);
  const res = (await list.POST(req("/api/receipts", { method: "POST", body: form }))) as Response;
  return { status: res.status, body: await res.json() };
}

describe("upload", () => {
  it("stores a batch in upload order", async () => {
    const names = ["a.png", "b.png", "c.pdf", "d.png", "e.png"];
    const { status, body } = await upload(
      await Promise.all(names.map((n, i) => (n.endsWith("pdf") ? pdf(n, 1) : png(n, 40 * i))))
    );
    expect(status).toBe(201);
    expect(body.receipts.map((r: { originalName: string }) => r.originalName)).toEqual(names);
  });

  it("keeps the files before a bad one and stores nothing after it", async () => {
    const { status, body } = await upload([
      await png("ok-1.png", 10),
      await png("ok-2.png", 20),
      new File(["x"], "bad.txt", { type: "text/plain" }),
      await png("late.png", 30),
    ]);
    expect(status).toBe(415);
    expect(body.code).toBe("unsupportedFileType");
    const stored = await prisma.receipt.findMany({
      where: { userId, originalName: { in: ["ok-1.png", "ok-2.png", "late.png"] } },
      orderBy: { createdAt: "asc" },
    });
    expect(stored.map((r) => r.originalName)).toEqual(["ok-1.png", "ok-2.png"]);
  });
});

describe("list", () => {
  it("gzips the list only for clients that accept it, with the same body", async () => {
    const plain = (await list.GET(req("/api/receipts"))) as Response;
    const packed = (await list.GET(
      req("/api/receipts", { headers: { "accept-encoding": "gzip, br" } })
    )) as Response;
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(packed.headers.get("content-encoding")).toBe("gzip");
    expect(packed.headers.get("cache-control")).toBe("no-store");
    const body = await plain.json();
    expect(body.receipts.length).toBeGreaterThan(5);
    expect(JSON.parse(gunzipSync(Buffer.from(await packed.arrayBuffer())).toString())).toEqual(body);
  });
});

describe("file", () => {
  it("answers a weakened ETag with 304, and gives unhashed files a validator", async () => {
    const { body } = await upload([await png("etag.png", 90)]);
    const id = body.receipts[0].id;
    const get = async (query: string, etag?: string) =>
      (await file.GET(
        req(`/api/receipts/${id}/file${query}`, etag ? { headers: { "if-none-match": etag } } : {}),
        ctx(id)
      )) as Response;

    const full = await get("");
    const etag = full.headers.get("etag")!;
    expect(full.headers.get("cache-control")).toContain("private");
    const row = await prisma.receipt.findUniqueOrThrow({ where: { id } });
    const bytes = Buffer.from(await full.arrayBuffer());
    expect(bytes.equals(await storage.readStoredFile(row.filePath))).toBe(true);
    expect((await get("", etag)).status).toBe(304);
    expect((await get("", `W/${etag}`)).status).toBe(304);
    expect((await get("", `"other", W/${etag}`)).status).toBe(304);
    expect((await get("", '"other"')).status).toBe(200);

    const original = (await get("?original=1")).headers.get("etag")!;
    expect((await get("?original=1", original)).status).toBe(304);
    await prisma.receipt.update({ where: { id }, data: { fileSha256: "" } });
    const unhashed = (await get("")).headers.get("etag")!;
    expect((await get("", unhashed)).status).toBe(304);
    await storage.saveReceiptFile(userId, `${id}.webp`, Buffer.from("changed"));
    expect((await get("", unhashed)).status).toBe(200);

    session.userId = (await prisma.user.create({ data: { email: "stranger@example.com" } })).id;
    expect((await get("", etag)).status).toBe(404);
  });
});

describe("preview", () => {
  it("shares one render between concurrent requests, then serves the cache", async () => {
    const { body } = await upload([await pdf("shared.pdf", 3)]);
    const id = body.receipts[0].id;
    const render = vi.spyOn(sharp.prototype, "webp");
    const get = async (query = "") =>
      (await preview.GET(req(`/api/receipts/${id}/preview${query}`), ctx(id))) as Response;
    const [thumb, manifest, last] = await Promise.all([get("?page=1"), get(), get("?page=3")]);
    expect(render).toHaveBeenCalledTimes(3); // 3 blank pages, one rung each
    render.mockRestore();
    expect(await manifest.json()).toEqual({ pages: 3, omitted: 0 });
    expect(last.status).toBe(200);
    const fresh = Buffer.from(await thumb.arrayBuffer());
    const cached = Buffer.from(await (await get("?page=1")).arrayBuffer());
    expect(fresh.equals(cached)).toBe(true);
    expect((await get("?page=4")).status).toBe(400);
  });

  it("rejects every waiter when the PDF is unreadable, and retries next time", async () => {
    const { body } = await upload([new File(["junk"], "junk.pdf", { type: "application/pdf" })]);
    const id = body.receipts[0].id;
    const get = async (query = "") =>
      (await preview.GET(req(`/api/receipts/${id}/preview${query}`), ctx(id))) as Response;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const both = await Promise.all([get("?page=1"), get()]);
    expect(both.map((r) => r.status)).toEqual([500, 500]);
    expect((await get("?page=1")).status).toBe(500);
    errors.mockRestore();
  });

  it("reports pages as they finish, in order", async () => {
    const seen: number[] = [];
    const bytes = Buffer.from(await (await pdf("p.pdf", 4)).arrayBuffer());
    const { pages } = await pdfPreview.renderPdfPreviewPages(bytes, (_webp, page) => {
      seen.push(page);
    });
    expect(seen).toEqual([1, 2, 3, 4]);
    expect(pages).toHaveLength(4);
  });
});

describe("note + delete", () => {
  it("skips the write for an unchanged note", async () => {
    const { body } = await upload([await png("note.png", 120)]);
    const id = body.receipts[0].id;
    const patch = async (note: string) =>
      (await one.PATCH(
        req(`/api/receipts/${id}`, { method: "PATCH", body: JSON.stringify({ note }) }),
        ctx(id)
      )) as Response;
    expect(await (await patch("lunch")).json()).toEqual({ receipt: { id, note: "lunch" } });
    expect(await (await patch(" lunch ")).json()).toEqual({ receipt: { id, note: "lunch" } });
  });

  it("removes the row, its queue/search rows and every file", async () => {
    const { body } = await upload([await pdf("gone.pdf", 2)]);
    const id = body.receipts[0].id;
    await preview.GET(req(`/api/receipts/${id}/preview`), ctx(id));
    const { filePath } = await prisma.receipt.findUniqueOrThrow({ where: { id } });
    await prisma.embeddingJob.create({
      data: { kind: "receipt", targetId: id, userId, model: "m" },
    });
    const res = (await one.DELETE(new Request("http://localhost/"), ctx(id))) as Response;
    expect(res.status).toBe(200);
    expect(await prisma.receipt.count({ where: { id } })).toBe(0);
    expect(await prisma.embeddingJob.count({ where: { targetId: id } })).toBe(0);
    expect(await prisma.extractionJob.count({ where: { receiptId: id } })).toBe(0);
    for (const p of [filePath, storage.previewManifestPath(filePath), storage.previewPagePath(filePath, 1)]) {
      expect(await storage.storedFileExists(p)).toBe(false);
    }
  });

  it("refuses to delete a receipt that is on a claim", async () => {
    const { body } = await upload([await png("held.png", 150)]);
    const id = body.receipts[0].id;
    await prisma.reimbursement.create({
      data: { userId, receipts: { create: { receiptId: id } } },
    });
    const res = (await one.DELETE(new Request("http://localhost/"), ctx(id))) as Response;
    expect(res.status).toBe(409);
    expect(await prisma.receipt.count({ where: { id } })).toBe(1);
  });
});

describe("review: early stop + index cache", () => {
  it("renders nothing past page 1 when onPage throws there", async () => {
    const bytes = Buffer.from(await (await pdf("stop.pdf", 3)).arrayBuffer());
    const encode = vi.spyOn(sharp.prototype, "webp");
    const draw = vi.spyOn(sharp.prototype, "flatten");
    await expect(
      pdfPreview.renderPdfPreviewPages(bytes, () => {
        throw new Error("enough");
      })
    ).rejects.toThrow("enough");
    expect(draw).toHaveBeenCalledTimes(1);
    encode.mockRestore();
    draw.mockRestore();
  });

  it("drops a deleted receipt's vector from the in-memory search index", async () => {
    const cache = await import("@/lib/embeddings/index-cache");
    const { body } = await upload([await png("vector.png", 130)]);
    const id = body.receipts[0].id;
    await cache.indexEntries("perf-test-model");
    cache.indexCacheUpsert(
      { kind: "receipt", targetId: id, userId, year: 2026, vector: new Float32Array(2) },
      "perf-test-model"
    );
    const held = async () =>
      [...(await cache.indexEntries("perf-test-model"))].some((e) => e.targetId === id);
    expect(await held()).toBe(true);
    await one.DELETE(req(`/api/receipts/${id}`, { method: "DELETE" }), ctx(id));
    expect(await held()).toBe(false);
  });
});
