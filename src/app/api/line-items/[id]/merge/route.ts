import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireUserId, handleApi, ApiError } from "@/lib/api";

import { claimTotal, recomputeClaimTotal, renumberRows } from "@/lib/claim-edits";
import { enqueueClaimEmbeddingDebounced } from "@/lib/embeddings/queue";

export const runtime = "nodejs";

/**
 * Undo a split: fold this row back into the row directly above it from the
 * same receipt. Amounts are summed onto the surviving (upper) row, which
 * keeps its own description/ministry/event and original* snapshot but comes
 * back unverified so the human re-approves the combined amount.
 */
export async function POST(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    const userId = await requireUserId();
    const { id } = await ctx.params;

    const item = await prisma.lineItem.findFirst({
      where: { id, reimbursement: { userId } },
      include: {
        reimbursement: {
          select: {
            id: true,
            status: true,
            lineItems: {
              select: {
                id: true,
                receiptId: true,
                sortOrder: true,
                description: true,
                amountCents: true,
                isExcluded: true,
              },
              orderBy: { sortOrder: "asc" },
            },
          },
        },
      },
    });
    if (!item) throw new ApiError(404, "Line item not found", "lineItemNotFound");
    if (item.reimbursement.status !== "draft") {
      throw new ApiError(409, "Claim already generated; line items are frozen", "claimFrozen");
    }

    // The split route slots the new half right under the original, so "the
    // row above from the same receipt" is the natural merge target. Merging
    // into the upper row also preserves the AI's original* snapshot, which
    // lives on the original (upper) half.
    const rows = item.reimbursement.lineItems;
    const target = rows.findLast(
      (it) => it.receiptId === item.receiptId && it.sortOrder < item.sortOrder
    );
    if (!target) throw new ApiError(400, "No row above from the same receipt to merge into", "nothingToMergeInto");
    if (item.isExcluded || target.isExcluded) {
      throw new ApiError(400, "Restore the excluded row before merging", "restoreBeforeMerge");
    }

    const resultAmountCents = target.amountCents + item.amountCents;
    const [merged, , totals] = await prisma.$transaction([
      prisma.lineItem.update({
        where: { id: target.id },
        data: { amountCents: resultAmountCents, isVerified: false },
      }),
      prisma.lineItem.delete({ where: { id }, select: { id: true } }),
      recomputeClaimTotal(item.reimbursementId),
      prisma.auditEvent.create({
        data: {
          userId,
          reimbursementId: item.reimbursementId,
          lineItemId: target.id,
          action: "merge",
          detail: JSON.stringify({
            description: target.description,
            mergedLineItemId: item.id,
            mergedDescription: item.description,
            mergedAmountCents: item.amountCents,
            targetAmountCents: target.amountCents,
            resultAmountCents,
          }),
        },
      }),
      // Close the sortOrder gap left by the deleted row.
      ...renumberRows(rows.filter((it) => it.id !== id)),
    ]);

    enqueueClaimEmbeddingDebounced(item.reimbursement.id, userId);
    return NextResponse.json({ lineItem: merged, totalCents: claimTotal(totals) });
  });
}
