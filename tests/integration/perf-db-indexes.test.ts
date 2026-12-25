import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { freshTestDb, removeTestDb } from "./db";

/**
 * Query plans of the reads that turn into table scans or whole-queue sorts when
 * an index goes missing. No ANALYZE here, as in production — with planner
 * statistics SQLite may choose differently.
 */
const { dir, dbPath } = freshTestDb("perf-db-indexes");
const prisma = new PrismaClient({ datasourceUrl: `file:${dbPath}` });

afterAll(async () => {
  await prisma.$disconnect();
  removeTestDb(dir);
});

async function plan(sql: string): Promise<string> {
  const rows = await prisma.$queryRawUnsafe<{ detail: string }[]>(`EXPLAIN QUERY PLAN ${sql}`);
  return rows.map((r) => r.detail).join(" | ");
}

describe("hot-path query plans", () => {
  it.each([
    [
      "amount search joins receipts to their rows",
      `SELECT DISTINCT r.id, r.createdAt FROM Receipt r
       LEFT JOIN LineItem li ON li.receiptId = r.id AND li.amountCents IN (1)
       WHERE (r.merchant LIKE '%x%' OR li.amountCents = 1) AND r.userId = 'u'
       ORDER BY r.createdAt DESC LIMIT 20`,
      "LineItem_receiptId_idx",
    ],
    [
      "claims of the shoebox's receipts",
      `SELECT reimbursementId, receiptId FROM ReimbursementReceipt WHERE receiptId IN ('a', 'b')`,
      "ReimbursementReceipt_receiptId_idx",
    ],
    [
      "one claim's extraction logs",
      `SELECT id FROM ExtractionLog WHERE userId = 'u' AND kind <> 'embedding' AND reimbursementId = 'c'
       ORDER BY createdAt DESC LIMIT 100`,
      "ExtractionLog_reimbursementId_createdAt_idx",
    ],
    [
      "one claim's audit trail",
      `SELECT * FROM AuditEvent WHERE reimbursementId = 'c' AND userId = 'u' ORDER BY createdAt ASC`,
      "AuditEvent_reimbursementId_createdAt_idx",
    ],
    [
      "AI failures in a time window",
      `SELECT COUNT(*) FROM ExtractionLog WHERE status = 'error' AND createdAt >= 1`,
      "ExtractionLog_createdAt_status_kind_idx",
    ],
  ])("%s", async (_name, sql, index) => {
    const detail = await plan(sql);
    expect(detail).toContain(index);
  });

  it.each([
    [
      "next embedding job",
      `SELECT id FROM EmbeddingJob WHERE status = 'queued' AND nextAttemptAt <= 1 AND model = 'm'
       ORDER BY priority ASC, createdAt ASC LIMIT 1`,
    ],
    [
      "next extraction job",
      `SELECT id FROM ExtractionJob WHERE status = 'queued' AND nextAttemptAt <= 1
       ORDER BY priority ASC, createdAt ASC LIMIT 1`,
    ],
    ["newest AI errors", `SELECT * FROM ExtractionLog WHERE status = 'error' ORDER BY createdAt DESC LIMIT 50`],
    ["newest audit events", `SELECT * FROM AuditEvent ORDER BY createdAt DESC LIMIT 50`],
    [
      "newest audit events of one action",
      `SELECT * FROM AuditEvent WHERE action = 'split' ORDER BY createdAt DESC LIMIT 50`,
    ],
  ])("%s comes off an index already in order", async (_name, sql) => {
    const detail = await plan(sql);
    expect(detail).toContain("USING INDEX");
    expect(detail).not.toContain("TEMP B-TREE");
  });
});
