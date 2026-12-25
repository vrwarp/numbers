import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { freshTestDb, removeTestDb } from "./db";

/**
 * The embedding ingest path on a real SQLite db: the set-based sweep must queue
 * exactly what the per-row upserts did, and an unchanged corpus must stay cheap.
 */

const { dir } = freshTestDb("perf-ingest");
process.env.EMBEDDING_MOCK = "1";
process.env.EMBEDDING_DRAFT_IDLE_MS = "600000";

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let worker: typeof import("@/lib/embeddings/worker");
let queue: typeof import("@/lib/embeddings/queue");
let settings: typeof import("@/lib/embeddings/settings");
let index: typeof import("@/lib/embeddings/index-cache");
let content: typeof import("@/lib/embeddings/content");
let userId: string;
let model: string;
const wake = vi.fn();
let statements = 0;

beforeAll(async () => {
  const { PrismaClient } = await import("@prisma/client");
  const client = new PrismaClient({
    datasourceUrl: `${process.env.DATABASE_URL}?connection_limit=1`,
    log: [{ emit: "event", level: "query" }],
  });
  client.$on("query", () => statements++);
  vi.doMock("@/lib/prisma", () => ({ prisma: client }));
  ({ prisma } = await import("@/lib/prisma"));
  worker = await import("@/lib/embeddings/worker");
  queue = await import("@/lib/embeddings/queue");
  settings = await import("@/lib/embeddings/settings");
  index = await import("@/lib/embeddings/index-cache");
  content = await import("@/lib/embeddings/content");
  (globalThis as { __embedWake?: () => void }).__embedWake = wake;
  userId = (await prisma.user.create({ data: { email: "ingest@example.com", fullName: "In" } })).id;
  model = (await settings.embeddingSettings())!.model;
});

beforeEach(async () => {
  await prisma.embeddingJob.deleteMany({});
  await prisma.embedding.deleteMany({});
  await prisma.reimbursement.deleteMany({});
  await prisma.receipt.deleteMany({});
  index.invalidateIndexCache();
  wake.mockClear();
});

afterAll(async () => {
  await prisma.$disconnect();
  removeTestDb(dir);
});

const makeReceipt = (n: number) =>
  prisma.receipt.create({
    data: {
      userId,
      filePath: `uploads/${userId}/${n}.webp`,
      mimeType: "image/webp",
      originalName: `${n}.webp`,
      sizeBytes: 1,
      fileSha256: `sha-${n}`,
      merchant: `Shop ${n}`,
      purchaseDate: "2026-03-04",
    },
  });

async function indexReceipt(r: Awaited<ReturnType<typeof makeReceipt>>, year = 2026) {
  await prisma.embedding.create({
    data: {
      kind: "receipt",
      targetId: r.id,
      userId,
      year,
      model,
      dim: 1,
      vector: new Uint8Array(new Float32Array([1]).buffer),
      sourceSha256: content.receiptFingerprint(r),
    },
  });
}

const entries = async () => [...(await index.indexEntries(model))];

/** Count the SQL statements `fn` issues. */
async function countCalls(fn: () => Promise<unknown>): Promise<number> {
  const before = statements;
  await fn();
  return statements - before;
}

describe("runSweep", () => {
  it("queues new, re-queues finished, and leaves queued/unchanged-failed/fresh rows alone", async () => {
    const [fresh, done, failedSame, failedChanged, queued, unseen] = await Promise.all(
      [1, 2, 3, 4, 5, 6].map(makeReceipt)
    );
    await indexReceipt(fresh);
    const job = (targetId: string, data: object) =>
      prisma.embeddingJob.create({ data: { kind: "receipt", targetId, userId, model, ...data } });
    await job(done.id, { status: "done", attempts: 3, generation: 4 });
    await job(failedSame.id, { status: "failed", failedSourceSha256: content.receiptFingerprint(failedSame) });
    await job(failedChanged.id, { status: "failed", failedSourceSha256: "old", attempts: 8 });
    await job(queued.id, { status: "queued", generation: 2 });
    await job("gone", { status: "queued" });

    expect(await worker.runSweep()).toEqual({ enqueued: 3 });
    const rows = await prisma.embeddingJob.findMany();
    const by = new Map(rows.map((r) => [r.targetId, r]));
    expect(by.has("gone")).toBe(false);
    expect(by.has(fresh.id)).toBe(false);
    expect(by.get(done.id)).toMatchObject({ status: "queued", attempts: 0, generation: 5, priority: 0 });
    expect(by.get(failedSame.id)).toMatchObject({ status: "failed" });
    expect(by.get(failedChanged.id)).toMatchObject({ status: "queued", attempts: 0, generation: 1 });
    expect(by.get(queued.id)).toMatchObject({ status: "queued", generation: 2 });
    expect(by.get(unseen.id)).toMatchObject({ status: "queued", priority: 1, generation: 0, userId });
    expect(wake).toHaveBeenCalled();
  });

  it("costs the same number of statements however many documents need indexing", async () => {
    await Promise.all([1, 2].map(makeReceipt));
    const few = await countCalls(() => worker.runSweep());
    await Promise.all(Array.from({ length: 40 }, (_, i) => makeReceipt(100 + i)));
    const many = await countCalls(() => worker.runSweep());
    expect(many).toBe(few);
    expect(await prisma.embeddingJob.count()).toBe(42);
  });

  it("falls back to upserts when a live enqueue wins the race for a row", async () => {
    const r = await makeReceipt(1);
    queue.enqueueReceiptEmbedding(r.id, userId);
    await vi.waitFor(async () => expect(await prisma.embeddingJob.count()).toBe(1));
    await queue.enqueueManyForSweep(model, [{ kind: "receipt", targetId: r.id, userId }]);
    expect(await prisma.embeddingJob.findFirst()).toMatchObject({ status: "queued", generation: 1, priority: 0 });
  });

  it("keeps the loaded index across a no-op sweep, and re-stamps moved years", async () => {
    const [a, b] = await Promise.all([1, 2].map(makeReceipt));
    await indexReceipt(a);
    await indexReceipt(b);
    await index.indexEntries(model);
    await worker.runSweep();
    expect(await countCalls(() => index.indexEntries(model))).toBe(0);

    await prisma.embedding.updateMany({ data: { year: 2020 } });
    await worker.runSweep();
    expect((await entries()).map((e) => e.year)).toEqual([2026, 2026]);
  });
});

describe("processOne", () => {
  it("embeds, persists, then finalizes an unchanged re-run without re-embedding", async () => {
    const claim = await prisma.reimbursement.create({
      data: { userId, claimDescription: "Retreat", totalCents: 100 },
    });
    queue.enqueueClaimEmbeddingNow(claim.id, userId);
    await vi.waitFor(async () => expect(await prisma.embeddingJob.count()).toBe(1));
    expect(await worker.processOne()).toBe(true);
    const first = await prisma.embedding.findFirstOrThrow();
    const logs = await prisma.extractionLog.count({ where: { kind: "embedding", status: "success" } });

    queue.enqueueClaimEmbeddingNow(claim.id, userId);
    await vi.waitFor(async () =>
      expect(await prisma.embeddingJob.findFirst()).toMatchObject({ status: "queued" })
    );
    expect(await worker.processOne()).toBe(true);
    expect(await prisma.embeddingJob.findFirst()).toMatchObject({ status: "done", leaseExpiresAt: null });
    expect((await prisma.embedding.findFirstOrThrow()).updatedAt).toEqual(first.updatedAt);
    expect(await prisma.extractionLog.count({ where: { kind: "embedding", status: "success" } })).toBe(logs);
    expect(await worker.processOne()).toBe(false);
  });

  it("logs a failure against the job's owner and backs off", async () => {
    const claim = await prisma.reimbursement.create({
      data: { userId, claimDescription: "__EMBED_FAIL__", totalCents: 100 },
    });
    await queue.enqueueManyForSweep(model, [{ kind: "claim", targetId: claim.id, userId }]);
    expect(await worker.processOne()).toBe(true);
    expect(await prisma.embeddingJob.findFirst()).toMatchObject({ status: "queued", attempts: 1 });
    expect(
      await prisma.extractionLog.findFirst({ where: { kind: "embedding", status: "error", userId } })
    ).toMatchObject({ prompt: `claim ${claim.id}` });
  });
});

describe("enqueue + settings", () => {
  it("wakes the worker for runnable jobs only", async () => {
    queue.enqueueClaimEmbeddingDebounced("c1", userId);
    await vi.waitFor(async () => expect(await prisma.embeddingJob.count()).toBe(1));
    expect(wake).not.toHaveBeenCalled();
    queue.enqueueClaimEmbeddingNow("c1", userId);
    await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(1));
  });

  it("shares one settings read and re-reads at once after an invalidation", async () => {
    settings.invalidateEmbeddingSettingsCache();
    const three = () =>
      Promise.all([settings.embeddingSettings(), settings.embeddingEnabled(), settings.embeddingEnabled()]);
    expect(await countCalls(three)).toBe(1);
    expect(await countCalls(three)).toBe(0);
    await prisma.embeddingSettings.updateMany({ data: { minScoreMilli: 321 } });
    settings.invalidateEmbeddingSettingsCache();
    expect((await settings.embeddingSettings())!.minScoreMilli).toBe(321);
  });

  it("drops a deleted target from the loaded index", async () => {
    const r = await makeReceipt(1);
    await indexReceipt(r);
    expect(await entries()).toHaveLength(1);
    await queue.deleteEmbeddingsFor("receipt", r.id);
    expect(await countCalls(() => index.indexEntries(model))).toBe(0);
    expect(await entries()).toHaveLength(0);
  });
});

describe("GET /api/admin/embeddings", () => {
  it("reads queue details only for the states that show them", async () => {
    vi.doMock("@/lib/admin/guard", () => ({ requireAdmin: async () => userId }));
    const { GET } = await import("@/app/api/admin/embeddings/route");
    await settings.embeddingSettings();

    let body = await (await GET()).json();
    expect(await countCalls(GET)).toBe(2);
    expect(body.queue).toEqual({
      queued: 0, running: 0, failed: 0, done: 0, indexed: 0, rebuildPending: 0,
      oldestQueuedAt: null, avgItemMs: 15000,
    });
    expect(body.failedJobs).toEqual([]);

    const job = (targetId: string, data: object) =>
      prisma.embeddingJob.create({ data: { kind: "receipt", targetId, userId, model, ...data } });
    const oldest = await job("a", { status: "queued", priority: 1 });
    await job("b", { status: "running", priority: 1 });
    await job("c", { status: "queued", priority: 0 });
    await job("d", { status: "done", priority: 1 });
    const failed = await job("e", { status: "failed", lastError: "boom" });
    body = await (await GET()).json();
    expect(body.queue).toMatchObject({
      queued: 2, running: 1, failed: 1, done: 1, rebuildPending: 2,
      oldestQueuedAt: oldest.createdAt.toISOString(),
    });
    expect(body.failedJobs).toEqual([
      { id: failed.id, kind: "receipt", targetId: "e", lastError: "boom", updatedAt: failed.updatedAt.toISOString() },
    ]);
  });
});
