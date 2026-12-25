import { prisma } from "@/lib/prisma";
import { configValue } from "@/lib/config-file";
import { embeddingSettings } from "./settings";
import { indexCacheRemove, invalidateIndexCache } from "./index-cache";
import type { EmbeddingKind } from "./types";

/**
 * Enqueue helpers (docs/SEARCH_DESIGN.md §5.2). Upsert on
 * (kind, targetId, model): status=queued, attempts=0, generation++,
 * nextAttemptAt per trigger. NEVER blocks or fails the calling route — search
 * is a secondary index; queue write errors are logged and swallowed.
 */

export function draftIdleMs(): number {
  return Number(configValue("EMBEDDING_DRAFT_IDLE_MS") ?? 600_000);
}

async function upsertJob(
  kind: EmbeddingKind,
  targetId: string,
  userId: string,
  delayMs: number,
  priority: 0 | 1 = 0
): Promise<void> {
  const settings = await embeddingSettings();
  if (!settings || !settings.enabled) return;
  const nextAttemptAt = new Date(Date.now() + delayMs);
  await prisma.embeddingJob.upsert({
    where: { kind_targetId_model: { kind, targetId, model: settings.model } },
    create: {
      kind,
      targetId,
      userId,
      model: settings.model,
      status: "queued",
      priority,
      nextAttemptAt,
    },
    update: {
      status: "queued",
      userId,
      attempts: 0,
      generation: { increment: 1 },
      nextAttemptAt,
      // A live event may raise a backfill job's priority, never lower it.
      ...(priority === 0 ? { priority: 0 } : {}),
    },
  });
  // Wake the in-process worker (e2e determinism rests on this, not polling).
  // A debounced job isn't runnable yet: the poll picks it up once it is due.
  if (delayMs <= 0) wakeWorker();
}

function wakeWorker(): void {
  (globalThis as { __embedWake?: () => void }).__embedWake?.();
}

/** Fire-and-forget wrapper: a queue failure must not fail the mutation. */
function safely(p: Promise<void>): void {
  p.catch((err) => console.error("embedding enqueue failed:", err));
}

/** Receipt content changed (upload, image edit, note edit, extraction restamp). */
export function enqueueReceiptEmbedding(receiptId: string, userId: string): void {
  safely(upsertJob("receipt", receiptId, userId, 0));
}

/** Draft-claim content mutated — debounced by the queue's own upsert semantics:
 *  every call pushes nextAttemptAt out by the idle window. */
export function enqueueClaimEmbeddingDebounced(claimId: string, userId: string): void {
  safely(upsertJob("claim", claimId, userId, draftIdleMs()));
}

/** Claim content frozen or status-relevant transition (PDF generated, submit,
 *  regeneration) — index immediately. */
export function enqueueClaimEmbeddingNow(claimId: string, userId: string): void {
  safely(upsertJob("claim", claimId, userId, 0));
}

export type SweepTarget = {
  kind: EmbeddingKind;
  targetId: string;
  userId: string;
  /** The target's current queue row, when it has one. */
  job?: { id: string; userId: string };
};

const SWEEP_CHUNK = 500; // under SQLite's bound-variable limit

/** Backfill/rebuild enqueue (priority 1) — the sweep's set-based equivalent of
 *  upsertJob: a rebuild touches every document, so it must not cost one write
 *  transaction each on the shared connection. */
export async function enqueueManyForSweep(model: string, targets: SweepTarget[]): Promise<void> {
  if (!targets.length) return;
  const settings = await embeddingSettings();
  // Disabled or re-modelled mid-sweep: the settings PUT runs its own sweep.
  if (!settings?.enabled || settings.model !== model) return;
  const nextAttemptAt = new Date();
  const requeue: string[] = [];
  const create: SweepTarget[] = [];
  const single: SweepTarget[] = [];
  for (const t of targets) {
    if (!t.job) create.push(t);
    else if (t.job.userId === t.userId) requeue.push(t.job.id);
    else single.push(t);
  }
  for (let i = 0; i < requeue.length; i += SWEEP_CHUNK) {
    await prisma.embeddingJob.updateMany({
      where: { id: { in: requeue.slice(i, i + SWEEP_CHUNK) } },
      data: {
        status: "queued",
        attempts: 0,
        generation: { increment: 1 },
        nextAttemptAt,
      },
    });
  }
  for (let i = 0; i < create.length; i += SWEEP_CHUNK) {
    const chunk = create.slice(i, i + SWEEP_CHUNK);
    try {
      await prisma.embeddingJob.createMany({
        data: chunk.map(({ kind, targetId, userId }) => ({
          kind,
          targetId,
          userId,
          model,
          status: "queued",
          priority: 1,
          nextAttemptAt,
        })),
      });
    } catch {
      // A live enqueue created one of these rows since the sweep read the
      // queue (SQLite has no skipDuplicates) — upsert this chunk row by row.
      single.push(...chunk);
    }
  }
  for (const t of single) await upsertJob(t.kind, t.targetId, t.userId, 0, 1);
  wakeWorker();
}

/** Target deleted: remove its vectors + jobs (call inside the route's
 *  transaction where one exists; the sweep GCs any race survivors). */
export async function deleteEmbeddingsFor(
  kind: EmbeddingKind,
  targetId: string,
  tx: Pick<typeof prisma, "embedding" | "embeddingJob"> = prisma
): Promise<void> {
  await tx.embedding.deleteMany({ where: { kind, targetId } });
  await tx.embeddingJob.deleteMany({ where: { kind, targetId } });
  // Drop the in-memory vector too. A caller's transaction may still roll back,
  // so there the index re-reads what was actually committed.
  if (tx === prisma) indexCacheRemove(kind, targetId);
  else invalidateIndexCache();
}
