import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireUserId, handleApi, ApiError } from "@/lib/api";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

/**
 * Archive a printed claim: the owner turned in the paper form, so the claim is
 * finished from their side even though no signature will ever move it past
 * `generated`. Purely list tidying — status, receipts, the packet and its QR
 * link are untouched. Revert and submit clear the flag, so a claim that is
 * back in motion is never hidden.
 */
export async function POST(_req: Request, ctx: Ctx) {
  return handleApi(async () => {
    const userId = await requireUserId();
    return setArchived(userId, (await ctx.params).id, true);
  });
}

/** Unarchive: back to the main list. */
export async function DELETE(_req: Request, ctx: Ctx) {
  return handleApi(async () => {
    const userId = await requireUserId();
    return setArchived(userId, (await ctx.params).id, false);
  });
}

async function setArchived(userId: string, id: string, archive: boolean) {
  const claim = await prisma.reimbursement.findFirst({
    where: { id, userId },
    select: { id: true },
  });
  if (!claim) throw new ApiError(404, "Claim not found", "claimNotFound");

  await prisma.$transaction(async (tx) => {
    // The status guard lives in the write itself so a concurrent revert or
    // submit can't leave a draft/submitted claim archived.
    const { count } = await tx.reimbursement.updateMany({
      where: archive
        ? { id, userId, status: "generated", archivedAt: null }
        : { id, userId, archivedAt: { not: null } },
      data: { archivedAt: archive ? new Date() : null },
    });
    if (count > 0) {
      await tx.auditEvent.create({
        data: {
          userId,
          reimbursementId: id,
          action: archive ? "archive-claim" : "unarchive-claim",
          detail: "{}",
        },
      });
      return;
    }
    // Nothing changed: a repeat request is a no-op, a wrong status is a 409.
    if (archive && !(await tx.reimbursement.count({ where: { id, userId, status: "generated" } }))) {
      throw new ApiError(409, "Only printed claims can be archived", "onlyGeneratedArchivable");
    }
  });
  return NextResponse.json({ ok: true });
}
