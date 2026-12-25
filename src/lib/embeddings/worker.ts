import { prisma } from "@/lib/prisma";
import { configValue } from "@/lib/config-file";
import { superviseWorkerLoop } from "@/lib/worker-supervisor";
import { readStoredFile, previewPagePath } from "@/lib/storage";
import { renderPdfPreviewPages } from "@/lib/pdf/preview";
import { embeddingSettings, modelConfigOf } from "./settings";
import { embedImage, embedText, EmbedError } from "./provider";
import {
  receiptFingerprint,
  receiptPromptText,
  receiptYear,
  buildClaimComposite,
  claimYear,
  sha256Hex,
} from "./content";
import { enqueueManyForSweep, draftIdleMs, type SweepTarget } from "./queue";
import { appTimeZone } from "@/lib/config";
import { indexCacheUpsert, indexCacheRemove, invalidateIndexCache } from "./index-cache";
import type { EmbeddingKind } from "./types";

/**
 * The background embedding worker (docs/SEARCH_DESIGN.md §5.3-5.4): a
 * singleton loop registered from src/instrumentation.ts. Claims one job at a
 * time (the endpoint is a single GPU), embeds run-time content, and finalizes
 * with a generation-conditional write so an enqueue racing a running embed can
 * never be lost and a stale vector is never persisted.
 */

const LEASE_MS = 5 * 60_000;
const MAX_ATTEMPTS = 8;
const RECLAIM_EVERY_MS = 60_000;

function pollMs(): number {
  return Number(configValue("EMBEDDING_POLL_MS") ?? 15_000);
}

type ReceiptInput = {
  fingerprint: string;
  userId: string;
  year: number;
  embed: () => Promise<Float32Array>;
};

/** Page 1 only: a throwing onPage stops the renderer, sparing the up-to-nine
 *  further 300-DPI pages a cache miss would otherwise rasterize for nothing. */
async function renderFirstPage(pdf: Buffer): Promise<Buffer | undefined> {
  let first: Buffer | undefined;
  try {
    await renderPdfPreviewPages(pdf, (webp) => {
      first ??= webp;
      throw new Error("first page is enough");
    });
  } catch (err) {
    if (!first) throw err;
  }
  return first;
}

async function buildReceiptInput(
  receiptId: string,
  cfg: ReturnType<typeof modelConfigOf>
): Promise<ReceiptInput | null> {
  const r = await prisma.receipt.findUnique({ where: { id: receiptId } });
  if (!r) return null;
  // Lazily stamp fileSha256 for pre-feature rows (we read the file anyway).
  let fileSha = r.fileSha256;
  let bytes: Buffer | null = null;
  if (!fileSha) {
    bytes = await readStoredFile(r.filePath);
    fileSha = sha256Hex(bytes);
    await prisma.receipt.update({ where: { id: r.id }, data: { fileSha256: fileSha } });
  }
  const content = { ...r, fileSha256: fileSha };
  const prompt = receiptPromptText(content);
  return {
    fingerprint: receiptFingerprint(content),
    userId: r.userId,
    year: receiptYear(content, appTimeZone()),
    embed: async () => {
      if (r.mimeType === "application/pdf") {
        // Page-1 raster: reuse the preview cache when the route has built it,
        // else render in memory (the WebP goes through the provider's JPEG
        // normalization either way).
        const page = await readStoredFile(previewPagePath(r.filePath, 1)).catch(async () =>
          renderFirstPage(bytes ?? (await readStoredFile(r.filePath)))
        );
        if (!page) throw new EmbedError("PDF rendered no pages");
        return embedImage(page, prompt, cfg);
      }
      const img = bytes ?? (await readStoredFile(r.filePath));
      return embedImage(img, prompt, cfg);
    },
  };
}

async function buildClaimInput(
  claimId: string,
  cfg: ReturnType<typeof modelConfigOf>
): Promise<ReceiptInput | null> {
  const c = await prisma.reimbursement.findUnique({
    where: { id: claimId },
    include: {
      lineItems: true,
      user: { select: { fullName: true, email: true } },
      receipts: { include: { receipt: { select: { merchant: true } } } },
    },
  });
  if (!c) return null;
  const content = {
    ownerName: c.user.fullName || c.user.email,
    claimDescription: c.claimDescription,
    lineItems: c.lineItems,
    merchants: c.receipts.map((j) => j.receipt.merchant).filter(Boolean),
    totalCents: c.totalCents,
    createdAt: c.createdAt,
    submittedAt: c.submittedAt,
  };
  const timeZone = appTimeZone();
  const composite = buildClaimComposite(content, timeZone);
  return {
    fingerprint: sha256Hex(composite),
    userId: c.userId,
    year: claimYear(content, timeZone),
    embed: () => embedText(composite, cfg),
  };
}

async function writeLog(
  userId: string,
  model: string,
  label: string,
  parsed: object,
  durationMs: number,
  error?: string
): Promise<void> {
  // Invariant 7 with the §9 privacy boundary: label + hashes, never content.
  await prisma.extractionLog
    .create({
      data: {
        userId,
        kind: "embedding",
        model,
        prompt: label,
        parsedJson: JSON.stringify(parsed),
        status: error ? "error" : "success",
        errorMessage: error ?? null,
        durationMs,
      },
    })
    .catch(() => {});
}

let reclaimedAt = 0;

/** Process one runnable job. Returns false when the queue is idle. */
export async function processOne(): Promise<boolean> {
  const settings = await embeddingSettings();
  if (!settings?.enabled) return false;
  const cfg = modelConfigOf(settings);
  const now = new Date();

  // Crash recovery: reclaim expired leases. A write, so not on every job/poll —
  // only a dead worker leaves one behind.
  if (now.getTime() - reclaimedAt >= RECLAIM_EVERY_MS) {
    await prisma.embeddingJob.updateMany({
      where: { status: "running", leaseExpiresAt: { lt: now } },
      data: { status: "queued", nextAttemptAt: now, leaseExpiresAt: null },
    });
    reclaimedAt = now.getTime();
  }

  const job = await prisma.embeddingJob.findFirst({
    where: { status: "queued", nextAttemptAt: { lte: now }, model: settings.model },
    orderBy: [{ priority: "asc" }, { createdAt: "asc" }],
  });
  if (!job) return false;

  const claimed = await prisma.embeddingJob.updateMany({
    where: { id: job.id, status: "queued", generation: job.generation },
    data: { status: "running", leaseExpiresAt: new Date(Date.now() + LEASE_MS) },
  });
  if (claimed.count === 0) return true; // raced; try the next one

  const gen = job.generation;
  const label = `${job.kind} ${job.targetId}`;
  const t0 = Date.now();
  try {
    const input =
      job.kind === "receipt"
        ? await buildReceiptInput(job.targetId, cfg)
        : await buildClaimInput(job.targetId, cfg);

    if (!input) {
      // Target gone: finalize (conditionally) and clean any vector rows.
      await prisma.$transaction([
        prisma.embeddingJob.deleteMany({ where: { id: job.id, generation: gen } }),
        prisma.embedding.deleteMany({ where: { kind: job.kind, targetId: job.targetId } }),
      ]);
      indexCacheRemove(job.kind as EmbeddingKind, job.targetId);
      return true;
    }

    const existing = await prisma.embedding.findUnique({
      where: {
        kind_targetId_model: { kind: job.kind, targetId: job.targetId, model: cfg.model },
      },
      select: { sourceSha256: true },
    });

    const finalizeJob = {
      where: { id: job.id, status: "running", generation: gen },
      data: { status: "done", leaseExpiresAt: null, lastError: "" },
    };
    if (existing?.sourceSha256 === input.fingerprint) {
      // Content unchanged: one conditional write, no vector to pair it with.
      await prisma.embeddingJob.updateMany(finalizeJob);
      return true;
    }
    const vector = await input.embed(); // ~15 s, NO transaction held
    const vectorBytes = new Uint8Array(vector.buffer.slice(vector.byteOffset, vector.byteOffset + vector.byteLength)) as Uint8Array<ArrayBuffer>;

    // Finalize — ORDER MATTERS (§5.3): the generation-conditional job update
    // comes FIRST; 0 rows = an enqueue raced us (or the job vanished) → skip
    // the vector write entirely, the follow-up run re-embeds.
    let persisted = false;
    await prisma.$transaction(async (tx) => {
      const done = await tx.embeddingJob.updateMany(finalizeJob);
      if (done.count === 0) return;
      const target =
        job.kind === "receipt"
          ? await tx.receipt.findUnique({ where: { id: job.targetId }, select: { id: true } })
          : await tx.reimbursement.findUnique({ where: { id: job.targetId }, select: { id: true } });
      if (!target) return; // deleted mid-embed; sweep GCs the job row
      persisted = true;
      await tx.embedding.upsert({
        where: {
          kind_targetId_model: { kind: job.kind, targetId: job.targetId, model: cfg.model },
        },
        create: {
          kind: job.kind,
          targetId: job.targetId,
          userId: input.userId,
          year: input.year,
          model: cfg.model,
          dim: vector.length,
          vector: vectorBytes,
          sourceSha256: input.fingerprint,
        },
        update: {
          userId: input.userId,
          year: input.year,
          dim: vector.length,
          vector: vectorBytes,
          sourceSha256: input.fingerprint,
        },
      });
    });

    // Only touch the in-memory index and log a success when the DB write
    // actually happened. If the generation-conditional update matched 0 rows
    // (an enqueue raced us) or the target was deleted mid-embed, the DB
    // deliberately kept the old/no vector — mirroring the fresh vector into the
    // cache would serve a value the DB refused, diverging the two until the
    // next full reload (§5.3's "never persist a possibly-stale vector").
    if (persisted) {
      indexCacheUpsert(
        {
          kind: job.kind as EmbeddingKind,
          targetId: job.targetId,
          userId: input.userId,
          year: input.year,
          vector,
        },
        cfg.model
      );
      await writeLog(
        input.userId,
        cfg.model,
        label,
        { dim: vector.length, targetKind: job.kind, targetId: job.targetId,
          promptSha256: input.fingerprint, promptChars: 0 },
        Date.now() - t0
      );
    }
    return true;
  } catch (err) {
    const message = err instanceof EmbedError ? err.message : String(err);
    const failed = job.attempts + 1 >= MAX_ATTEMPTS;
    const backoff = Math.min(30_000 * 2 ** (job.attempts + 1), 3_600_000);
    // Recompute the fingerprint cheaply for failedSourceSha256 (may differ from
    // input if the build itself failed — fall back to empty).
    await prisma.embeddingJob
      .updateMany({
        where: { id: job.id, status: "running", generation: gen },
        data: failed
          ? {
              status: "failed",
              attempts: job.attempts + 1,
              lastError: message.slice(0, 500),
              leaseExpiresAt: null,
              failedSourceSha256: await currentFingerprint(job.kind as EmbeddingKind, job.targetId),
            }
          : {
              status: "queued",
              attempts: job.attempts + 1,
              lastError: message.slice(0, 500),
              leaseExpiresAt: null,
              nextAttemptAt: new Date(Date.now() + backoff),
            },
      })
      .catch(() => {});
    await writeLog(job.userId, cfg.model, label, {
      targetKind: job.kind,
      targetId: job.targetId,
    }, Date.now() - t0, message.slice(0, 500));
    return true;
  }
}

async function currentFingerprint(kind: EmbeddingKind, targetId: string): Promise<string> {
  try {
    if (kind === "receipt") {
      const r = await prisma.receipt.findUnique({ where: { id: targetId } });
      return r ? receiptFingerprint(r) : "";
    }
    const c = await prisma.reimbursement.findUnique({
      where: { id: targetId },
      include: {
        lineItems: true,
        user: { select: { fullName: true, email: true } },
        receipts: { include: { receipt: { select: { merchant: true } } } },
      },
    });
    if (!c) return "";
    return sha256Hex(
      buildClaimComposite(
        {
          ownerName: c.user.fullName || c.user.email,
          claimDescription: c.claimDescription,
          lineItems: c.lineItems,
          merchants: c.receipts.map((j) => j.receipt.merchant).filter(Boolean),
          totalCents: c.totalCents,
          createdAt: c.createdAt,
          submittedAt: c.submittedAt,
        },
        appTimeZone()
      )
    );
  } catch {
    return "";
  }
}

/**
 * Backfill / reconcile / GC sweep (§5.4): pure-DB staleness checks, priority-1
 * enqueues, orphan cleanup. Idempotent; runs at worker start, daily, and
 * synchronously from the admin reset/rebuild handlers (kickSweep).
 */
export async function runSweep(force = false): Promise<{ enqueued: number }> {
  const settings = await embeddingSettings();
  if (!settings?.enabled) return { enqueued: 0 };
  const model = settings.model;

  // GC: wrong-model rows (interrupted model change) + targetless rows/jobs.
  const wrongModel = await prisma.embedding.deleteMany({ where: { model: { not: model } } });
  await prisma.embeddingJob.deleteMany({ where: { model: { not: model } } });

  // Vectors and jobs are read BEFORE their targets: a document uploaded
  // mid-sweep then has no row here, rather than a row that looks orphaned.
  const embeddings = await prisma.embedding.findMany({
    where: { model },
    select: { id: true, kind: true, targetId: true, sourceSha256: true, year: true },
  });
  const jobs = await prisma.embeddingJob.findMany({
    where: { model },
    select: {
      id: true,
      kind: true,
      targetId: true,
      userId: true,
      status: true,
      failedSourceSha256: true,
    },
  });
  // Fingerprint columns only (fileSha256 may be "" on pre-feature rows — they
  // enqueue once; the embed stamps it).
  const receipts = await prisma.receipt.findMany({
    select: {
      id: true,
      userId: true,
      fileSha256: true,
      note: true,
      merchant: true,
      extractedSummary: true,
      purchaseDate: true,
      createdAt: true,
    },
  });
  const claims = await prisma.reimbursement.findMany({
    select: {
      id: true,
      userId: true,
      status: true,
      claimDescription: true,
      totalCents: true,
      createdAt: true,
      submittedAt: true,
      updatedAt: true,
      lineItems: {
        select: {
          description: true,
          amountCents: true,
          ministry: true,
          event: true,
          isExcluded: true,
        },
      },
      user: { select: { fullName: true, email: true } },
      receipts: { include: { receipt: { select: { merchant: true } } } },
    },
  });

  const live = new Set([
    ...receipts.map((r) => `receipt:${r.id}`),
    ...claims.map((c) => `claim:${c.id}`),
  ]);
  const isOrphan = (r: { kind: string; targetId: string }) => !live.has(`${r.kind}:${r.targetId}`);
  const embOrphans = embeddings.filter(isOrphan).map((r) => r.id);
  await inChunks(embOrphans, (ids) => prisma.embedding.deleteMany({ where: { id: { in: ids } } }));
  await inChunks(jobs.filter(isOrphan).map((r) => r.id), (ids) =>
    prisma.embeddingJob.deleteMany({ where: { id: { in: ids } } })
  );

  const byKey = new Map(embeddings.map((e) => [`${e.kind}:${e.targetId}`, e]));
  const jobState = new Map(jobs.map((j) => [`${j.kind}:${j.targetId}`, j]));
  // A row whose input is unchanged can still carry a stale year bucket (the
  // upsert only writes year on re-embed): a receipt's fallback year is the
  // upload instant read in the app zone, which is NOT part of its fingerprint,
  // so a TIME_ZONE change moves the bucket without moving the hash. Rewrite
  // the column directly — a plain DB write, no provider call.
  const movedYears = new Map<number, string[]>();
  const pending: SweepTarget[] = [];
  const reconcile = (
    kind: EmbeddingKind,
    target: { id: string; userId: string },
    fp: string,
    year: number
  ) => {
    const k = `${kind}:${target.id}`;
    const job = jobState.get(k);
    if (job?.status === "queued" || job?.status === "running") return;
    if (job?.status === "failed" && job.failedSourceSha256 === fp && !force) return;
    const row = byKey.get(k);
    if (!force && row?.sourceSha256 === fp) {
      if (row.year !== year) {
        const rowIds = movedYears.get(year);
        if (rowIds) rowIds.push(row.id);
        else movedYears.set(year, [row.id]);
      }
      return;
    }
    pending.push({ kind, targetId: target.id, userId: target.userId, job });
  };

  const timeZone = appTimeZone();
  for (const r of receipts) {
    reconcile("receipt", r, receiptFingerprint(r), receiptYear(r, timeZone));
  }

  // Claims: drafts only when idle ≥ the debounce window.
  const idleCutoff = new Date(Date.now() - draftIdleMs());
  for (const c of claims) {
    if (c.status === "draft" && c.updatedAt > idleCutoff) continue;
    const composite = buildClaimComposite(
      {
        ownerName: c.user.fullName || c.user.email,
        claimDescription: c.claimDescription,
        lineItems: c.lineItems,
        merchants: c.receipts.map((j) => j.receipt.merchant).filter(Boolean),
        totalCents: c.totalCents,
        createdAt: c.createdAt,
        submittedAt: c.submittedAt,
      },
      timeZone
    );
    // Belt-and-braces: a claim's year shift always shifts its composite's
    // MM/YYYY too (→ re-embed), so its year rewrite normally never fires.
    reconcile("claim", c, sha256Hex(composite), claimYear(c, timeZone));
  }

  for (const [year, rowIds] of movedYears) {
    await inChunks(rowIds, (ids) =>
      prisma.embedding.updateMany({ where: { id: { in: ids } }, data: { year } })
    );
  }
  await enqueueManyForSweep(model, pending);

  // Reload the in-memory index only when stored rows changed under it — a
  // no-op daily sweep must not make the next search re-read every vector.
  if (force || wrongModel.count || embOrphans.length || movedYears.size) invalidateIndexCache();
  return { enqueued: pending.length };
}

/** Run a bulk write over `ids` in slices under SQLite's bound-variable limit. */
async function inChunks(ids: string[], write: (slice: string[]) => Promise<unknown>) {
  for (let i = 0; i < ids.length; i += 500) await write(ids.slice(i, i + 500));
}

export type EmbeddingWorkerHandle = { stop(): void; kick(): void };

export function startEmbeddingWorker(): EmbeddingWorkerHandle {
  let stopped = false;
  let wake: (() => void) | null = null;
  let kicked = false; // a wake that landed while the loop was busy, not asleep
  let sweptAt = 0;
  const kick = () => {
    kicked = true;
    wake?.();
  };

  (globalThis as { __embedWake?: () => void }).__embedWake = kick;

  superviseWorkerLoop("embedding worker", () => stopped, async () => {
    // Give the server a moment to finish booting before the first sweep.
    await new Promise((r) => setTimeout(r, 3000));
    while (!stopped) {
      try {
        if (Date.now() - sweptAt > 24 * 3_600_000) {
          sweptAt = Date.now();
          await runSweep();
        }
        kicked = false;
        const didWork = await processOne();
        if (didWork) continue;
      } catch (err) {
        console.error("embedding worker:", err);
      }
      if (kicked) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs());
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = null;
    }
  });

  return {
    stop() {
      stopped = true;
      wake?.();
    },
    kick,
  };
}

/** Synchronous sweep entry for the admin reset/rebuild handlers (§3.3). */
export async function kickSweep(force = false): Promise<{ enqueued: number }> {
  const result = await runSweep(force);
  (globalThis as { __embedWake?: () => void }).__embedWake?.();
  return result;
}
