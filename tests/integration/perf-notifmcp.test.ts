import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { freshTestDb, removeTestDb } from "./db";

/**
 * DB-backed guards for the notification outbox and MCP read paths: the
 * statement counts that keep them cheap, and the behavior those savings must
 * not change (dedupe, pruning, totals, throttled touches).
 */

const { dir } = freshTestDb("perf-notifmcp");
process.env.PUSH_MOCK = "1";
process.env.NOTIFY_POLL_MS = "60000";

let sessionUserId = "";
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  requireUserId: async () => sessionUserId,
}));
vi.mock("@/i18n/request", () => ({ resolveLocale: async () => "en" }));

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let enqueue: typeof import("@/lib/notifications/enqueue");
let tokens: typeof import("@/lib/mcp/tokens");
let data: typeof import("@/lib/mcp/data");
let feedback: typeof import("@/lib/mcp/feedback");

async function makeUser(tag: string, extra: Record<string, unknown> = {}) {
  return prisma.user.create({
    data: { email: `${tag}@example.com`, fullName: tag, notifyEnabled: true, ...extra },
  });
}

/** Record calls to one Prisma method while still running it (vi.spyOn can't
 *  read the original off Prisma's proxied delegates). */
async function recordCalls(
  delegate: unknown,
  method: string,
  body: (calls: unknown[][]) => Promise<void>
): Promise<void> {
  const target = delegate as Record<string, (...args: unknown[]) => unknown>;
  const original = target[method];
  const calls: unknown[][] = [];
  target[method] = (...args) => {
    calls.push(args);
    return original.apply(target, args);
  };
  try {
    await body(calls);
  } finally {
    target[method] = original;
  }
}

const sinkLines = () => {
  const file = path.join(dir, "push-mock.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { token: string; recipientId: string; title: string });
};

beforeAll(async () => {
  ({ prisma } = await import("@/lib/prisma"));
  enqueue = await import("@/lib/notifications/enqueue");
  tokens = await import("@/lib/mcp/tokens");
  data = await import("@/lib/mcp/data");
  feedback = await import("@/lib/mcp/feedback");
});

afterAll(async () => {
  await prisma.$disconnect();
  removeTestDb(dir);
});

describe("notification enqueue", () => {
  it("fans finance-queue out in one insert, and a partial replay still adds the new rows", async () => {
    const owner = await makeUser("owner");
    const actor = await makeUser("actor", { role: "admin" });
    const t1 = await makeUser("t1", { role: "treasurer" });
    const t2 = await makeUser("t2", { role: "treasurer" });
    const claim = { id: "claim-1", userId: owner.id, submitSeq: 1, claimEvent: "Retreat" };
    const financeRows = () =>
      prisma.notificationJob.findMany({ where: { kind: "finance-queue", targetId: claim.id } });

    await recordCalls(prisma.notificationJob, "createMany", async (calls) => {
      enqueue.notifyDecision(claim, "approved", actor.id);
      await vi.waitFor(async () => expect(await financeRows()).toHaveLength(2));
      // Owner's claim-approved + one statement for the whole fan-out.
      expect(calls).toHaveLength(2);
    });
    expect((await financeRows()).map((r) => r.userId).sort()).toEqual([t1.id, t2.id].sort());

    const t3 = await makeUser("t3", { role: "treasurer" });
    enqueue.notifyDecision(claim, "approved", actor.id);
    await vi.waitFor(async () => expect(await financeRows()).toHaveLength(3));
    expect((await financeRows()).map((r) => r.userId)).toContain(t3.id);
    expect(await prisma.notificationJob.count({ where: { kind: "claim-approved" } })).toBe(1);
    await prisma.notificationJob.deleteMany();
  });
});

describe("notification worker", () => {
  it("delivers to every device, prunes dead ones, and wakes without waiting out the poll", async () => {
    const user = await makeUser("devices");
    const fresh = new Date();
    await prisma.pushToken.createMany({
      data: [
        { userId: user.id, token: "tok-en", locale: "en" },
        { userId: user.id, token: "tok-hans", locale: "zh-Hans" },
        { userId: user.id, token: "tok-fresh", locale: "en", lastSendOkAt: fresh },
        { userId: user.id, token: "tok-unregistered", locale: "en" },
      ],
    });
    const { startNotificationWorker } = await import("@/lib/notifications/worker");
    const worker = startNotificationWorker();
    try {
      await enqueue.enqueueSelfTest(user.id);
      await vi.waitFor(
        async () =>
          expect((await prisma.notificationJob.findFirst({ where: { userId: user.id } }))?.status).toBe("sent"),
        { timeout: 5000 }
      );
      const sent = sinkLines().filter((l) => l.recipientId === user.id);
      expect(sent.map((l) => l.token).sort()).toEqual(["tok-en", "tok-fresh", "tok-hans"]);
      expect(new Set(sent.map((l) => l.title)).size).toBe(2);
      const rows = await prisma.pushToken.findMany({ where: { userId: user.id } });
      expect(rows.map((r) => r.token).sort()).toEqual(["tok-en", "tok-fresh", "tok-hans"]);
      expect(rows.every((r) => r.lastSendOkAt)).toBe(true);
      expect(rows.find((r) => r.token === "tok-fresh")?.lastSendOkAt?.getTime()).toBe(fresh.getTime());
    } finally {
      worker.stop();
    }
  });

  it("recovers a crashed job whose lease expired when the worker boots", async () => {
    const user = await makeUser("crashed");
    await prisma.notificationJob.create({
      data: {
        userId: user.id,
        kind: "self-test",
        category: "",
        dedupeKey: "crashed-1",
        payloadJson: JSON.stringify({ occurredAt: new Date().toISOString() }),
        status: "running",
        leaseExpiresAt: new Date(Date.now() - 1000),
      },
    });
    const { startNotificationWorker } = await import("@/lib/notifications/worker");
    const worker = startNotificationWorker();
    try {
      await vi.waitFor(async () => {
        const job = await prisma.notificationJob.findUnique({ where: { dedupeKey: "crashed-1" } });
        expect(job?.status).toBe("skipped");
        expect(job?.lastError).toBe("no-tokens");
      });
    } finally {
      worker.stop();
    }
  });
});

describe("push token route", () => {
  const post = async (body: unknown) => {
    const { POST } = await import("@/app/api/notifications/token/route");
    const { NextRequest } = await import("next/server");
    const res = await POST(
      new NextRequest("http://x/api/notifications/token", { method: "POST", body: JSON.stringify(body) })
    );
    return (await res.json()) as {
      known: boolean;
      live: boolean;
      devices: { id: string; label: string; current: boolean }[];
    };
  };

  it("registers, pings, never steals on a ping, and re-parents on register", async () => {
    const a = await makeUser("tok-a");
    const b = await makeUser("tok-b");
    sessionUserId = a.id;
    expect(await post({ token: "device-1111" })).toEqual({ known: false, live: false, devices: [] });
    const created = await post({ token: "device-1111", register: true, label: "Safari" });
    expect(created).toMatchObject({ known: false, live: true, devices: [{ label: "Safari", current: true }] });
    expect(JSON.stringify(created)).not.toContain("device-1111");
    expect(await post({ token: "device-1111" })).toMatchObject({
      known: true,
      live: true,
      devices: [{ label: "Safari", current: true }],
    });

    sessionUserId = b.id;
    expect(await post({ token: "device-1111" })).toEqual({ known: false, live: false, devices: [] });
    expect(await post({ token: "device-1111", register: true })).toMatchObject({
      known: false,
      live: true,
      devices: [{ label: "Safari", current: true }],
    });
    expect(await prisma.pushToken.count({ where: { userId: a.id } })).toBe(0);
  });
});

describe("MCP tokens", () => {
  it("touches lastUsedAt at most once a minute, and revocation still bites at once", async () => {
    const user = await makeUser("mcp");
    const { secret, record } = await tokens.createMcpToken(user.id, "Claude", ["claims:read"], null);
    const lastUsed = async () =>
      (await prisma.mcpToken.findUnique({ where: { id: record.id } }))?.lastUsedAt?.getTime();
    const t0 = new Date();
    expect(await tokens.verifyMcpTokenSecret(secret, t0)).toMatchObject({ userId: user.id });
    await vi.waitFor(async () => expect(await lastUsed()).toBe(t0.getTime()));

    await recordCalls(prisma.mcpToken, "update", async (calls) => {
      await tokens.verifyMcpTokenSecret(secret, new Date(t0.getTime() + 30_000));
      expect(calls).toHaveLength(0);
    });
    const t2 = new Date(t0.getTime() + 60_000);
    await tokens.verifyMcpTokenSecret(secret, t2);
    await vi.waitFor(async () => expect(await lastUsed()).toBe(t2.getTime()));

    await tokens.revokeMcpToken(user.id, record.id);
    expect(await tokens.verifyMcpTokenSecret(secret)).toBeNull();
  });
});

describe("MCP reads", () => {
  it("reports exact totals on short, full, and past-the-end pages", async () => {
    const user = await makeUser("lists");
    for (let i = 0; i < 3; i++) {
      await prisma.reimbursement.create({
        data: { userId: user.id, claimDescription: `c${i}`, createdAt: new Date(1_700_000_000_000 + i) },
      });
    }
    await recordCalls(prisma.reimbursement, "count", async (calls) => {
      const all = await data.listClaims(user.id, {});
      expect(all).toMatchObject({ total: 3, nextOffset: null });
      expect(all.claims.map((c) => c.description)).toEqual(["c2", "c1", "c0"]);
      expect(all.claims[0]).toMatchObject({ lineItemCount: 0, receiptCount: 0 });
      expect(await data.listClaims(user.id, { limit: 2, offset: 2 })).toMatchObject({ total: 3, nextOffset: null });
      expect(calls).toHaveLength(0);
    });
    expect(await data.listClaims(user.id, { limit: 2 })).toMatchObject({ total: 3, nextOffset: 2 });
    expect(await data.listClaims(user.id, { limit: 3 })).toMatchObject({ total: 3, nextOffset: null });
    expect(await data.listClaims(user.id, { offset: 9 })).toMatchObject({ total: 3, nextOffset: null, claims: [] });
    expect(await data.listReceipts(user.id)).toEqual({ receipts: [], total: 0, nextOffset: null });
  });

  it("lists feedback without loading diagnostics", async () => {
    const admin = await makeUser("fb-admin", { role: "admin" });
    for (let i = 0; i < 3; i++) {
      await prisma.feedbackReport.create({
        data: {
          userId: admin.id,
          category: "bug",
          message: `m${i}`,
          status: i === 0 ? "closed" : "new",
          diagnosticsJson: JSON.stringify({ big: "x".repeat(20_000) }),
          createdAt: new Date(1_700_000_000_000 + i),
        },
      });
    }
    await recordCalls(prisma.feedbackReport, "findMany", async (calls) => {
      const page = await feedback.mcpListFeedback(admin.id, { limit: 1 });
      expect(page.total).toBe(3);
      expect(page.reports).toMatchObject([
        {
          message: "m2",
          reporter: "fb-admin",
          hasScreenshot: false,
          createdAt: new Date(1_700_000_000_002).toISOString(),
        },
      ]);
      expect(await feedback.mcpListFeedback(admin.id, { status: "new" })).toMatchObject({ total: 2 });
      expect(JSON.stringify(calls)).not.toContain("diagnosticsJson");
    });
  });
});

describe("push service worker route", () => {
  it("answers a matching If-None-Match with a bodyless 304", async () => {
    const { GET } = await import("@/app/firebase-messaging-sw.js/route");
    const first = await GET(new Request("http://x/firebase-messaging-sw.js"));
    const etag = first.headers.get("etag") ?? "";
    expect(first.status).toBe(200);
    expect(await first.text()).toContain('addEventListener("push"');
    for (const sentTag of [etag, `W/${etag}`]) {
      const again = await GET(
        new Request("http://x/firebase-messaging-sw.js", { headers: { "if-none-match": sentTag } })
      );
      expect(again.status).toBe(304);
      expect(await again.text()).toBe("");
      expect(again.headers.get("cache-control")).toBe("no-cache");
    }
  });
});
