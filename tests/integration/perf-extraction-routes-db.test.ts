import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { freshTestDb, removeTestDb } from "./db";

/** The queue-health and extraction-log routes answer from fewer / better-planned
 *  queries or indexes; these pin the values and ordering they must keep returning. */

const { dir } = freshTestDb("perf-extraction-routes");
process.env.AI_MOCK = "1";

let userId = "";
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  requireUserId: async () => userId,
}));
vi.mock("@/lib/admin/guard", () => ({ requireAdmin: async () => userId }));

type Prisma = typeof import("@/lib/prisma")["prisma"];
let prisma: Prisma;
let otherId = "";

beforeAll(async () => {
  ({ prisma } = await import("@/lib/prisma"));
  userId = (await prisma.user.create({ data: { email: "a@example.com" } })).id;
  otherId = (await prisma.user.create({ data: { email: "b@example.com" } })).id;
});

afterAll(async () => {
  await prisma.$disconnect();
  removeTestDb(dir);
});

describe("GET /api/admin/extraction-jobs", () => {
  const get = async () => {
    const { GET } = await import("@/app/api/admin/extraction-jobs/route");
    return (await GET()).json();
  };

  it("reports zeros on an empty queue", async () => {
    const body = await get();
    expect(body.queue).toEqual({
      queued: 0,
      running: 0,
      failed: 0,
      done: 0,
      backfillPending: 0,
      oldestQueuedAt: null,
    });
    expect(body.receipts).toEqual({ total: 0, annotated: 0 });
    expect(body.failedJobs).toEqual([]);
  });

  it("splits counts by status and priority and names failed receipts", async () => {
    const receipt = (id: string, annotatedAt: Date | null) => ({
      id,
      userId,
      filePath: id,
      mimeType: "image/webp",
      originalName: `${id}.jpg`,
      sizeBytes: 1,
      annotatedAt,
    });
    await prisma.receipt.createMany({
      data: [receipt("r1", null), receipt("r2", new Date()), receipt("r3", null)],
    });
    const at = (n: number) => new Date(1_700_000_000_000 + n);
    await prisma.extractionJob.createMany({
      data: [
        { receiptId: "q0", userId, status: "queued", priority: 0, createdAt: at(5) },
        { receiptId: "q1", userId, status: "queued", priority: 1, createdAt: at(1) },
        { receiptId: "run1", userId, status: "running", priority: 1 },
        { receiptId: "d1", userId, status: "done", priority: 1 },
        { receiptId: "r1", userId, status: "failed", attempts: 5, lastError: "blurry" },
        { receiptId: "ghost", userId, status: "failed", attempts: 5, lastError: "gone" },
      ],
    });
    const body = await get();
    expect(body.queue).toEqual({
      queued: 2,
      running: 1,
      failed: 2,
      done: 1,
      backfillPending: 2,
      oldestQueuedAt: at(1).toISOString(),
    });
    expect(body.receipts).toEqual({ total: 3, annotated: 1 });
    const failed = Object.fromEntries(
      (body.failedJobs as { receiptId: string }[]).map((j) => [j.receiptId, j])
    );
    expect(failed.r1).toMatchObject({
      originalName: "r1.jpg",
      ownerEmail: "a@example.com",
      attempts: 5,
      lastError: "blurry",
    });
    expect(failed.ghost).toMatchObject({ originalName: null, ownerEmail: null });
  });
});

describe("GET /api/extraction-logs", () => {
  it("keeps per-claim logs and audit events tenant-scoped, ordered and typed", async () => {
    const claim = await prisma.reimbursement.create({ data: { userId } });
    const log = (over: Record<string, unknown>) => ({
      userId,
      reimbursementId: claim.id,
      model: "mock",
      prompt: "p",
      status: "success",
      durationMs: 7,
      createdAt: new Date(1_700_000_000_000),
      ...over,
    });
    await prisma.extractionLog.createMany({
      data: [
        log({ id: "tie-1" }),
        log({ id: "tie-2" }),
        log({ id: "newer", createdAt: new Date(1_700_000_005_000), errorMessage: "x" }),
        log({ id: "embed", kind: "embedding" }),
        log({ id: "foreign", userId: otherId }),
        log({ id: "unlinked", reimbursementId: null }),
      ],
    });
    const event = (over: Record<string, unknown>) => ({
      userId,
      reimbursementId: claim.id,
      action: "update",
      detail: '{"n":1}',
      createdAt: new Date(1_700_000_000_000),
      ...over,
    });
    await prisma.auditEvent.createMany({
      data: [
        event({ id: "late", createdAt: new Date(1_700_000_009_000) }),
        event({ id: "e1" }),
        event({ id: "e2" }),
        event({ id: "theirs", userId: otherId }),
      ],
    });

    const list = await import("@/app/api/extraction-logs/route");
    const url = `http://x/api/extraction-logs?reimbursementId=${claim.id}`;
    const { logs } = await (await list.GET(new NextRequest(url))).json();
    expect(logs.map((l: { id: string }) => l.id)).toEqual(["newer", "tie-2", "tie-1"]);
    expect(logs[0]).toEqual({
      id: "newer",
      reimbursementId: claim.id,
      kind: "receipt",
      model: "mock",
      status: "success",
      errorMessage: "x",
      durationMs: 7,
      createdAt: new Date(1_700_000_005_000).toISOString(),
    });

    const detail = await import("@/app/api/extraction-logs/[id]/route");
    const res = await detail.GET(new Request("http://x"), {
      params: Promise.resolve({ id: "tie-1" }),
    });
    const body = await res.json();
    expect(body.auditEvents.map((e: { id: string }) => e.id)).toEqual(["e1", "e2", "late"]);
    expect(body.auditEvents[0]).toEqual({
      id: "e1",
      userId,
      reimbursementId: claim.id,
      lineItemId: null,
      action: "update",
      detail: { n: 1 },
      createdAt: new Date(1_700_000_000_000).toISOString(),
    });
  });
});
