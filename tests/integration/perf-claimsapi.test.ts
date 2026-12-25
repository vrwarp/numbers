import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { freshTestDb, removeTestDb } from "./db";

/**
 * The claim-review write paths, driven through the real route handlers on a
 * real SQLite file. Two things are pinned: the resulting rows/audit trail, and
 * that the statement count does not grow with the number of rows on the claim
 * (Prisma runs on one connection, so each statement queues the whole app).
 */

const { dir, dbPath } = freshTestDb("perf-claimsapi");
process.env.AI_MOCK = "1";

const prisma = new PrismaClient({
  datasourceUrl: `file:${dbPath}?connection_limit=1`,
  log: [{ emit: "event", level: "query" }],
});
const statements: string[] = [];
prisma.$on("query", (e) => {
  statements.push(e.query);
});

let userId = "";
vi.doMock("@/lib/prisma", () => ({ prisma }));
vi.doMock("@/auth", () => ({ currentUserId: async () => userId }));
vi.doMock("@/lib/embeddings/queue", () => ({
  enqueueClaimEmbeddingDebounced: () => {},
  enqueueReceiptEmbedding: () => {},
  deleteEmbeddingsFor: async () => {},
}));

interface Row {
  ministry?: string;
  event?: string;
  amountCents?: number;
  isVerified?: boolean;
  isExcluded?: boolean;
  sortOrder?: number;
}
let seq = 0;

/** A claim with one receipt per row, rows numbered 0..n-1. */
async function makeClaim(rows: Row[], extra: Record<string, unknown> = {}) {
  const receipts = await Promise.all(
    rows.map(() =>
      prisma.receipt.create({
        data: {
          userId,
          filePath: `uploads/${userId}/${seq}.webp`,
          mimeType: "image/webp",
          originalName: `r${seq++}.webp`,
          sizeBytes: 1,
        },
      })
    )
  );
  const claim = await prisma.reimbursement.create({
    data: {
      userId,
      singleMinistry: false,
      receipts: { create: receipts.map((r) => ({ receiptId: r.id })) },
      ...extra,
    },
  });
  for (const [i, row] of rows.entries()) {
    await prisma.lineItem.create({
      data: {
        reimbursementId: claim.id,
        receiptId: receipts[i].id,
        description: `row ${i}`,
        amountCents: 100,
        sortOrder: i,
        ...row,
      },
    });
  }
  return { id: claim.id, receiptIds: receipts.map((r) => r.id) };
}

const rowsOf = (reimbursementId: string) =>
  prisma.lineItem.findMany({ where: { reimbursementId }, orderBy: { sortOrder: "asc" } });
const totalOf = async (id: string) =>
  (await prisma.reimbursement.findUniqueOrThrow({ where: { id } })).totalCents;
const auditOf = (reimbursementId: string) =>
  prisma.auditEvent.findMany({ where: { reimbursementId }, orderBy: { createdAt: "asc" } });

const json = (body: unknown) =>
  new Request("http://test/", { method: "POST", body: JSON.stringify(body) }) as never;
const params = <T extends object>(p: T) => ({ params: Promise.resolve(p) });

/** Run `fn` and return its result plus how many statements it issued. */
async function counted<T>(fn: () => Promise<T>): Promise<{ result: T; count: number }> {
  statements.length = 0;
  const result = await fn();
  // Query events are delivered asynchronously.
  await new Promise((r) => setTimeout(r, 20));
  return { result, count: statements.filter((s) => !/^(BEGIN|COMMIT)/.test(s)).length };
}

let edits: typeof import("@/lib/claim-edits");
let claims: typeof import("@/lib/claims");
let split: typeof import("@/app/api/line-items/[id]/split/route");
let merge: typeof import("@/app/api/line-items/[id]/merge/route");
let verifyAll: typeof import("@/app/api/reimbursements/[id]/verify-all/route");
let revert: typeof import("@/app/api/reimbursements/[id]/revert/route");
let archive: typeof import("@/app/api/reimbursements/[id]/archive/route");
let onClaim: typeof import("@/app/api/reimbursements/[id]/receipts/[receiptId]/route");
let owner = "";
let stranger = "";

beforeAll(async () => {
  edits = await import("@/lib/claim-edits");
  claims = await import("@/lib/claims");
  split = await import("@/app/api/line-items/[id]/split/route");
  merge = await import("@/app/api/line-items/[id]/merge/route");
  verifyAll = await import("@/app/api/reimbursements/[id]/verify-all/route");
  revert = await import("@/app/api/reimbursements/[id]/revert/route");
  archive = await import("@/app/api/reimbursements/[id]/archive/route");
  onClaim = await import("@/app/api/reimbursements/[id]/receipts/[receiptId]/route");
  owner = (await prisma.user.create({ data: { email: "owner@example.com" } })).id;
  stranger = (await prisma.user.create({ data: { email: "stranger@example.com" } })).id;
});

beforeEach(() => {
  userId = owner;
});

afterAll(async () => {
  await prisma.$disconnect();
  removeTestDb(dir);
});

describe("updateLineItem", () => {
  it("un-verifies, audits and recomputes, skipping excluded rows", async () => {
    const { id } = await makeClaim([
      { ministry: "A", isVerified: true },
      { amountCents: 250 },
      { amountCents: 999, isExcluded: true },
    ]);
    const [row] = await rowsOf(id);
    const before = await prisma.reimbursement.findUniqueOrThrow({ where: { id } });
    const out = await edits.updateLineItem(userId, row.id, { amountCents: 700 });
    expect(out.totalCents).toBe(950);
    expect(out.lineItem).toMatchObject({ amountCents: 700, isVerified: false, description: "row 0" });
    const after = await prisma.reimbursement.findUniqueOrThrow({ where: { id } });
    expect(after.totalCents).toBe(950);
    expect(after.updatedAt.getTime()).toBeGreaterThanOrEqual(before.updatedAt.getTime());
    const audit = await auditOf(id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ userId, lineItemId: row.id, action: "update" });
    expect(JSON.parse(audit[0].detail)).toEqual({
      changes: { amountCents: { from: 100, to: 700 }, isVerified: { from: true, to: false } },
    });
  });

  it("totals zero when every row is excluded, and writes no audit for a no-op", async () => {
    const { id } = await makeClaim([{}]);
    const [row] = await rowsOf(id);
    expect((await edits.updateLineItem(userId, row.id, { isExcluded: true })).totalCents).toBe(0);
    await edits.updateLineItem(userId, row.id, { isExcluded: true });
    expect(await auditOf(id)).toHaveLength(1);
  });
});

describe("updateClaimSettings", () => {
  it("mirrors onto active rows with one audit event each, in constant statements", async () => {
    const run = async (n: number) => {
      const { id } = await makeClaim([
        { ministry: "A", event: "E", isVerified: true },
        { ministry: "B", isExcluded: true },
        ...Array.from({ length: n }, () => ({ ministry: "A", event: "E" })),
        { ministry: "B", isVerified: true },
      ]);
      const { count } = await counted(() =>
        edits.updateClaimSettings(userId, id, { singleMinistry: true, claimMinistry: "C" })
      );
      return { id, count };
    };
    const small = await run(1);
    const big = await run(20);
    expect(big.count).toBe(small.count);

    const rows = await rowsOf(small.id);
    expect(rows.map((r) => [r.ministry, r.event, r.isVerified])).toEqual([
      ["C", "", false],
      ["B", "", false],
      ["C", "", false],
      ["C", "", false],
    ]);
    const audit = await auditOf(small.id);
    expect(audit.map((a) => [a.action, a.lineItemId, JSON.parse(a.detail)])).toEqual([
      [
        "update",
        rows[0].id,
        {
          changes: {
            ministry: { from: "A", to: "C" },
            event: { from: "E", to: "" },
            isVerified: { from: true, to: false },
          },
          source: "claim-ministry",
        },
      ],
      [
        "update",
        rows[2].id,
        {
          changes: { ministry: { from: "A", to: "C" }, event: { from: "E", to: "" } },
          source: "claim-ministry",
        },
      ],
      [
        "update",
        rows[3].id,
        {
          changes: { ministry: { from: "B", to: "C" }, isVerified: { from: true, to: false } },
          source: "claim-ministry",
        },
      ],
      [
        "update-claim",
        null,
        {
          changes: {
            singleMinistry: { from: false, to: true },
            claimMinistry: { from: "", to: "C" },
          },
        },
      ],
    ]);
  });

  it("adopts the most common pair when switching to single without a value", async () => {
    const { id } = await makeClaim([{ ministry: "B" }, { ministry: "A", event: "E" }, { ministry: "A", event: "E" }]);
    await edits.updateClaimSettings(userId, id, { singleMinistry: true });
    expect((await rowsOf(id)).map((r) => [r.ministry, r.event])).toEqual([["A", "E"], ["A", "E"], ["A", "E"]]);
  });

  it("leaves rows alone for a description-only patch", async () => {
    const { id } = await makeClaim([{ ministry: "A", isVerified: true }], { singleMinistry: true, claimMinistry: "Z" });
    await edits.updateClaimSettings(userId, id, { claimDescription: "retreat" });
    expect((await rowsOf(id))[0]).toMatchObject({ ministry: "A", isVerified: true });
    expect(await auditOf(id)).toHaveLength(1);
  });
});

describe("split and merge", () => {
  it("slots the new half under the original and folds it back, in constant statements", async () => {
    const run = async (n: number) => {
      const { id } = await makeClaim(Array.from({ length: n }, () => ({ ministry: "A" })));
      const before = await rowsOf(id);
      const s = await counted(() =>
        split.POST(json({ firstAmountCents: 30, secondMinistry: "B" }), params({ id: before[1].id }))
      );
      expect(s.result.status).toBe(201);
      const body = await s.result.json();
      expect(body.totalCents).toBe(n * 100);
      const rows = await rowsOf(id);
      expect(rows.map((r) => r.sortOrder)).toEqual(rows.map((_, i) => i));
      expect(rows.map((r) => r.id)).toEqual([
        before[0].id,
        before[1].id,
        body.created.id,
        ...before.slice(2).map((r) => r.id),
      ]);
      expect(rows.slice(1, 3).map((r) => [r.amountCents, r.ministry])).toEqual([[30, "A"], [70, "B"]]);

      const m = await counted(() => merge.POST(json({}), params({ id: body.created.id })));
      const merged = await m.result.json();
      expect(merged).toMatchObject({ totalCents: n * 100, lineItem: { id: before[1].id, amountCents: 100 } });
      const back = await rowsOf(id);
      expect(back.map((r) => [r.id, r.sortOrder])).toEqual(before.map((r, i) => [r.id, i]));
      expect(await totalOf(id)).toBe(n * 100);

      const audit = await auditOf(id);
      expect(audit.map((a) => [a.action, a.lineItemId])).toEqual([
        ["split", before[1].id],
        ["merge", before[1].id],
      ]);
      expect(JSON.parse(audit[0].detail)).toEqual({
        description: "row 1",
        totalCents: 100,
        firstAmountCents: 30,
        secondAmountCents: 70,
        newLineItemId: body.created.id,
        secondMinistry: "B",
        secondEvent: "",
        secondExcluded: false,
      });
      expect(JSON.parse(audit[1].detail)).toEqual({
        description: "row 1",
        mergedLineItemId: body.created.id,
        mergedDescription: "row 1",
        mergedAmountCents: 70,
        targetAmountCents: 30,
        resultAmountCents: 100,
      });
      return [s.count, m.count];
    };
    const small = await run(3);
    expect(await run(25)).toEqual(small);
  });

  it("closes pre-existing sortOrder gaps", async () => {
    const { id } = await makeClaim([{ sortOrder: 2 }, { sortOrder: 5 }, { sortOrder: 9 }]);
    const before = await rowsOf(id);
    const res = await split.POST(json({ secondExcluded: true }), params({ id: before[1].id }));
    const body = await res.json();
    expect(body.totalCents).toBe(250);
    const rows = await rowsOf(id);
    expect(rows.map((r) => [r.id, r.sortOrder])).toEqual([
      [before[0].id, 0],
      [before[1].id, 1],
      [body.created.id, 2],
      [before[2].id, 3],
    ]);
  });

  it("refuses to merge a row with nothing above it, or into an excluded one", async () => {
    const { id } = await makeClaim([{}, {}]);
    const rows = await rowsOf(id);
    expect((await merge.POST(json({}), params({ id: rows[1].id }))).status).toBe(400);
    await split.POST(json({}), params({ id: rows[0].id }));
    await prisma.lineItem.update({ where: { id: rows[0].id }, data: { isExcluded: true } });
    const res = await merge.POST(json({}), params({ id: (await rowsOf(id))[1].id }));
    expect((await res.json()).code).toBe("restoreBeforeMerge");
  });
});

describe("verify-all", () => {
  it("verifies complete rows only and returns every row in order", async () => {
    const { id } = await makeClaim([{ ministry: "A" }, {}, { ministry: " " }, { ministry: "B", isExcluded: true }]);
    const body = await (await verifyAll.POST(json({}), params({ id }))).json();
    expect(body).toMatchObject({ verified: 1, totalCents: 300 });
    expect(body.lineItems.map((r: { isVerified: boolean }) => r.isVerified)).toEqual([true, false, false, false]);
    expect(await auditOf(id)).toHaveLength(1);
    const again = await (await verifyAll.POST(json({}), params({ id }))).json();
    expect(again).toMatchObject({ verified: 0, totalCents: 300 });
    expect(await auditOf(id)).toHaveLength(1);
  });
});

describe("receipts on a claim", () => {
  it("manual entry stamps the receipt, fills the row and recomputes", async () => {
    const { id, receiptIds } = await makeClaim([{ amountCents: 0, isVerified: true }, {}]);
    const entry = { merchant: "Shop", purchaseDate: "", totalAmount: 12.5, refundAmount: 2, summary: "tape" };
    const res = await onClaim.PATCH(json(entry), params({ id, receiptId: receiptIds[0] }));
    expect(await res.json()).toMatchObject({ totalCents: 1150, lineItem: { amountCents: 1050, isVerified: false } });
    expect(await totalOf(id)).toBe(1150);
    expect(await prisma.receipt.findUnique({ where: { id: receiptIds[0] } })).toMatchObject({
      merchant: "Shop",
      extractedTotalCents: 1250,
      annotationSource: "manual",
    });
    expect((await auditOf(id)).map((a) => a.action)).toEqual(["manual-entry"]);
    const other = await makeClaim([{}]);
    const missing = await onClaim.PATCH(json(entry), params({ id, receiptId: other.receiptIds[0] }));
    expect(missing.status).toBe(404);
  });

  it("removal deletes the rows, records them and refuses the last receipt", async () => {
    const { id, receiptIds } = await makeClaim([{ amountCents: 40 }, { amountCents: 60 }]);
    const [row] = await rowsOf(id);
    const res = await onClaim.DELETE(json({}), params({ id, receiptId: receiptIds[0] }));
    expect(await res.json()).toEqual({ ok: true, totalCents: 60 });
    const [event] = await auditOf(id);
    expect(JSON.parse(event.detail)).toMatchObject({
      receiptId: receiptIds[0],
      removedLineItems: [{ id: row.id, description: "row 0", amountCents: 40 }],
    });
    expect((await onClaim.DELETE(json({}), params({ id, receiptId: receiptIds[1] }))).status).toBe(409);
    expect((await onClaim.DELETE(json({}), params({ id, receiptId: receiptIds[0] }))).status).toBe(404);
  });

  it("creates and extends a claim in constant statements", async () => {
    const pool = (await makeClaim(Array.from({ length: 40 }, () => ({})))).receiptIds;
    const run = async (n: number, offset: number) => {
      const first = await claims.resolveClaimReceipts(userId, pool.slice(offset, offset + n));
      const created = await counted(() => claims.createDraftClaim(userId, first, "manual"));
      expect(created.result.lineItems.map((it) => it.sortOrder)).toEqual(first.map((_, i) => i));
      const id = created.result.id;
      const more = await claims.resolveReceiptsToAdd(userId, id, pool.slice(offset + n, offset + 2 * n));
      const added = await counted(() => claims.addReceiptsToClaim(userId, id, more, "manual"));
      expect((await rowsOf(id)).map((r) => r.sortOrder)).toEqual(Array.from({ length: 2 * n }, (_, i) => i));
      expect(await prisma.reimbursementReceipt.count({ where: { reimbursementId: id } })).toBe(2 * n);
      return [created.count, added.count];
    };
    const small = await run(1, 0);
    expect(await run(15, 5)).toEqual(small);
  });
});

describe("tenancy and status", () => {
  it("answers 404 to a stranger on every write", async () => {
    const { id, receiptIds } = await makeClaim([{ ministry: "A" }, {}], { status: "generated" });
    const [row] = await rowsOf(id);
    userId = stranger;
    const receiptId = receiptIds[0];
    const statuses = await Promise.all([
      split.POST(json({}), params({ id: row.id })),
      merge.POST(json({}), params({ id: row.id })),
      verifyAll.POST(json({}), params({ id })),
      revert.POST(json({}), params({ id })),
      archive.POST(json({}), params({ id })),
      archive.DELETE(json({}), params({ id })),
      onClaim.DELETE(json({}), params({ id, receiptId })),
    ]);
    expect(statuses.map((r) => r.status)).toEqual([404, 404, 404, 404, 404, 404, 404]);
  });

  it("archives once, then reverts and refuses to archive the draft", async () => {
    const { id, receiptIds } = await makeClaim([{}], { status: "generated" });
    await prisma.receipt.updateMany({ where: { id: { in: receiptIds } }, data: { status: "processed" } });
    expect((await archive.POST(json({}), params({ id }))).status).toBe(200);
    expect((await archive.POST(json({}), params({ id }))).status).toBe(200);
    expect((await revert.POST(json({}), params({ id }))).status).toBe(200);
    expect((await archive.POST(json({}), params({ id }))).status).toBe(409);
    expect((await archive.DELETE(json({}), params({ id }))).status).toBe(200);
    expect((await auditOf(id)).map((a) => a.action)).toEqual(["archive-claim", "revert-to-draft"]);
    expect((await prisma.receipt.findUniqueOrThrow({ where: { id: receiptIds[0] } })).status).toBe("unassigned");
  });
});
