import { prisma } from "@/lib/prisma";
import { quotaCooldownMs } from "@/lib/config";
import { extractReceipt, ExtractionError, type ExtractionMeta } from "@/lib/ai/extract";
import { isQuotaErrorMessage } from "@/lib/ai/throttle";
import { parseDollarsToCents } from "@/lib/money";
import { enqueueReceiptEmbedding } from "@/lib/embeddings/queue";
import { enqueueAnnotationForSweep, enqueueNewAnnotationsForSweep } from "./queue";
import { aiCallReady, annotationPaceMs, extractionPollMs } from "./settings";
import { annotationRetryPlan, paceWaitMs } from "./retry";
import { superviseWorkerLoop } from "@/lib/worker-supervisor";

/**
 * The background receipt-annotation worker: a singleton loop registered from
 * src/instrumentation.ts that drains the ExtractionJob queue at a deliberate
 * drip — at most one receipt per EXTRACTION_PACE_MS (default one per minute) —
 * so the provider's request budget stays available for user-initiated calls.
 * Each job runs the SAME per-receipt extraction as claim creation and stamps
 * the result onto the Receipt row (merchant, purchaseDate, printed totals,
 * summary, annotatedAt), where claim creation later consumes it without an AI
 * call. Crash/race safety mirrors the embedding worker: 5-minute leases and a
 * generation-conditional finalize, so a re-enqueue (image edit) or a
 * supersede (manual entry, inline claim extraction) can never be clobbered by
 * a slower in-flight run.
 */

const LEASE_MS = 5 * 60_000;

/** Every provider call is telemetry-logged (invariant 7), claim-linked later
 *  if a claim consumes the annotation (ExtractionLog.receiptId adoption). */
async function writeLog(
  userId: string,
  receiptId: string,
  meta: ExtractionMeta,
  parsedJson: string | null,
  error: string | null
): Promise<void> {
  await prisma.extractionLog
    .create({
      data: {
        userId,
        kind: "receipt",
        receiptId,
        model: meta.model,
        prompt: meta.prompt,
        receiptsJson: meta.receiptsJson,
        rawResponse: meta.rawResponse,
        parsedJson,
        status: error ? "error" : "success",
        errorMessage: error,
        durationMs: meta.durationMs,
      },
      // The row carries the full prompt + response; don't read it back.
      select: { id: true },
    })
    .catch(() => {});
}

/** Process one runnable job. "idle" = nothing to do; "worked" = handled
 *  without a provider call; "called" = made a provider call (paces the drip).
 *  Exported for the integration suite — production entry is the loop below. */
export async function processOne(): Promise<"idle" | "worked" | "called"> {
  if (!aiCallReady()) return "idle";
  const now = new Date();

  // Crash recovery: reclaim expired leases. Looked up before writing, because
  // even an UPDATE that matches nothing takes the database's only write slot,
  // and an idle poll repeats this for the life of the server.
  const expired = await prisma.extractionJob.findFirst({
    where: { status: "running", leaseExpiresAt: { lt: now } },
    select: { id: true },
  });
  if (expired) {
    await prisma.extractionJob.updateMany({
      where: { status: "running", leaseExpiresAt: { lt: now } },
      data: { status: "queued", nextAttemptAt: now, leaseExpiresAt: null },
    });
  }

  // Keep this a single-status query: (status, priority, createdAt) then serves
  // the ORDER BY without sorting the backlog.
  const job = await prisma.extractionJob.findFirst({
    where: { status: "queued", nextAttemptAt: { lte: now } },
    orderBy: [{ priority: "asc" }, { createdAt: "asc" }],
    select: { id: true, receiptId: true, generation: true, attempts: true },
  });
  if (!job) return "idle";

  const claimed = await prisma.extractionJob.updateMany({
    where: { id: job.id, status: "queued", generation: job.generation },
    data: { status: "running", leaseExpiresAt: new Date(Date.now() + LEASE_MS) },
  });
  if (claimed.count === 0) return "worked"; // raced; try the next one

  const gen = job.generation;
  const receipt = await prisma.receipt.findUnique({
    where: { id: job.receiptId },
    select: {
      id: true,
      userId: true,
      filePath: true,
      mimeType: true,
      originalName: true,
      fileSha256: true,
      annotatedAt: true,
    },
  });

  if (!receipt) {
    // Receipt gone: drop the job (conditionally — a re-create can't happen,
    // but keep the generation discipline uniform).
    await prisma.extractionJob.deleteMany({ where: { id: job.id, generation: gen } });
    return "worked";
  }

  if (receipt.annotatedAt) {
    // Another path (manual entry, inline claim extraction) annotated it while
    // this job sat queued — nothing to read; keep the newer annotation.
    await prisma.extractionJob.updateMany({
      where: { id: job.id, status: "running", generation: gen },
      data: { status: "done", leaseExpiresAt: null, lastError: "" },
    });
    return "worked";
  }

  try {
    // The queue reschedule is the quota retry — surface a 429 immediately
    // rather than sleeping out cooldowns while holding the lease.
    const { result, meta } = await extractReceipt(
      {
        id: receipt.id,
        filePath: receipt.filePath,
        mimeType: receipt.mimeType,
        originalName: receipt.originalName,
      },
      undefined,
      { quotaMaxRetries: 0 }
    );

    // Finalize — ORDER MATTERS (the embedding worker's rule): the
    // generation-conditional job update comes FIRST; 0 rows = a re-enqueue or
    // supersede raced us → skip the receipt stamp entirely, the newer intent
    // owns the row.
    let stamped = false;
    await prisma.$transaction(async (tx) => {
      const done = await tx.extractionJob.updateMany({
        where: { id: job.id, status: "running", generation: gen },
        data: { status: "done", leaseExpiresAt: null, lastError: "" },
      });
      if (done.count === 0) return;
      // The annotatedAt guard: a human transcription or a fresher annotation
      // that landed mid-call is never overwritten with this (older) read. Also
      // 0 rows when the receipt was deleted mid-call; the sweep GCs the job row.
      const stamp = await tx.receipt.updateMany({
        where: { id: receipt.id, annotatedAt: null },
        data: {
          merchant: result.merchant,
          purchaseDate: result.purchaseDate ?? "",
          extractedTotalCents: parseDollarsToCents(result.totalAmount),
          extractedRefundCents: parseDollarsToCents(result.refundAmount),
          extractedSummary: result.summary,
          annotatedAt: new Date(),
          annotationSource: "ai",
        },
      });
      stamped = stamp.count > 0;
    });

    // The call happened — log it either way (invariant 7).
    await writeLog(receipt.userId, receipt.id, meta, JSON.stringify(result), null);
    // Merchant/purchaseDate are embedded content → re-index (invariant 11).
    if (stamped) enqueueReceiptEmbedding(receipt.id, receipt.userId);
    return "called";
  } catch (err) {
    const meta: ExtractionMeta =
      err instanceof ExtractionError
        ? err.meta
        : {
            model: "unknown",
            prompt: "",
            receiptsJson: JSON.stringify([
              { id: receipt.id, name: receipt.originalName, mimeType: receipt.mimeType },
            ]),
            rawResponse: null,
            durationMs: 0,
          };
    const message = err instanceof Error ? err.message : "annotation failed";
    const plan = annotationRetryPlan({
      attempts: job.attempts,
      isQuota: isQuotaErrorMessage(message) || isQuotaErrorMessage(meta.rawResponse),
      quotaCooldownMs: quotaCooldownMs(),
      now: Date.now(),
    });
    await prisma.extractionJob
      .updateMany({
        where: { id: job.id, status: "running", generation: gen },
        data:
          plan.kind === "failed"
            ? {
                status: "failed",
                attempts: plan.attempts,
                lastError: message.slice(0, 500),
                leaseExpiresAt: null,
                failedFileSha256: receipt.fileSha256,
              }
            : {
                status: "queued",
                attempts: plan.attempts,
                lastError: message.slice(0, 500),
                leaseExpiresAt: null,
                nextAttemptAt: plan.nextAttemptAt,
              },
      })
      .catch(() => {});
    await writeLog(receipt.userId, receipt.id, meta, null, message.slice(0, 500));
    return "called";
  }
}

/** Rows per statement in the sweep: far below SQLite's bind-variable limit, and
 *  short enough not to hold the single connection away from requests. */
const SWEEP_CHUNK = 200;

/**
 * Backfill / GC sweep: pure-DB checks, priority-1 enqueues. Never-annotated
 * receipts (legacy rows predating the worker, or rows whose job vanished) get
 * queued behind live uploads; terminally failed receipts are retried only when
 * their file bytes changed. Idempotent; runs at worker start and daily.
 */
export async function runAnnotationSweep(): Promise<{ enqueued: number }> {
  // GC in the database: only the (normally empty) orphan set would matter here,
  // so neither table is loaded to find it.
  await prisma.$executeRaw`DELETE FROM "ExtractionJob" WHERE "receiptId" NOT IN (SELECT "id" FROM "Receipt")`;

  const receipts = await prisma.receipt.findMany({
    where: { annotatedAt: null },
    select: { id: true, userId: true, fileSha256: true },
    // Newest first: fresher receipts are likelier to be claimed soon.
    orderBy: { createdAt: "desc" },
  });
  if (receipts.length === 0) return { enqueued: 0 };

  const jobByReceipt = new Map<string, { status: string; failedFileSha256: string }>();
  for (let i = 0; i < receipts.length; i += SWEEP_CHUNK) {
    const jobs = await prisma.extractionJob.findMany({
      where: { receiptId: { in: receipts.slice(i, i + SWEEP_CHUNK).map((r) => r.id) } },
      select: { receiptId: true, status: true, failedFileSha256: true },
    });
    for (const j of jobs) jobByReceipt.set(j.receiptId, j);
  }

  const missing: { receiptId: string; userId: string }[] = [];
  let enqueued = 0;
  for (const r of receipts) {
    const job = jobByReceipt.get(r.id);
    if (job?.status === "queued" || job?.status === "running") continue;
    if (job?.status === "failed" && job.failedFileSha256 === r.fileSha256) continue;
    enqueued++;
    if (job) await enqueueAnnotationForSweep(r.id, r.userId);
    else missing.push({ receiptId: r.id, userId: r.userId });
  }
  // One millisecond apart, ending now, so the newest-first order survives the
  // batch insert (the queue drains by createdAt).
  const first = Date.now() - missing.length;
  const rows = missing.map((m, i) => ({ ...m, createdAt: new Date(first + i) }));
  for (let i = 0; i < rows.length; i += SWEEP_CHUNK) {
    await enqueueNewAnnotationsForSweep(rows.slice(i, i + SWEEP_CHUNK));
  }
  return { enqueued };
}

export type ExtractionWorkerHandle = { stop(): void; kick(): void };

export function startExtractionWorker(): ExtractionWorkerHandle {
  let stopped = false;
  let wake: (() => void) | null = null;
  let sweptAt = 0;
  // Start the drip clock at boot: the FIRST call also waits out the pace, so
  // a restart (or crash loop) can never burst calls, and a paused worker (a
  // huge pace — how the e2e suite keeps it dormant) stays genuinely paused.
  let lastCallAt = Date.now();

  // A wake that lands while the loop is mid-pass has no sleep to end yet;
  // remember it so the next sleep returns at once instead of a full poll later.
  let wakePending = false;
  const kick = () => {
    wakePending = true;
    wake?.();
  };
  (globalThis as { __extractWake?: () => void }).__extractWake = kick;

  const sleep = (ms: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return new Promise<void>((resolve) => {
      wake = resolve;
      timer = setTimeout(resolve, ms);
    }).finally(() => {
      clearTimeout(timer);
      wake = null;
    });
  };

  superviseWorkerLoop("annotation worker", () => stopped, async () => {
    // Give the server a moment to finish booting before the first sweep.
    await new Promise((r) => setTimeout(r, 3000));
    while (!stopped) {
      try {
        if (Date.now() - sweptAt > 24 * 3_600_000) {
          sweptAt = Date.now();
          await runAnnotationSweep();
        }
        // The drip: hold off while the pace window from the previous provider
        // call is still open. Sleeping in poll-sized chunks keeps the wait
        // responsive to config changes and stop(); an early wake loops back
        // here and keeps waiting — the pace is a hard cap, not a hint.
        const wait = paceWaitMs(lastCallAt, Date.now(), annotationPaceMs());
        if (wait > 0) {
          await sleep(Math.min(wait, extractionPollMs()));
          continue;
        }
        wakePending = false;
        const outcome = await processOne();
        if (outcome === "called") lastCallAt = Date.now();
        if (outcome !== "idle") continue;
      } catch (err) {
        console.error("annotation worker:", err);
      }
      if (wakePending) continue;
      await sleep(extractionPollMs());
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
