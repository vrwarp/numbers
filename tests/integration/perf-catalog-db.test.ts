import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { freshTestDb, removeTestDb } from "./db";

/**
 * The catalog editors send the whole catalog on every save and the review
 * screen resolves routing on every load, so these pin both the results and the
 * number of statements they cost.
 */

const { dir } = freshTestDb("perf-catalog");

let userId = "";
vi.mock("@/auth", () => ({ currentUserId: async () => userId }));

let prisma: PrismaClient;
let queries: string[] = [];
const writesTo = (table: string) =>
  queries.filter((q) => /^(INSERT|UPDATE|DELETE)/.test(q) && q.includes(`\`${table}\``)).length;

let ministriesRoute: typeof import("@/app/api/ministries/route");
let positionsRoute: typeof import("@/app/api/positions/route");
let teamsRoute: typeof import("@/app/api/teams/route");
let profileRoute: typeof import("@/app/api/profile/route");
let drafts: typeof import("@/lib/catalog-drafts");
let positionsCatalog: typeof import("@/lib/positions-catalog");
let roles: typeof import("@/lib/roles");
let people: string[] = [];

beforeAll(async () => {
  const client = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
  client.$on("query", (e) => queries.push(e.query));
  prisma = client;
  (globalThis as { prisma?: PrismaClient }).prisma = client;
  ministriesRoute = await import("@/app/api/ministries/route");
  positionsRoute = await import("@/app/api/positions/route");
  teamsRoute = await import("@/app/api/teams/route");
  profileRoute = await import("@/app/api/profile/route");
  drafts = await import("@/lib/catalog-drafts");
  positionsCatalog = await import("@/lib/positions-catalog");
  roles = await import("@/lib/roles");

  for (let i = 0; i < 6; i++) {
    const u = await prisma.user.create({
      data: {
        email: `p${i}@example.com`,
        fullName: `Person ${i}`,
        role: i === 0 ? "treasurer" : i < 4 ? "approver" : "member",
        signerIdentity: { create: { status: "attested" } },
      },
    });
    people.push(u.id);
  }
  userId = people[0];
});

afterAll(async () => {
  await prisma.$disconnect();
  removeTestDb(dir);
});

beforeEach(() => {
  queries = [];
});

const put = (body: unknown) =>
  new Request("http://test.local/api", { method: "PUT", body: JSON.stringify(body) });
const json = async (res: unknown) => {
  const r = res as Response;
  expect(r.status).toBe(200);
  return r.json();
};

describe("catalog saves write only what changed", () => {
  it("ministries: one edited row is one UPDATE, and a drop still archives", async () => {
    const seed = ["210", "220", "230", "240"].map((code) => ({ code, name: `Cat ${code}`, group: "G" }));
    const { rows } = await json(await ministriesRoute.PUT(put({ ministries: seed })));
    expect(rows.map((r: { code: string }) => r.code)).toEqual(["210", "220", "230", "240"]);

    queries = [];
    rows[2].description = "edited";
    const after = await json(await ministriesRoute.PUT(put({ ministries: rows })));
    expect(after.rows).toEqual(
      rows.map((r: object, i: number) => ({ ...r, sortOrder: i }))
    );
    expect(writesTo("Ministry")).toBe(1);
    expect(await prisma.auditEvent.count({ where: { action: "admin-ministries" } })).toBe(2);

    // Dropping the first row archives it and shifts every later sortOrder.
    const dropped = await json(await ministriesRoute.PUT(put({ ministries: rows.slice(1) })));
    const byCode = Object.fromEntries(
      dropped.rows.map((r: { code: string; active: boolean; sortOrder: number }) => [r.code, r])
    );
    expect(byCode["210"].active).toBe(false);
    expect([byCode["220"], byCode["230"], byCode["240"]].map((r) => r.sortOrder)).toEqual([0, 1, 2]);
  });

  it("positions: untouched rows and holder lists are left alone; reorder persists", async () => {
    const h = (...ix: number[]) => ix.map((i) => ({ userId: people[i] }));
    const first = await json(
      await positionsRoute.PUT(
        put({ positions: [{ name: "A", holders: h(1, 2, 3) }, { name: "B", holders: h(2) }, { name: "C" }] })
      )
    );
    const payload = first.positions.map((p: { id: string; name: string; holders: { userId: string }[] }) => ({
      id: p.id,
      name: p.name,
      holders: p.holders.map(({ userId }) => ({ userId })),
    }));

    queries = [];
    const same = await json(await positionsRoute.PUT(put({ positions: payload })));
    expect(same).toEqual(first);
    expect(writesTo("Position") + writesTo("PositionHolder")).toBe(0);

    queries = [];
    payload[0].holders = h(3, 1);
    const reordered = await json(await positionsRoute.PUT(put({ positions: payload })));
    expect(
      reordered.positions[0].holders.map((x: { userId: string; order: number }) => [x.userId, x.order])
    ).toEqual([
      [people[3], 0],
      [people[1], 1],
    ]);
    expect(writesTo("Position")).toBe(0);
    expect(writesTo("PositionHolder")).toBe(2);

    const slim = await json(
      await positionsRoute.GET(new Request("http://test.local/api/positions?members=0"))
    );
    expect(slim).toEqual({ positions: reordered.positions });
  });

  it("teams: untouched teams are left alone; membership and code edits persist", async () => {
    const m = (...ix: number[]) => ix.map((i) => ({ userId: people[i] }));
    const first = await json(
      await teamsRoute.PUT(
        put({ teams: [{ name: "T1", members: m(1, 2), codes: ["220", "210"] }, { name: "T2", members: m(4) }] })
      )
    );
    const payload = first.teams.map(
      (t: { id: string; name: string; members: { userId: string }[]; codes: string[] }) => ({
        id: t.id,
        name: t.name,
        members: t.members.map(({ userId }) => ({ userId })),
        codes: t.codes,
      })
    );
    queries = [];
    expect(await json(await teamsRoute.PUT(put({ teams: payload })))).toEqual(first);
    expect(writesTo("Team") + writesTo("TeamMember") + writesTo("TeamMinistry")).toBe(0);

    payload[0].members = m(2, 5);
    payload[0].codes = ["230"];
    payload[1].members = [];
    const next = await json(await teamsRoute.PUT(put({ teams: payload })));
    expect(next.teams[0].members.map((x: { userId: string }) => x.userId)).toEqual([people[2], people[5]]);
    expect(next.teams[0].codes).toEqual(["230"]);
    expect(next.teams[1].members).toEqual([]);
  });
});

describe("unknown people are still refused", () => {
  it("rejects a newly assigned holder or member that doesn't exist", async () => {
    const ghost = [{ userId: people[1] }, { userId: "ghost" }];
    const p = (await positionsRoute.PUT(put({ positions: [{ name: "X", holders: ghost }] }))) as Response;
    expect([p.status, (await p.json()).code]).toEqual([400, "position.unknownHolder"]);
    const t = (await teamsRoute.PUT(put({ teams: [{ name: "X", members: ghost }] }))) as Response;
    expect([t.status, (await t.json()).code]).toEqual([400, "team.unknownMember"]);
    expect(queries.some((q) => /^(INSERT|UPDATE|DELETE)/.test(q))).toBe(false);
  });
});

describe("listCatalogDrafts", () => {
  it("costs a fixed number of queries however many drafts are pending", async () => {
    const ministry = await prisma.ministry.findFirstOrThrow({ where: { code: "220" } });
    const team = await prisma.team.findFirstOrThrow({ where: { name: "T1" } });
    const position = await prisma.position.findFirstOrThrow({ where: { name: "A" } });
    const doomed = await prisma.position.create({ data: { name: "Doomed" } });
    const upd = (entity: "ministry" | "team" | "position", targetId: string) =>
      drafts.createCatalogDraft(userId, {
        entity,
        operation: "update",
        targetId,
        fields: { description: "new" },
      });
    await upd("ministry", ministry.id);
    await upd("team", team.id);
    await upd("position", position.id);
    await upd("position", doomed.id);
    await drafts.createCatalogDraft(userId, { entity: "team", operation: "create", fields: { name: "New" } });
    await prisma.position.delete({ where: { id: doomed.id } });

    queries = [];
    const list = await drafts.listCatalogDrafts(userId);
    const cost = queries.length;
    const label = (id: string | null) => list.find((d) => d.targetId === id);
    expect(label(ministry.id)).toMatchObject({
      targetLabel: `220 ${ministry.name}`,
      drift: { targetGone: false, conflicts: [], current: { code: "220", name: ministry.name } },
    });
    expect(label(ministry.id)!.drift!.current).not.toHaveProperty("id");
    expect(label(team.id)).toMatchObject({ targetLabel: "T1", drift: { current: { codes: ["230"] } } });
    expect(label(position.id)).toMatchObject({ targetLabel: "A" });
    expect(label(doomed.id)).toMatchObject({
      targetLabel: null,
      drift: { targetGone: true, conflicts: [], current: null },
    });
    expect(label(null)).toMatchObject({ operation: "create", targetLabel: null, drift: null });

    for (let i = 0; i < 5; i++) await upd("ministry", ministry.id);
    queries = [];
    expect(await drafts.listCatalogDrafts(userId)).toHaveLength(10);
    expect(queries.length).toBe(cost);
  });
});

describe("applyCatalogDraft", () => {
  it("replaces a team's codes, including with none", async () => {
    const team = await prisma.team.findFirstOrThrow({ where: { name: "T1" } });
    for (const codes of [["240", "210", "220"], []]) {
      const d = await drafts.createCatalogDraft(userId, {
        entity: "team",
        operation: "update",
        targetId: team.id,
        fields: { codes },
      });
      await drafts.applyCatalogDraft(userId, d.id);
      const rows = await prisma.teamMinistry.findMany({ where: { teamId: team.id } });
      expect(rows.map((r) => r.code).sort()).toEqual([...codes].sort());
    }
  });
});

describe("resolveSuggestedApprover", () => {
  const claim = (ministry: string, isExcluded = false) => ({
    userId: people[4],
    lineItems: [{ ministry, amountCents: 100, isExcluded }],
  });

  it("routes a used category and reads nothing for a claim that can't route", async () => {
    const a = await prisma.position.findFirstOrThrow({ where: { name: "A" } });
    await prisma.ministry.updateMany({ where: { code: "220" }, data: { defaultPositionId: a.id } });

    expect(await positionsCatalog.resolveSuggestedApprover(claim("220 Cat 220"))).toEqual({
      userId: people[3],
      positionId: a.id,
      positionName: { name: "A", nameZhHans: null, nameZhHant: null },
    });
    // The first holder pausing approvals falls through to the backup.
    await prisma.user.update({ where: { id: people[3] }, data: { approvalsPaused: true } });
    expect((await positionsCatalog.resolveSuggestedApprover(claim("220 Cat 220")))?.userId).toBe(people[1]);

    queries = [];
    expect(await positionsCatalog.resolveSuggestedApprover(claim(""))).toBeNull();
    expect(await positionsCatalog.resolveSuggestedApprover(claim("220 Cat 220", true))).toBeNull();
    expect(queries).toEqual([]);
    expect(await positionsCatalog.resolveSuggestedApprover(claim("230 Cat 230"))).toBeNull();
    expect(queries).toHaveLength(1);

    await prisma.position.update({ where: { id: a.id }, data: { active: false } });
    expect(await positionsCatalog.resolveSuggestedApprover(claim("220 Cat 220"))).toBeNull();
  });
});

describe("per-request user reads", () => {
  it("hasRoleReadGrant is one query", async () => {
    queries = [];
    expect(await roles.hasRoleReadGrant(people[0])).toBe(true);
    expect(await roles.hasRoleReadGrant(people[4])).toBe(false);
    expect(await roles.hasRoleReadGrant("nobody")).toBe(false);
    expect(queries).toHaveLength(3);
  });

  it("profile PATCH still audits duty pauses and 404s a missing user", async () => {
    const patch = async (body: unknown) =>
      (await profileRoute.PATCH(
        new Request("http://test.local/api/profile", { method: "PATCH", body: JSON.stringify(body) }) as never
      )) as Response;
    const audits = () => prisma.auditEvent.findMany({ where: { action: "update-availability" } });

    expect((await (await patch({ notifyDiscreet: true })).json()).user.notifyDiscreet).toBe(true);
    expect(await audits()).toHaveLength(0);
    await patch({ financePaused: true });
    expect(JSON.parse((await audits())[0].detail!)).toEqual({
      changes: { financePaused: { from: false, to: true } },
    });
    await patch({ financePaused: true });
    expect(await audits()).toHaveLength(1);

    const me = userId;
    userId = "gone";
    for (const body of [{ notifyDiscreet: true }, { adminPaused: true }]) {
      const res = await patch(body);
      expect(res.status).toBe(404);
      expect((await res.json()).code).toBe("userNotFound");
    }
    userId = me;
  });
});
