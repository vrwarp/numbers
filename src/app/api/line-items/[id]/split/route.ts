import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireUserId, handleApi, ApiError } from "@/lib/api";
import { claimTotal, recomputeClaimTotal, renumberRows } from "@/lib/claim-edits";
import { enqueueClaimEmbeddingDebounced } from "@/lib/embeddings/queue";

export const runtime = "nodejs";

const SplitSchema = z.object({
  // Amount (in cents) to keep on the original row; the remainder moves to the
  // new row. Defaults to an even split with the odd cent staying on the original.
  firstAmountCents: z.number().int().optional(),
  // Optional attributes for the new (second) row, so a "split off a portion"
  // flow can reassign or exclude the carved-off part in one atomic step instead
  // of a split followed by a separate PATCH. Omitted fields inherit the
  // original row's values (the historical behaviour). Both halves stay
  // unverified regardless — a human still approves each. Capped at the same
  // 100 chars the row PATCH enforces so an oversized value can't slip in here.
  secondMinistry: z.string().max(100).optional(),
  secondEvent: z.string().max(100).optional(),
  secondExcluded: z.boolean().optional(),
});

/**
 * Split a bulk line item into two rows so its cost can be divided between
 * ministries (e.g. $50 Footprints + $50 High School CE). Both halves come
 * back unverified so the user must approve each explicitly.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    const userId = await requireUserId();
    const { id } = await ctx.params;
    const parsed = SplitSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) throw new ApiError(400, "Invalid split request", "invalidSplitRequest");

    const item = await prisma.lineItem.findFirst({
      where: { id, reimbursement: { userId } },
      include: {
        reimbursement: {
          select: {
            id: true,
            status: true,
            lineItems: { select: { id: true, sortOrder: true }, orderBy: { sortOrder: "asc" } },
          },
        },
      },
    });
    if (!item) throw new ApiError(404, "Line item not found", "lineItemNotFound");
    if (item.reimbursement.status !== "draft") {
      throw new ApiError(409, "Claim already generated; line items are frozen", "claimFrozen");
    }

    const total = item.amountCents;
    const sign = total < 0 ? -1 : 1;
    const first = parsed.data.firstAmountCents ?? sign * Math.ceil(Math.abs(total) / 2);
    const second = total - first;
    if (first === 0 || second === 0 || Math.abs(first) + Math.abs(second) !== Math.abs(total)) {
      throw new ApiError(400, "Split amounts must be non-zero and sum to the original amount", "splitAmountsInvalid");
    }

    // The new half slots in directly under the original; later rows shift down.
    const ordered = item.reimbursement.lineItems;
    const position = ordered.findIndex((it) => it.id === id) + 1;
    const slot = { id: "", sortOrder: position };

    const [updated, created, totals] = await prisma.$transaction([
      prisma.lineItem.update({
        where: { id },
        data: { amountCents: first, isVerified: false },
      }),
      prisma.lineItem.create({
        data: {
          reimbursementId: item.reimbursementId,
          receiptId: item.receiptId,
          description: item.description,
          amountCents: second,
          ministry: parsed.data.secondMinistry ?? item.ministry,
          event: parsed.data.secondEvent ?? item.event,
          isVerified: false,
          isExcluded: parsed.data.secondExcluded ?? item.isExcluded,
          sortOrder: position,
        },
      }),
      // Recomputed server-side (invariant 5): excluding one half (or splitting
      // an excluded row into an active one) changes the active sum.
      recomputeClaimTotal(item.reimbursementId),
      ...renumberRows([...ordered.slice(0, position), slot, ...ordered.slice(position)]),
    ]);

    await prisma.auditEvent.create({
      data: {
        userId,
        reimbursementId: item.reimbursementId,
        lineItemId: id,
        action: "split",
        detail: JSON.stringify({
          description: item.description,
          totalCents: total,
          firstAmountCents: first,
          secondAmountCents: second,
          newLineItemId: created.id,
          secondMinistry: created.ministry,
          secondEvent: created.event,
          secondExcluded: created.isExcluded,
        }),
      },
    });

    enqueueClaimEmbeddingDebounced(item.reimbursement.id, userId);
    return NextResponse.json({ original: updated, created, totalCents: claimTotal(totals) }, { status: 201 });
  });
}
