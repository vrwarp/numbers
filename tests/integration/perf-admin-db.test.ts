import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { freshTestDb, removeTestDb } from "./db";

const { dir } = freshTestDb("perf-admin");

vi.mock("@/auth", () => ({ currentUserId: async () => "admin" }));

const { prisma } = await import("@/lib/prisma");
const { computeOverview, computeStats } = await import("@/lib/admin/overview");
const { zonedDayKey } = await import("@/lib/timezone");
const { appTimeZone } = await import("@/lib/config");

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

beforeAll(async () => {
  await prisma.user.create({ data: { id: "admin", email: "admin@example.org", role: "admin" } });
  await prisma.user.create({ data: { id: "member", email: "member@example.org" } });
});

afterAll(async () => {
  await prisma.$disconnect();
  removeTestDb(dir);
});

describe("admin overview stats", () => {
  it("is all zeroes on an empty deployment", async () => {
    const stats = await computeStats();
    expect(stats.receipts).toBe(0);
    expect(stats.last7).toEqual({ claims: 0, receipts: 0 });
    expect(stats.last30).toEqual({ claims: 0, receipts: 0 });
    expect(stats.claimsByStatus).toEqual({});
    expect(stats.ai).toMatchObject({ total: 0, success: 0, error: 0, byKind: {} });
  });

  it("matches a row-by-row count over windows, statuses, kinds and app-zone days", async () => {
    const now = Date.now();
    const logs = Array.from({ length: 400 }, (_, i) => ({
      userId: i % 2 ? "admin" : "member",
      kind: ["receipt", "suggestion", "embedding"][i % 3],
      model: "m",
      prompt: "p",
      status: i % 5 === 0 ? "error" : "success",
      durationMs: 1,
      createdAt: new Date(now - i * 2.3 * HOUR),
    }));
    await prisma.extractionLog.createMany({ data: logs });
    const ages = [0, 1, 6, 8, 29, 31, 400];
    await prisma.receipt.createMany({
      data: ages.map((d, i) => ({
        userId: "member",
        filePath: `r/${i}`,
        originalName: `${i}.jpg`,
        mimeType: "image/jpeg",
        sizeBytes: 1,
        createdAt: new Date(now - d * DAY),
      })),
    });
    await prisma.reimbursement.createMany({
      data: ages.map((d, i) => ({
        userId: "member",
        status: i % 2 ? "draft" : "paid",
        createdAt: new Date(now - d * DAY),
      })),
    });

    const { health, stats } = await computeOverview();
    expect(await computeStats()).toEqual(stats);
    const errors24h = logs.filter((l) => l.status === "error" && now - l.createdAt.getTime() <= DAY);
    expect(errors24h.length).toBeGreaterThan(0);
    expect(health.find((h) => h.code === "aiErrors")?.params).toEqual({ count: errors24h.length });
    const inWindow = logs.filter((l) => now - l.createdAt.getTime() <= 30 * DAY);
    expect(stats.ai.total).toBe(inWindow.length);
    expect(stats.ai.error).toBe(inWindow.filter((l) => l.status === "error").length);
    for (const kind of ["receipt", "suggestion", "embedding"]) {
      expect(stats.ai.byKind[kind]).toBe(inWindow.filter((l) => l.kind === kind).length);
    }
    const zone = appTimeZone();
    for (const d of stats.ai.daily) {
      const onDay = inWindow.filter((l) => zonedDayKey(l.createdAt, zone) === d.date);
      expect(d.success).toBe(onDay.filter((l) => l.status === "success").length);
      expect(d.error).toBe(onDay.filter((l) => l.status === "error").length);
    }
    expect(stats.receipts).toBe(7);
    expect(stats.last7).toEqual({ claims: 3, receipts: 3 });
    expect(stats.last30).toEqual({ claims: 5, receipts: 5 });
    expect(stats.claimsByStatus).toEqual({ draft: 3, paid: 4 });
  });
});

describe("admin overview day buckets across a clock change", () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    ["fall back", "2026-11-10T20:00:00Z", "2026-11-02T08:00:00Z", "2026-11-01"],
    ["spring forward", "2026-03-20T20:00:00Z", "2026-03-09T07:00:00Z", "2026-03-08"],
  ])("%s", async (_name, nowIso, midnightAfterChange, changeDay) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(nowIso) });
    const midnight = new Date(midnightAfterChange).getTime();
    await prisma.extractionLog.deleteMany({});
    await prisma.extractionLog.createMany({
      data: [midnight - 1, midnight, midnight + 1].map((ms) => ({
        userId: "member",
        model: "m",
        prompt: "p",
        status: "success",
        durationMs: 1,
        createdAt: new Date(ms),
      })),
    });
    const { ai } = await computeStats();
    expect(ai.daily).toHaveLength(30);
    const i = ai.daily.findIndex((d) => d.date === changeDay);
    expect(ai.daily[i].success).toBe(1);
    expect(ai.daily[i + 1].success).toBe(2);
    expect(ai.total).toBe(3);
  });
});

describe("admin routes", () => {
  it("logs: narrow lists, every distinct action, and single-list refetches", async () => {
    const { GET } = await import("@/app/api/admin/logs/route");
    await prisma.extractionLog.createMany({
      data: Array.from({ length: 60 }, (_, i) => ({
        userId: "admin",
        model: "m",
        prompt: "p",
        status: "error",
        durationMs: i,
      })),
    });
    await prisma.auditEvent.createMany({
      data: ["update", "split", "update", "admin-config", "split"].map((action, i) => ({
        userId: "member",
        action,
        detail: `{"i":${i}}`,
        createdAt: new Date(Date.now() - i * HOUR),
      })),
    });
    const get = async (q: string) =>
      (await (await GET(new Request(`http://x/api/admin/logs${q}`))).json()) as {
        actions?: string[];
        audit?: Record<string, unknown>[];
        extraction?: Record<string, unknown>[];
      };

    const all = await get("");
    expect(all.actions).toEqual(["admin-config", "split", "update"]);
    expect(all.audit!.map((a) => a.detail)).toEqual([0, 1, 2, 3, 4].map((i) => `{"i":${i}}`));
    expect(all.audit![0].user).toBe("member@example.org");
    expect(all.extraction).toHaveLength(50);
    expect(all.extraction!.every((e) => e.status === "error")).toBe(true);
    expect(Object.keys(all.extraction![0]).sort()).toEqual(
      ["createdAt", "durationMs", "errorMessage", "id", "kind", "model", "reimbursementId", "status", "user"].sort()
    );

    const extraction = await get("?only=extraction&extraction=all&limit=7");
    expect(Object.keys(extraction)).toEqual(["extraction"]);
    expect(extraction.extraction).toHaveLength(7);
    const audit = await get("?only=audit&action=split");
    expect(Object.keys(audit).sort()).toEqual(["actions", "audit"]);
    expect(audit.audit).toHaveLength(2);
  });

  it("config: file values win over env, and secrets are never echoed", async () => {
    const { writeConfigValues } = await import("@/lib/config-file");
    const { GET } = await import("@/app/api/admin/config/route");
    vi.stubEnv("GEMINI_MODEL", "from-env");
    vi.stubEnv("OPENROUTER_MODEL", "from-env");
    writeConfigValues({ OPENROUTER_MODEL: "from-file", GEMINI_API_KEY: "sekrit" });
    const res = await GET();
    const { fields } = (await res.json()) as {
      fields: { key: string; value: string; set: boolean; fromFile: boolean }[];
    };
    const field = (key: string) => fields.find((f) => f.key === key);
    expect(field("OPENROUTER_MODEL")).toMatchObject({ value: "from-file", set: true, fromFile: true });
    expect(field("GEMINI_MODEL")).toMatchObject({ value: "from-env", set: true, fromFile: false });
    expect(field("GEMINI_API_KEY")).toMatchObject({ value: "", set: true, fromFile: true });
    vi.unstubAllEnvs();
  });

  it("feedback screenshot: stored, served back byte for byte, oversized refused", async () => {
    const { createFeedbackReport } = await import("@/lib/feedback/server");
    const { saveFeedbackScreenshot, loadFeedbackScreenshot } = await import("@/lib/feedback/storage");
    const { GET } = await import("@/app/api/admin/feedback/[id]/screenshot/route");
    const bytes = Buffer.from([1, 2, 3, 250, 251]);
    const { id } = await createFeedbackReport("member", {
      message: "hi",
      screenshot: `data:image/png;base64,${bytes.toString("base64")}`,
    });
    const serve = (rid: string) => GET(new Request("http://x"), { params: Promise.resolve({ id: rid }) });
    const res = (await serve(id)) as Response;
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
    expect(((await serve("nope")) as Response).status).toBe(404);
    expect(await loadFeedbackScreenshot("feedback/gone.png")).toBeNull();
    expect(await loadFeedbackScreenshot("../test.db")).toBeNull();

    const atCap = `data:image/webp;base64,${Buffer.alloc(2_500_000).toString("base64")}`;
    expect(await saveFeedbackScreenshot("cap", atCap)).toBe("feedback/cap.webp");
    const over = `data:image/webp;base64,${Buffer.alloc(2_500_001).toString("base64")}`;
    expect(await saveFeedbackScreenshot("over", over)).toBeNull();
  });
});
