import { createHash } from "node:crypto";
import fs from "node:fs";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { freshTestDb, removeTestDb } from "./db";

/**
 * The e-sign routes end to end on real SQLite + real crypto, with every SQL
 * statement counted: same answers, bounded query fan-out.
 */
const { dir, dbPath } = freshTestDb("perf-esignserver");
process.env.AUTH_SECRET = "test-secret-test-secret-test-secret";
process.env.ESIGN_MOCK = "1";

let session = "";
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => (session ? { value: session } : undefined) }),
  headers: async () => new Headers(),
}));

const sql: string[] = [];
const prisma = new PrismaClient({
  datasourceUrl: `file:${dbPath}?connection_limit=1`,
  log: [{ emit: "event", level: "query" }],
});
prisma.$on("query", (e) => {
  if (!/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)/.test(e.query)) sql.push(e.query);
});
vi.mock("@/lib/prisma", () => ({ prisma }));
// Fire-and-forget side queues: covered elsewhere, and their late queries would
// make the statement counts racy.
vi.mock("@/lib/notifications/enqueue", () => ({
  notifySigningRequest: () => {},
  notifyDecision: () => {},
  notifyPaid: () => {},
}));
vi.mock("@/lib/embeddings/queue", () => ({ enqueueClaimEmbeddingNow: () => {} }));

const { signSessionToken } = await import("@/lib/session");
const envelope = await import("@/lib/esign/envelope");
const server = await import("@/lib/esign/server");

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const ROSTER = "roster-ledger-1";
const CLAIM_LEDGER = "claim-ledger-1";
const PEOPLE = ["root", "alice", "bob", "tina", ...Array.from({ length: 8 }, (_, i) => `member${i}`)];
const PLACEMENT = { page: 0, xRatio: 0.2, yRatio: 0.2, widthRatio: 0.2 };

const ROUTES: Record<string, () => Promise<unknown>> = {
  approvals: () => import("@/app/api/approvals/route"),
  finance: () => import("@/app/api/finance/route"),
  "finance/print": () => import("@/app/api/finance/print/route"),
  "esign/badges": () => import("@/app/api/esign/badges/route"),
  "esign/identity": () => import("@/app/api/esign/identity/route"),
  "esign/members": () => import("@/app/api/esign/members/route"),
  "esign/pending": () => import("@/app/api/esign/pending/route"),
  "esign/registry": () => import("@/app/api/esign/registry/route"),
  "esign/report": () => import("@/app/api/esign/report/route"),
  "reimbursements/[id]/sign-anchor": () => import("@/app/api/reimbursements/[id]/sign-anchor/route"),
  "reimbursements/[id]/submit": () => import("@/app/api/reimbursements/[id]/submit/route"),
  "reimbursements/[id]/decision": () => import("@/app/api/reimbursements/[id]/decision/route"),
  "reimbursements/[id]/paid": () => import("@/app/api/reimbursements/[id]/paid/route"),
  "reimbursements/[id]/reconcile": () => import("@/app/api/reimbursements/[id]/reconcile/route"),
  "v/[token]/[part]": () => import("@/app/api/v/[token]/[part]/route"),
};

type Keys = Awaited<ReturnType<typeof envelope.generateSigningKeyPair>>;
const keys: Record<string, Keys> = {};
let rosterKey = "";
let claimKey = "";
let seqNo = 0;

async function seal(ledgerKey: string, who: string, action: unknown) {
  const k = keys[who];
  const sealed = await envelope.sealEnvelope(ledgerKey, k.privateKeyB64, k.publicKeyB64, action);
  seqNo++;
  return { eventId: `event-${String(seqNo).padStart(4, "0")}`, createdAtMs: Date.now(), ...sealed };
}

/** Run `fn` as a signed-in user, returning its result and the SQL it cost. */
async function as<T>(uid: string, fn: () => Promise<T>): Promise<{ out: T; sql: string[] }> {
  session = uid ? signSessionToken(uid) : "";
  sql.length = 0;
  const out = await fn();
  await new Promise((r) => setTimeout(r, 5));
  return { out, sql: [...sql] };
}
const writes = (q: string[]) => q.filter((s) => /^(INSERT|UPDATE|DELETE)/.test(s));

async function call(
  uid: string,
  path: string,
  opts: { method?: string; params?: Record<string, string>; body?: unknown; qs?: string } = {}
) {
  const method = opts.method ?? "GET";
  const mod = (await ROUTES[path]()) as Record<
    string,
    (req: Request, ctx: unknown) => Promise<Response>
  >;
  const req = new Request(`http://t/${path}${opts.qs ?? ""}`, {
    method,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const res = await as(uid, () => mod[method](req, { params: Promise.resolve(opts.params ?? {}) }));
  const type = res.out.headers.get("content-type") ?? "";
  return {
    status: res.out.status,
    json: type.includes("json") ? await res.out.json() : null,
    pdf: type.includes("pdf") ? Buffer.from(await res.out.arrayBuffer()) : null,
    sql: res.sql,
    selected: res.sql.join("\n"),
  };
}

let rosterDocs: Awaited<ReturnType<typeof seal>>[] = [];

beforeAll(async () => {
  for (const p of PEOPLE) keys[p] = await envelope.generateSigningKeyPair();
  rosterKey = await envelope.generateLedgerKey();
  claimKey = await envelope.generateLedgerKey();
  const person = (p: string) => ({ uid: p, email: `${p}@x.org`, name: p, publicKey: keys[p].publicKeyB64 });
  for (const p of PEOPLE) {
    await prisma.user.create({
      data: { id: p, email: `${p}@x.org`, fullName: p, esignAllowed: true, mailingAddress: "1 St" },
    });
    await prisma.signerIdentity.create({
      data: { userId: p, publicKey: keys[p].publicKeyB64, signatureImage: PNG },
    });
  }
  await prisma.user.create({ data: { id: "outsider", email: "outsider@x.org" } });
  await prisma.esignRegistry.create({
    data: {
      rosterLedgerId: ROSTER,
      rosterLedgerKey: rosterKey,
      rootPublicKey: keys.root.publicKeyB64,
      rootUserId: "root",
      enabled: true,
    },
  });
  const base = { v: 1, ledger: ROSTER };
  rosterDocs = [await seal(rosterKey, "root", { ...base, t: "GENESIS", ts: 1, root: person("root") })];
  for (const p of PEOPLE.slice(1)) {
    rosterDocs.push(await seal(rosterKey, "root", { ...base, t: "ATTEST", ts: 2, subject: person(p) }));
  }
  rosterDocs.push(await seal(rosterKey, "root", { ...base, t: "GRANT_ROLE", ts: 3, uid: "bob", role: "approver" }));
  rosterDocs.push(await seal(rosterKey, "root", { ...base, t: "GRANT_ROLE", ts: 3, uid: "tina", role: "treasurer" }));
}, 60_000);

afterAll(async () => {
  await prisma.$disconnect();
  removeTestDb(dir);
});

describe("roster reports", () => {
  it("mirrors the ledger, then a repeat report writes nothing", async () => {
    const first = await call("alice", "esign/report", { method: "POST", body: { events: rosterDocs } });
    expect(first.json).toEqual({ attestedKeys: PEOPLE.length, pending: 0, anomalies: 0 });
    const users = await prisma.user.findMany({ include: { signerIdentity: true } });
    const roles = Object.fromEntries(users.map((u) => [u.id, u.role]));
    expect(roles).toMatchObject({ root: "admin", alice: "member", bob: "approver", tina: "treasurer" });
    for (const p of PEOPLE) {
      expect(users.find((u) => u.id === p)?.signerIdentity).toMatchObject({ status: "attested" });
    }
    const kinds = await prisma.ledgerEventMirror.groupBy({ by: ["kind"], _count: { _all: true } });
    expect(Object.fromEntries(kinds.map((k) => [k.kind, k._count._all]))).toEqual({
      GENESIS: 1,
      ATTEST: PEOPLE.length - 1,
      GRANT_ROLE: 2,
    });

    const again = await call("alice", "esign/report", { method: "POST", body: { events: rosterDocs } });
    expect(again.json).toEqual(first.json);
    expect(writes(again.sql)).toEqual([]);
    expect(again.sql.length).toBeLessThanOrEqual(10);
    expect(again.selected).not.toContain("signatureImage");
  });

  it("still corrects a role or key status that drifted from the roster", async () => {
    await prisma.user.update({ where: { id: "bob" }, data: { role: "admin" } });
    await prisma.signerIdentity.update({ where: { userId: "alice" }, data: { status: "pending" } });
    // One doc the mirror lacks among many it has, offered twice.
    const extra = await seal(rosterKey, "root", { t: "GRANT_ROLE", v: 1, ledger: ROSTER, ts: 4, uid: "member0", role: "secretary" });
    await call("alice", "esign/report", { method: "POST", body: { events: [...rosterDocs, extra, extra] } });
    expect(await prisma.user.findUnique({ where: { id: "bob" } })).toMatchObject({ role: "approver" });
    expect(await prisma.user.findUnique({ where: { id: "member0" } })).toMatchObject({ role: "secretary" });
    expect(await prisma.signerIdentity.findUnique({ where: { userId: "alice" } })).toMatchObject({ status: "attested" });
    expect(await prisma.ledgerEventMirror.count()).toBe(rosterDocs.length + 1);
  });
});

describe("directories and gates", () => {
  it("lists members and pending candidates without loading signature images", async () => {
    const members = await call("alice", "esign/members");
    expect(members.json.members).toHaveLength(PEOPLE.length);
    expect(members.json.members.find((m: { userId: string }) => m.userId === "bob")).toMatchObject({
      name: "bob",
      email: "bob@x.org",
      role: "approver",
      position: null,
      approvalsPaused: false,
      publicKey: keys.bob.publicKeyB64,
      fingerprint: expect.stringMatching(/^[0-9a-f]+$/),
    });
    const pending = await call("alice", "esign/pending");
    expect(pending.json).toEqual({ pending: [] });
    for (const r of [members, pending]) expect(r.selected).not.toContain("signatureImage");
  });

  it("refuses outsiders first for access, then for enrollment", async () => {
    for (const path of ["esign/members", "esign/pending"]) {
      expect(await call("outsider", path)).toMatchObject({ status: 409, json: { code: "esign.notAllowed" } });
      expect(await call("", path)).toMatchObject({ status: 401 });
    }
    await prisma.user.update({ where: { id: "outsider" }, data: { esignAllowed: true } });
    for (const path of ["esign/members", "esign/pending"]) {
      expect(await call("outsider", path)).toMatchObject({ status: 404, json: { code: "esign.notEnrolled" } });
    }
    await prisma.user.update({ where: { id: "outsider" }, data: { esignAllowed: false } });
    expect((await call("outsider", "finance")).status).toBe(409);
    expect((await call("alice", "finance")).status).toBe(404);
  });
});

describe("the ceremonies", () => {
  it("submit → approve → pay, with badges, queues and verification following", async () => {
    await prisma.receipt.create({
      data: { id: "r1", userId: "alice", filePath: "uploads/alice/r1.png", mimeType: "image/png", originalName: "r1.png", sizeBytes: 70 },
    });
    fs.mkdirSync(`${dir}/uploads/alice`, { recursive: true });
    fs.writeFileSync(`${dir}/uploads/alice/r1.png`, Buffer.from(PNG.split(",")[1], "base64"));
    await prisma.reimbursement.create({
      data: {
        id: "c1",
        userId: "alice",
        status: "generated",
        totalCents: 1500,
        publicToken: "t".repeat(24),
        claimDescription: "Snacks",
        receipts: { create: { receiptId: "r1" } },
        lineItems: {
          create: [
            { receiptId: "r1", description: "b", amountCents: 500, ministry: "Youth", isVerified: true, sortOrder: 1 },
            { receiptId: "r1", description: "a", amountCents: 1000, ministry: "Youth", isVerified: true, sortOrder: 0 },
            { receiptId: "r1", description: "x", amountCents: 9, isExcluded: true, sortOrder: 2 },
          ],
        },
      },
    });
    const params = { id: "c1" };
    const post = (uid: string, step: string, body: unknown, preflight = false) =>
      call(uid, `reimbursements/[id]/${step}`, { method: "POST", params, body, qs: preflight ? "?preflight=1" : "" });
    const counts: Record<string, number> = {};

    const anchor = await call("alice", "reimbursements/[id]/sign-anchor", { params });
    expect(anchor.json).toMatchObject({ anchor: { page: 0 }, nameField: {}, dateField: {} });
    expect((await call("alice", "reimbursements/[id]/sign-anchor", { params })).json).toEqual(anchor.json);
    expect((await call("bob", "reimbursements/[id]/sign-anchor", { params })).status).toBe(404);

    const sub = await post("alice", "submit", { approverUserId: "bob", typedName: "Alice", ledgerId: CLAIM_LEDGER, placement: PLACEMENT }, true);
    expect(sub.json).toMatchObject({ needLedgerKey: true, payload: { t: "SUBMIT", seq: 1, totalCents: 1500, signaturePlacement: PLACEMENT } });
    const submitDoc = await seal(claimKey, "alice", sub.json.payload);
    const submitted = await post("alice", "submit", { ...submitDoc, ledgerKey: claimKey });
    expect(submitted.json).toEqual({ ok: true, status: "submitted" });
    counts.submit = submitted.sql.length;

    const anchorBob = await call("bob", "reimbursements/[id]/sign-anchor", { params });
    expect(anchorBob.json.anchor.yRatio).not.toBe(anchor.json.anchor.yRatio);
    const badges = await call("bob", "esign/badges");
    expect(badges.json).toMatchObject({ enabled: true, role: "approver", approvals: 1, finance: null, vouch: true, setup: null });
    counts.badges = badges.sql.length;

    const dec = await post("bob", "decision", { decision: "approve", typedName: "Bob", placement: PLACEMENT }, true);
    expect(dec.json.payload).toMatchObject({ t: "APPROVE", packetSha256: sub.json.payload.packetSha256 });
    const approveDoc = await seal(claimKey, "bob", dec.json.payload);
    expect((await post("bob", "decision", approveDoc)).json).toEqual({ ok: true, status: "approved" });

    const inbox = await call("bob", "approvals");
    expect(inbox.json.me).toEqual({ approvalsPaused: false, canApprove: true, identityStatus: "attested" });
    expect(inbox.json.claims).toHaveLength(1);
    expect(inbox.json.claims[0]).toMatchObject({
      id: "c1",
      ownerName: "alice",
      ownerUid: "alice",
      totalCents: 1500,
      signatureLedgerKey: claimKey,
      rows: [
        { description: "a", amountCents: 1000, ministry: "Youth", event: "" },
        { description: "b", amountCents: 500, ministry: "Youth", event: "" },
      ],
    });
    counts.approvals = inbox.sql.length;
    const queue = await call("tina", "finance");
    expect(queue.json.claims).toEqual(inbox.json.claims);
    counts.finance = queue.sql.length;
    expect((await call("tina", "esign/badges")).json).toMatchObject({ role: "treasurer", finance: 1 });
    await prisma.user.update({ where: { id: "tina" }, data: { financePaused: true } });
    expect((await call("tina", "esign/badges")).json.finance).toBeNull();
    expect((await call("tina", "finance")).status).toBe(404);
    await prisma.user.update({ where: { id: "tina" }, data: { financePaused: false } });

    // A lost mirror: reconcile restores status and signature records once.
    await prisma.signatureRecord.deleteMany();
    await prisma.reimbursement.update({ where: { id: "c1" }, data: { status: "submitted" } });
    const events = [submitDoc, approveDoc];
    const rec = await post("alice", "reconcile", { events });
    expect(rec.json).toEqual({ ok: true, status: "approved", threads: [{ seq: 1, state: "approved" }], discrepancies: [] });
    expect(await prisma.signatureRecord.count()).toBe(2);
    const recAgain = await post("alice", "reconcile", { events });
    expect(recAgain.json).toEqual(rec.json);
    expect(writes(recAgain.sql)).toEqual([]);
    counts.reconcile = recAgain.sql.length;

    const print = await call("tina", "finance/print", { method: "POST", body: { ids: ["c1"], includeCertificate: true, includeReceipts: true } });
    expect(print.status).toBe(200);
    expect(print.pdf!.subarray(0, 5).toString()).toBe("%PDF-");
    counts.print = print.sql.length;
    expect((await call("tina", "finance/print", { method: "POST", body: { ids: ["c1", "nope"] } })).status).toBe(404);
    // A bigger batch costs no more queries than a single packet.
    const row = await prisma.reimbursement.findUniqueOrThrow({ where: { id: "c1" } });
    const copies = Array.from({ length: 9 }, (_, i) => `copy${i}`);
    for (const id of copies) {
      await prisma.reimbursement.create({ data: { ...row, id, publicToken: null } });
      fs.cpSync(`${dir}/signed/alice/c1`, `${dir}/signed/alice/${id}`, { recursive: true });
    }
    const batch = await call("tina", "finance/print", { method: "POST", body: { ids: ["c1", ...copies], includeCertificate: true } });
    expect(batch.status).toBe(200);
    counts.printTen = batch.sql.length;
    await prisma.reimbursement.deleteMany({ where: { id: { in: copies } } });

    const paid = await post("tina", "paid", { typedName: "Tina", checkNumber: "42" }, true);
    expect(paid.json.payload).toMatchObject({ t: "MARK_PAID", checkNumber: "42" });
    expect((await post("tina", "paid", await seal(claimKey, "tina", paid.json.payload))).json).toEqual({ ok: true, status: "paid" });

    const v = (part: string, token = "t".repeat(24)) => call("", "v/[token]/[part]", { params: { token, part } });
    const summary = await v("summary");
    expect(summary.json).toMatchObject({ claimId: "c1", status: "paid", submitSeq: 1, summary: { ownerName: "alice", totalCents: 1500 } });
    const evts = await v("events");
    expect(evts.json.roster).toHaveLength(rosterDocs.length + 1);
    expect(evts.json.claim).toHaveLength(3);
    expect(Object.keys(evts.json.claim[0]).sort()).toEqual(["createdAtMs", "encryptedData", "eventId", "iv"]);
    const packet = await v("packet");
    expect(packet.status).toBe(200);
    expect(createHash("sha256").update(packet.pdf!).digest("hex")).toBe(summary.json.packetSha256);
    expect(packet.selected).not.toContain("LineItem");
    counts.vPacket = packet.sql.length;
    await prisma.reimbursement.delete({ where: { id: "c1" } });
    expect((await v("summary")).json).toMatchObject({ claimId: "c1", status: "deleted", submitSeq: null, summary: null, packetSha256: null });
    expect((await v("summary", "z".repeat(24))).status).toBe(404);

    expect(counts.badges).toBeLessThanOrEqual(1);
    expect(counts.vPacket).toBe(1);
    expect(counts.printTen).toBe(counts.print);
  }, 60_000);

  it("badges answer for every kind of caller", async () => {
    expect((await call("outsider", "esign/badges")).json).toEqual({ enabled: false });
    await prisma.user.update({ where: { id: "outsider" }, data: { esignAllowed: true } });
    expect((await call("outsider", "esign/badges")).json).toEqual({
      enabled: true,
      role: "member",
      approvals: 0,
      approvalsPaused: false,
      finance: null,
      vouch: false,
      identityStatus: null,
      setup: { kind: "setup", chip: "none" },
      nudgesEnabled: true,
    });
    await prisma.user.update({ where: { id: "outsider" }, data: { prefersPaper: true } });
    expect((await call("outsider", "esign/badges")).json.setup).toEqual({ kind: "setup", chip: null });
    // A session that outlived its account.
    expect((await call("ghost", "esign/badges")).json).toMatchObject({ enabled: true, role: "member", approvals: 0, finance: null });
  });

  it("enrollment answers from its own write", async () => {
    const enroll = (body: unknown) => call("outsider", "esign/identity", { method: "POST", body });
    const first = await enroll({ signatureImage: PNG });
    expect(first.json).toMatchObject({ identityStatus: "pending", publicKey: null, rosterLedgerKey: rosterKey });
    const key = "A".repeat(60);
    expect((await enroll({ publicKey: key })).json).toMatchObject({ identityStatus: "pending", publicKey: key });
    expect((await enroll({ signatureImage: "" })).json).toMatchObject({ publicKey: key });
    expect((await enroll({})).json).toMatchObject({ publicKey: key });
    const reg = await call("alice", "esign/registry");
    expect(reg.json).toMatchObject({
      bootstrapped: true,
      allowed: true,
      canToggle: false,
      rosterLedgerKey: rosterKey,
      me: { userId: "alice", role: "member", identityStatus: "attested", signatureImage: PNG, adminPaused: false },
    });
    const roster = await server.rosterTimeline((await server.getRegistry())!);
    expect(roster.members.length).toBe(PEOPLE.length);
  });
});
