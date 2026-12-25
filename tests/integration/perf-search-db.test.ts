import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { freshTestDb, removeTestDb } from "./db";
import { mockEmbed } from "@/lib/embeddings/mock";

/**
 * Search runs on every keystroke-submit and filter tweak, so these pin the
 * results of its set-based queries together with what they cost.
 */

const { dir } = freshTestDb("perf-search");
process.env.EMBEDDING_MOCK = "1";

const MODEL = "mock-model-a";
let userId = "";
vi.mock("@/auth", () => ({ currentUserId: async () => userId }));

let prisma: PrismaClient;
let queries: string[] = [];
const reading = (table: string) =>
  queries.filter((q) => q.startsWith("SELECT") && q.includes(`FROM \`main\`.\`${table}\``)).length;

let exact: typeof import("@/lib/embeddings/exact");
let index: typeof import("@/lib/embeddings/index-cache");
let queryCache: typeof import("@/lib/embeddings/query-cache");
let search: typeof import("@/lib/embeddings/search");
let route: typeof import("@/app/api/search/route");
let history: typeof import("@/lib/embeddings/history");

let owner = "";
let approver = "";
let teammate = "";

async function receipt(id: string, data: Record<string, unknown> = {}) {
  await prisma.receipt.create({
    data: {
      id,
      userId: owner,
      filePath: `uploads/${owner}/${id}`,
      mimeType: "image/webp",
      originalName: `${id}.jpg`,
      sizeBytes: 1,
      ...data,
    },
  });
}

async function embed(targetId: string, text: string) {
  const v = mockEmbed(text, { model: MODEL, dim: 256 });
  await prisma.embedding.create({
    data: {
      kind: "receipt",
      targetId,
      userId: owner,
      year: 2026,
      model: MODEL,
      dim: v.length,
      vector: new Uint8Array(v.buffer.slice(0)) as Uint8Array<ArrayBuffer>,
      sourceSha256: text,
    },
  });
}

const run = (over: Partial<Parameters<typeof search.runSearch>[0]>) =>
  search.runSearch({
    userId: owner,
    isRoleHolder: false,
    query: "costco",
    types: ["receipt", "claim"],
    scope: "mine",
    ...over,
  });

beforeAll(async () => {
  const client = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
  client.$on("query", (e) => queries.push(e.query));
  prisma = client;
  (globalThis as { prisma?: PrismaClient }).prisma = client;
  exact = await import("@/lib/embeddings/exact");
  index = await import("@/lib/embeddings/index-cache");
  queryCache = await import("@/lib/embeddings/query-cache");
  search = await import("@/lib/embeddings/search");
  route = await import("@/app/api/search/route");
  history = await import("@/lib/embeddings/history");

  owner = (await prisma.user.create({ data: { email: "o@example.com" } })).id;
  approver = (await prisma.user.create({ data: { email: "a@example.com", role: "approver" } })).id;
  teammate = (await prisma.user.create({ data: { email: "t@example.com" } })).id;

  await receipt("r-costco", { merchant: "COSTCO Wholesale", extractedTotalCents: 1250 });
  await receipt("r-split", { merchant: "Target" });
  await receipt("r-pct", { merchant: "Paper", note: "100% recycled" });
  await receipt("r-plain", { merchant: "Paper", note: "100 sheets" });
  await prisma.reimbursement.create({
    data: {
      id: "c-1",
      userId: owner,
      status: "approved",
      approverUserId: approver,
      totalCents: 5000,
      claimDescription: "Retreat food",
      lineItems: {
        create: [
          { receiptId: "r-split", description: "Snacks", amountCents: 2000, ministry: "470 Summer Retreat" },
          { receiptId: "r-split", description: "Plates", amountCents: 3000, ministry: "470 Summer Retreat" },
        ],
      },
    },
  });
  await prisma.team.create({
    data: {
      name: "Retreat",
      members: { create: [{ userId: teammate }] },
      ministries: { create: [{ code: "470" }] },
    },
  });
});

afterAll(async () => {
  await prisma.$disconnect();
  removeTestDb(dir);
});

beforeEach(() => {
  queries = [];
});

describe("exact pass", () => {
  const all = { kind: "all" } as const;
  const pass = (q: string, scope: Parameters<typeof exact.exactMatchPass>[1] = all) =>
    exact.exactMatchPass(q, scope, ["receipt", "claim"]);

  it("folds ASCII case and escapes wildcards", async () => {
    expect((await pass("Costco")).receiptIds).toEqual(["r-costco"]);
    expect((await pass("100%")).receiptIds).toEqual(["r-pct"]);
  });

  it("matches amounts on the receipt, its rows, and the claim, once each", async () => {
    expect(await pass("12.50")).toEqual({ receiptIds: ["r-costco"], claimIds: [] });
    expect(await pass("$20")).toEqual({ receiptIds: ["r-split"], claimIds: ["c-1"] });
    expect((await pass("50.00")).claimIds).toEqual(["c-1"]);
  });

  it("never satisfies one query from two different rows", async () => {
    expect((await pass("snacks 20")).claimIds).toEqual(["c-1"]);
    expect((await pass("retreat plates 30")).claimIds).toEqual(["c-1"]);
    expect((await pass("snacks 30")).claimIds).toEqual([]);
    expect(await pass("20 30")).toEqual({ receiptIds: [], claimIds: [] });
  });

  it("joins line items for receipts only when an amount was typed", async () => {
    await exact.exactMatchPass("costco", all, ["receipt"]);
    expect(queries.some((q) => q.includes("LineItem"))).toBe(false);
  });

  it("keeps the allowed-id pre-filter, however many ids it holds", async () => {
    const many = Array.from({ length: 40_000 }, (_, i) => `x${i}`);
    expect(
      await pass("paper", { kind: "team", claimIds: [], receiptIds: [...many, "r-pct"] })
    ).toEqual({ receiptIds: ["r-pct"], claimIds: [] });
    expect(await pass("retreat", { kind: "decided", claimIds: [], receiptIds: [] })).toEqual({
      receiptIds: [],
      claimIds: [],
    });
  });
});

describe("index cache reload", () => {
  it("re-reads only the vectors that changed", async () => {
    await embed("r-costco", "costco wholesale");
    await embed("r-split", "target snacks");
    const ids = async () => [...(await index.indexEntries(MODEL))].map((e) => e.targetId).sort();
    expect(await ids()).toEqual(["r-costco", "r-split"]);

    index.invalidateIndexCache();
    queries = [];
    expect(await ids()).toEqual(["r-costco", "r-split"]);
    expect(queries.filter((q) => q.includes("`vector`"))).toEqual([]);

    await prisma.embedding.updateMany({ where: { targetId: "r-split" }, data: { year: 2020 } });
    await prisma.embedding.deleteMany({ where: { targetId: "r-costco" } });
    index.invalidateIndexCache();
    const after = [...(await index.indexEntries(MODEL))];
    expect(after.map((e) => [e.targetId, e.year])).toEqual([["r-split", 2020]]);
    await embed("r-costco", "costco wholesale");
    index.invalidateIndexCache();
  });

  it("keeps a worker delta that lands while a reload is in flight", async () => {
    index.invalidateIndexCache();
    const loading = index.indexEntries(MODEL);
    const vector = new Float32Array(256);
    index.indexCacheUpsert(
      { kind: "receipt", targetId: "r-late", userId: owner, year: 2026, vector },
      MODEL
    );
    index.indexCacheRemove("receipt", "r-split");
    expect([...(await loading)].map((e) => e.targetId).sort()).toEqual(["r-costco", "r-late"]);
    index.invalidateIndexCache();
  });
});

describe("query vectors", () => {
  it("shares one embed between identical in-flight queries and never caches a failure", async () => {
    let calls = 0;
    const slow = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 5));
      return new Float32Array([1]);
    };
    await Promise.all([queryCache.queryVector("k", slow), queryCache.queryVector("k", slow)]);
    await queryCache.queryVector("k", slow);
    expect(calls).toBe(1);

    const fail = () => Promise.reject(new Error("down"));
    await expect(queryCache.queryVector("bad", fail)).rejects.toThrow("down");
    expect(await queryCache.queryVector("bad", slow)).toEqual(new Float32Array([1]));
  });
});

describe("runSearch", () => {
  it("dedupes semantic hits against exact ones and logs one AI call per new query", async () => {
    const [a, b] = await Promise.all([run({}), run({ types: ["receipt"] })]);
    expect(a.exact.map((i) => i.id)).toEqual(["r-costco"]);
    expect(b.exact.map((i) => i.id)).toEqual(["r-costco"]);
    expect(a.groups.flatMap((g) => g.items.map((i) => i.id))).not.toContain("r-costco");
    expect(a.exact[0].ownerName).toBeUndefined();
    expect(await prisma.extractionLog.count({ where: { kind: "embedding", prompt: "query" } })).toBe(1);
  });

  it("degrades to the exact pass, with the failure logged", async () => {
    const r = await run({ query: "__EMBED_FAIL__" });
    expect(r.degraded).toBe("semanticUnavailable");
    expect(await prisma.extractionLog.count({ where: { kind: "embedding", status: "error" } })).toBe(1);
  });

  it("summarises pending jobs per kind", async () => {
    const at = new Date("2030-01-01T00:00:00.000Z");
    await prisma.embeddingJob.createMany({
      data: [
        { kind: "receipt", targetId: "p1", userId: owner, model: MODEL },
        { kind: "claim", targetId: "p2", userId: owner, model: MODEL, nextAttemptAt: at },
        { kind: "claim", targetId: "p3", userId: owner, model: MODEL, nextAttemptAt: new Date(at.getTime() + 1) },
        { kind: "claim", targetId: "p4", userId: owner, model: MODEL, status: "done" },
      ],
    });
    expect((await run({})).indexed).toEqual({
      myPendingReceipts: 1,
      myPendingClaims: 2,
      myNextReadyAt: at.toISOString(),
    });
  });

  it("pages the decided browse without gaps or overlap", async () => {
    await prisma.reimbursement.createMany({
      data: Array.from({ length: 40 }, (_, i) => ({
        id: `d-${String(i).padStart(2, "0")}`,
        userId: owner,
        status: "paid",
        approverUserId: approver,
        // Pairs share a timestamp: the page boundary must still be stable.
        decidedAt: new Date(1_700_000_000_000 - Math.floor(i / 2) * 1000),
      })),
    });
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await run({ userId: approver, scope: "decided", query: "", cursor });
      seen.push(...page.groups.flatMap((g) => g.items.map((i) => i.id)));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(41);
    expect(new Set(seen).size).toBe(41);
    expect(seen.slice(0, 4)).toEqual(["d-00", "d-01", "d-02", "d-03"]);
  });

  it("browses and searches a team past Prisma's parameter chunk size", async () => {
    const ids = Array.from({ length: 1100 }, (_, i) => `t-${String(i).padStart(4, "0")}`);
    await prisma.receipt.createMany({
      data: ids.map((id, i) => ({
        id,
        userId: owner,
        filePath: id,
        mimeType: "image/webp",
        originalName: `${id}.jpg`,
        sizeBytes: 1,
        createdAt: new Date(1_600_000_000_000 - i * 1000),
      })),
    });
    await prisma.lineItem.createMany({
      data: ids.map((receiptId) => ({
        reimbursementId: "c-1",
        receiptId,
        description: "x",
        amountCents: 1,
        ministry: "470 Summer Retreat",
      })),
    });
    const page = await run({ userId: teammate, scope: "team", query: "" });
    const items = page.groups.flatMap((g) => g.items.map((i) => i.id));
    expect(items).toEqual(["r-split", ...ids.slice(0, 19)]);
    expect(page.nextCursor).toBe("20");

    const found = await run({ userId: teammate, scope: "team", query: "costco" });
    const all = [found.best, ...found.exact, ...found.groups.flatMap((g) => g.items)];
    expect(all.map((i) => i?.id)).not.toContain("r-costco"); // not under the team's codes
  });
});

describe("POST /api/search", () => {
  const post = (body: unknown) =>
    route.POST(
      new Request("http://x/api/search", { method: "POST", body: JSON.stringify(body) }) as never
    ) as Promise<Response>;

  it("reads no grants for a search of your own items, and still records it", async () => {
    userId = owner;
    queries = [];
    expect((await post({ query: "snacks" })).status).toBe(200);
    expect(reading("TeamMember")).toBe(0);
    expect(queries.some((q) => q.includes("approvalsPaused"))).toBe(false);
    await vi.waitFor(async () =>
      expect(await history.listSearchHistory(owner)).toEqual(["snacks"])
    );
  });

  it("still 404s every wider scope without its grant", async () => {
    userId = owner;
    for (const scope of ["all", "decided", "team"])
      expect((await post({ query: "snacks", scope })).status).toBe(404);
    userId = approver;
    expect((await post({ query: "snacks", scope: "all" })).status).toBe(200);
    userId = teammate;
    expect((await post({ query: "snacks", scope: "team" })).status).toBe(200);
    expect((await post({ query: "snacks", scope: "all" })).status).toBe(404);
  });
});
