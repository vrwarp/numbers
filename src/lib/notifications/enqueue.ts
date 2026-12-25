import { prisma } from "@/lib/prisma";
import type { NotificationKind, NotificationParams } from "./catalog";
import { KIND_SPECS } from "./catalog";

/**
 * Notification enqueue helpers (docs/NOTIFICATIONS_DESIGN.md §7.1). Rows are
 * created UNCONDITIONALLY of push preferences — the job row is the event
 * record feeding the in-app activity list (§5 parity); whether it is
 * DELIVERED is decided at send time (§7.3). Fire-and-forget from mutation
 * routes: a queue failure must never fail the mutation (invariant 11
 * discipline). dedupeKey (unique) makes reconcile replays and route retries
 * no-ops (§7.2).
 */

type EnqueueOpts = {
  /** When the event actually happened; defaults to now. Reconcile-sourced
   *  events pass the mirror timestamp so the §7.3 age gate sees the truth. */
  occurredAt?: Date;
  /** §7.1: reconcile-sourced events are inherently late — suppress a
   *  recipient who IS the reconciling user (they are reading the outcome on
   *  screen right now). */
  reconcilerId?: string;
};

type ClaimEventInput = {
  id: string;
  userId: string;
  submitSeq: number;
  /** claimEvent only — NEVER claimDescription (§9.1 lock-screen rule). */
  claimEvent: string;
  approverUserId?: string | null;
};

function params(occurredAt: Date | undefined, label: string, name?: string): NotificationParams {
  return {
    occurredAt: (occurredAt ?? new Date()).toISOString(),
    ...(label.trim() ? { label: label.trim() } : {}),
    ...(name?.trim() ? { name: name.trim() } : {}),
  };
}

type JobInput = {
  kind: NotificationKind;
  recipientId: string;
  targetId: string;
  dedupeKey: string;
  payload: NotificationParams;
};

async function insertJobs(jobs: JobInput[]): Promise<boolean> {
  try {
    await prisma.notificationJob.createMany({
      data: jobs.map((job) => ({
        userId: job.recipientId,
        kind: job.kind,
        category: KIND_SPECS[job.kind].category,
        targetId: job.targetId,
        dedupeKey: job.dedupeKey,
        payloadJson: JSON.stringify(job.payload),
      })),
    });
    return true;
  } catch (err) {
    // Unique violation on dedupeKey = replay (reconcile, route retry) → no-op.
    if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "P2002") {
      return false;
    }
    throw err;
  }
}

/** One INSERT for the whole fan-out. The statement is atomic, so when any row
 *  is a replay nothing landed — then retry row by row to keep the new ones. */
async function createJobs(jobs: JobInput[]): Promise<void> {
  if (jobs.length === 0) return;
  let created = await insertJobs(jobs);
  if (!created && jobs.length > 1) {
    for (const job of jobs) created = (await insertJobs([job])) || created;
  }
  if (created) (globalThis as { __notifyWake?: () => void }).__notifyWake?.();
}

function createJob(
  kind: NotificationKind,
  recipientId: string,
  targetId: string,
  dedupeKey: string,
  payload: NotificationParams
): Promise<void> {
  return createJobs([{ kind, recipientId, targetId, dedupeKey, payload }]);
}

/** Fire-and-forget wrapper (the embeddings-queue discipline). */
function safely(p: Promise<void>): void {
  p.catch((err) => console.error("notification enqueue failed:", err));
}

function claimDedupe(kind: NotificationKind, claim: ClaimEventInput, recipientId: string): string {
  return `${kind}:${claim.id}:${recipientId}:${claim.submitSeq}`;
}

/** SUBMIT landed (submit route, or reconcile): tell the named approver. */
export function notifySigningRequest(
  claim: ClaimEventInput,
  actorId: string,
  opts: EnqueueOpts = {}
): void {
  const approver = claim.approverUserId;
  if (!approver || approver === opts.reconcilerId) return;
  safely(
    (async () => {
      const actor = await prisma.user.findUnique({
        where: { id: actorId },
        select: { fullName: true, email: true },
      });
      await createJob(
        "signing-request",
        approver,
        claim.id,
        claimDedupe("signing-request", claim, approver),
        params(opts.occurredAt, claim.claimEvent, actor?.fullName || actor?.email || "")
      );
    })()
  );
}

/** APPROVE/REJECT landed: tell the owner; on approve, fan out to the finance
 *  duty (all unpaused treasurers/admins, minus the actor). */
export function notifyDecision(
  claim: ClaimEventInput,
  decision: "approved" | "rejected",
  actorId: string,
  opts: EnqueueOpts = {}
): void {
  const kind: NotificationKind = decision === "approved" ? "claim-approved" : "claim-rejected";
  if (claim.userId !== actorId && claim.userId !== opts.reconcilerId) {
    safely(
      createJob(
        kind,
        claim.userId,
        claim.id,
        claimDedupe(kind, claim, claim.userId),
        params(opts.occurredAt, claim.claimEvent)
      )
    );
  }
  if (decision !== "approved") return;
  safely(
    (async () => {
      const financeDuty = await prisma.user.findMany({
        where: { role: { in: ["treasurer", "admin"] }, financePaused: false },
        select: { id: true },
      });
      await createJobs(
        financeDuty
          .filter(({ id }) => id !== actorId && id !== opts.reconcilerId)
          .map(({ id }) => ({
            kind: "finance-queue" as const,
            recipientId: id,
            targetId: claim.id,
            dedupeKey: claimDedupe("finance-queue", claim, id),
            payload: params(opts.occurredAt, claim.claimEvent),
          }))
      );
    })()
  );
}

/** MARK_PAID landed: tell the owner (skip a treasurer paying their own claim). */
export function notifyPaid(claim: ClaimEventInput, actorId: string, opts: EnqueueOpts = {}): void {
  if (claim.userId === actorId || claim.userId === opts.reconcilerId) return;
  safely(
    createJob(
      "claim-paid",
      claim.userId,
      claim.id,
      claimDedupe("claim-paid", claim, claim.userId),
      params(opts.occurredAt, claim.claimEvent)
    )
  );
}

/** §7.1b device-request hint: server-derived dedupe bucket (15 min) — no
 *  client-supplied id ever reaches the push path (excludeTokenId is OUR row
 *  id, resolved by the route). AWAITED by its route (the route itself is
 *  fire-and-forget from the ceremony's viewpoint). */
export async function enqueueDeviceRequest(userId: string, excludeTokenId?: string): Promise<void> {
  const bucket = Math.floor(Date.now() / (15 * 60_000));
  await createJob("device-request", userId, userId, `device-request:${userId}:${bucket}`, {
    occurredAt: new Date().toISOString(),
    ...(excludeTokenId ? { excludeTokenId } : {}),
  });
}

/** §8.7 self-test: an ordinary catalog enqueue so it exercises the real
 *  worker end-to-end. 30 s bucket = a light natural rate limit. */
export async function enqueueSelfTest(userId: string): Promise<void> {
  const bucket = Math.floor(Date.now() / 30_000);
  await createJob("self-test", userId, userId, `self-test:${userId}:${bucket}`, {
    occurredAt: new Date().toISOString(),
  });
}
