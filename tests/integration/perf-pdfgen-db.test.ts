import { afterAll, beforeAll, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { freshTestDb, removeTestDb } from "./db";

/** The packet-serving routes, driven through their real handlers. */
const { dir, dbPath } = freshTestDb("perf-pdfgen");
const prisma = new PrismaClient({ datasourceUrl: `file:${dbPath}?connection_limit=1` });
let userId = "";
vi.doMock("@/lib/prisma", () => ({ prisma }));
vi.doMock("@/auth", () => ({ currentUserId: async () => userId }));
vi.doMock("@/lib/embeddings/queue", () => ({ enqueueClaimEmbeddingNow: () => {} }));

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const req = (url = "http://x/") => new Request(url);
const signed = "a".repeat(64);
const approved = "b".repeat(64);
let claimId = "";

beforeAll(async () => {
  const user = await prisma.user.create({
    data: { email: "g@example.com", fullName: "Grace Chen", mailingAddress: "1 Main St" },
  });
  userId = user.id;
  const image = await sharp({ create: { width: 80, height: 60, channels: 3, background: "#999" } })
    .webp()
    .toBuffer();
  fs.mkdirSync(path.join(dir, "uploads"), { recursive: true });
  fs.writeFileSync(path.join(dir, "uploads", "r.webp"), image);
  const receipt = await prisma.receipt.create({
    data: {
      userId,
      filePath: "uploads/r.webp",
      mimeType: "image/webp",
      originalName: "r.webp",
      sizeBytes: image.length,
    },
  });
  const claim = await prisma.reimbursement.create({
    data: {
      userId,
      receipts: { create: { receiptId: receipt.id } },
      lineItems: {
        create: {
          receiptId: receipt.id,
          description: "愛宴",
          amountCents: 1234,
          ministry: "General",
          isVerified: true,
        },
      },
    },
  });
  claimId = claim.id;
  await prisma.esignRegistry.create({
    data: { rosterLedgerId: "r", rosterLedgerKey: "k", rootPublicKey: "cm9vdA==", rootUserId: userId },
  });
});
afterAll(async () => {
  await prisma.$disconnect();
  removeTestDb(dir);
});

it("generates, serves and certifies a packet", async () => {
  const pdf = await import("@/app/api/reimbursements/[id]/pdf/route");
  const packet = await import("@/app/api/reimbursements/[id]/packet/route");
  const certificate = await import("@/app/api/reimbursements/[id]/certificate/route");

  const made = await pdf.POST(req(), ctx(claimId));
  expect(made.status).toBe(200);
  const bytes = Buffer.from(await made.arrayBuffer());
  const served = await packet.GET(req(), ctx(claimId));
  expect(Buffer.from(await served.arrayBuffer()).equals(bytes)).toBe(true);

  // Signed and approved: the certificate wraps the approved copy.
  const archive = path.join(dir, "signed", userId, claimId);
  fs.mkdirSync(archive, { recursive: true });
  fs.writeFileSync(path.join(archive, `${signed}.pdf`), bytes);
  await prisma.reimbursement.update({
    where: { id: claimId },
    data: {
      status: "approved",
      packetSha256: signed,
      approvedPacketSha256: approved,
      signatureLedgerId: "l",
      signatureLedgerKey: "lk",
    },
  });
  await prisma.signatureRecord.create({
    data: {
      reimbursementId: claimId,
      kind: "approve",
      signerUserId: userId,
      signerPublicKey: "a2V5",
      typedName: "陳牧師",
      packetSha256: signed,
      payloadJson: JSON.stringify({ ts: 1790000000000 }),
      actionHash: "h",
      ledgerEventId: "e",
    },
  });
  const pages = async () => {
    const res = await certificate.GET(req(), ctx(claimId));
    expect(res.status).toBe(200);
    return (await PDFDocument.load(await res.arrayBuffer())).getPageCount();
  };
  // Approved copy missing from disk → falls back to the original, restamped.
  expect(await pages()).toBe(3);
  fs.writeFileSync(path.join(archive, `${approved}.pdf`), bytes);
  expect(await pages()).toBe(3);
});

it("batch-prints the same packet, with and without its cover and receipts", async () => {
  await prisma.user.update({ where: { id: userId }, data: { role: "treasurer" } });
  await prisma.esignRegistry.updateMany({ data: { enabled: true, scope: "everyone" } });
  vi.setSystemTime(Date.now() + 60 * 60_000); // past the registry row's short in-process TTL
  const { POST } = await import("@/app/api/finance/print/route");
  const pages = async (body: Record<string, unknown>) => {
    const res = await POST(new Request("http://x/", { method: "POST", body: JSON.stringify(body) }));
    expect(res.status).toBe(200);
    return (await PDFDocument.load(await res.arrayBuffer())).getPageCount();
  };
  expect(await pages({ ids: [claimId] })).toBe(1);
  expect(await pages({ ids: [claimId], includeReceipts: true, includeCertificate: true })).toBe(3);
  vi.useRealTimers();
});
