import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { freshTestDb, removeTestDb } from "./db";

/** Query-shape guarantees of the annotation worker: idle polls stay
 *  read-only, and the backfill sweep batches without losing its order. */

const { dir } = freshTestDb("perf-extraction");
process.env.AI_MOCK = "1";

type Prisma = typeof import("@/lib/prisma")["prisma"];
let prisma: Prisma;
let worker: typeof import("@/lib/extraction/worker");
let userId: string;

/** Count Prisma operations issued through `prisma` while `fn` runs. */
async function operations(fn: () => Promise<unknown>): Promise<string[]> {
  const seen: string[] = [];
  const models = ["extractionJob", "receipt", "extractionLog"] as const;
  const restore: (() => void)[] = [];
  for (const m of models) {
    const delegate = prisma[m] as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const op of ["findFirst", "findMany", "findUnique", "updateMany", "create", "createMany", "upsert", "deleteMany"]) {
      const original = delegate[op];
      delegate[op] = (...args: unknown[]) => {
        seen.push(`${m}.${op}`);
        return original(...args);
      };
      restore.push(() => {
        delegate[op] = original;
      });
    }
  }
  try {
    await fn();
  } finally {
    restore.forEach((r) => r());
  }
  return seen;
}

beforeAll(async () => {
  ({ prisma } = await import("@/lib/prisma"));
  worker = await import("@/lib/extraction/worker");
  userId = (await prisma.user.create({ data: { email: "perf-extraction@example.com" } })).id;
});

beforeEach(async () => {
  await prisma.extractionJob.deleteMany();
  await prisma.receipt.deleteMany();
});

afterAll(async () => {
  await prisma.$disconnect();
  removeTestDb(dir);
});

function receiptRow(i: number, extra: Record<string, unknown> = {}) {
  return {
    id: `r${String(i).padStart(4, "0")}`,
    userId,
    filePath: `uploads/x/${i}`,
    mimeType: "image/webp",
    originalName: `r${i}.jpg`,
    sizeBytes: 1,
    createdAt: new Date(1_700_000_000_000 + i * 1000),
    ...extra,
  };
}

describe("idle poll", () => {
  it("is two reads, with no write, when nothing is due", async () => {
    await prisma.extractionJob.createMany({
      data: [
        { receiptId: "done", userId, status: "done" },
        { receiptId: "later", userId, nextAttemptAt: new Date(Date.now() + 60_000) },
        {
          receiptId: "leased",
          userId,
          status: "running",
          leaseExpiresAt: new Date(Date.now() + 60_000),
        },
      ],
    });
    let outcome: string | undefined;
    const ops = await operations(async () => {
      outcome = await worker.processOne();
    });
    expect(outcome).toBe("idle");
    expect(ops).toEqual(["extractionJob.findFirst", "extractionJob.findFirst"]);
  });
});

describe("crashed lease", () => {
  it("is reclaimed at once, even behind a queued backlog", async () => {
    await prisma.extractionJob.createMany({
      data: [
        { receiptId: "ahead", userId, priority: 0 },
        {
          receiptId: "crashed",
          userId,
          priority: 1,
          status: "running",
          leaseExpiresAt: new Date(Date.now() - 1000),
        },
      ],
    });
    await worker.processOne();
    const crashed = await prisma.extractionJob.findUnique({ where: { receiptId: "crashed" } });
    expect([crashed?.status, crashed?.leaseExpiresAt]).toEqual(["queued", null]);
  });
});

describe("backfill sweep", () => {
  it("batches a large backfill and queues newest receipts first", async () => {
    await prisma.receipt.createMany({
      data: Array.from({ length: 450 }, (_, i) => receiptRow(i)),
    });
    await prisma.extractionJob.create({
      data: { receiptId: "r0010", userId, status: "done" },
    });
    let enqueued = 0;
    const ops = await operations(async () => {
      ({ enqueued } = await worker.runAnnotationSweep());
    });
    expect(enqueued).toBe(450);
    expect(ops.filter((o) => o === "extractionJob.createMany")).toHaveLength(3);
    expect(ops.filter((o) => o === "extractionJob.upsert")).toHaveLength(1);

    const queued = await prisma.extractionJob.findMany({
      where: { receiptId: { not: "r0010" } },
      orderBy: [{ priority: "asc" }, { createdAt: "asc" }],
    });
    const expected = Array.from({ length: 450 }, (_, i) => receiptRow(449 - i).id).filter(
      (id) => id !== "r0010"
    );
    expect(queued.map((j) => j.receiptId)).toEqual(expected);
    expect(new Set(queued.map((j) => `${j.status}/${j.priority}/${j.attempts}`))).toEqual(
      new Set(["queued/1/0"])
    );
    expect((await worker.runAnnotationSweep()).enqueued).toBe(0);
  });

  it("falls back to per-row upserts when a live upload won the insert race", async () => {
    const queue = await import("@/lib/extraction/queue");
    await prisma.receipt.createMany({ data: [receiptRow(1), receiptRow(2)] });
    await prisma.extractionJob.create({ data: { receiptId: "r0001", userId, priority: 0 } });
    const createdAt = new Date();
    await queue.enqueueNewAnnotationsForSweep([
      { receiptId: "r0001", userId, createdAt },
      { receiptId: "r0002", userId, createdAt },
    ]);
    const jobs = await prisma.extractionJob.findMany({ orderBy: { receiptId: "asc" } });
    expect(jobs.map((j) => [j.receiptId, j.status, j.priority])).toEqual([
      ["r0001", "queued", 0],
      ["r0002", "queued", 1],
    ]);
  });
});
