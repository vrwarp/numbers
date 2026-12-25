import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireUserId, handleApi, ApiError } from "@/lib/api";
import { deleteStoredFile, deletePreviewCache } from "@/lib/storage";
import { deleteReceiptThumbnail } from "@/lib/receipt-thumb";
import { enqueueReceiptEmbedding } from "@/lib/embeddings/queue";
import { indexCacheRemove } from "@/lib/embeddings/index-cache";

export const runtime = "nodejs";

const PatchSchema = z.object({ note: z.string().max(300) });

/** Edit the receipt's user note. Allowed in any state — the note is the
 *  user's own metadata and is not part of the claim's audited trail. */
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    const userId = await requireUserId();
    const { id } = await ctx.params;
    const parsed = PatchSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "Invalid receipt update", "invalidReceiptUpdate");
    const receipt = await prisma.receipt.findFirst({
      where: { id, userId },
      select: { id: true, note: true },
    });
    if (!receipt) throw new ApiError(404, "Receipt not found", "receiptNotFound");
    // Re-saving the same text must not cost a write and a re-index job.
    if (parsed.data.note.trim() === receipt.note) return NextResponse.json({ receipt });
    const updated = await prisma.receipt.update({
      where: { id },
      data: { note: parsed.data.note.trim() },
      select: { id: true, note: true },
    });
    // The note is embedded text (docs/SEARCH_DESIGN.md §5.1) → re-index.
    enqueueReceiptEmbedding(id, userId);
    return NextResponse.json({ receipt: updated });
  });
}

/** Delete a receipt from the Shoebox (only while unassigned). */
export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    const userId = await requireUserId();
    const { id } = await ctx.params;
    const receipt = await prisma.receipt.findFirst({
      where: { id, userId },
      select: {
        filePath: true,
        originalFilePath: true,
        fileSha256: true,
        mimeType: true,
        _count: { select: { reimbursements: true } },
      },
    });
    if (!receipt) throw new ApiError(404, "Receipt not found", "receiptNotFound");
    if (receipt._count.reimbursements > 0) throw new ApiError(409, "Receipt is part of a claim and cannot be deleted", "receiptOnClaim");
    // The row, its search vectors + jobs and its annotation job go in ONE
    // commit: SQLite pays a journal write per statement otherwise.
    const target = { kind: "receipt", targetId: id };
    await prisma.$transaction([
      prisma.receipt.delete({ where: { id }, select: { id: true } }),
      prisma.embedding.deleteMany({ where: target }),
      prisma.embeddingJob.deleteMany({ where: target }),
      prisma.extractionJob.deleteMany({ where: { receiptId: id } }),
    ]);
    // Same duty as deleteEmbeddingsFor: drop the in-memory vector once committed.
    indexCacheRemove("receipt", id);
    await Promise.all([
      deleteStoredFile(receipt.filePath),
      ...(receipt.originalFilePath ? [deleteStoredFile(receipt.originalFilePath)] : []),
      deleteReceiptThumbnail(receipt.filePath, receipt.fileSha256),
      // Best-effort: only PDFs have a cached raster preview to drop.
      ...(receipt.mimeType === "application/pdf" ? [deletePreviewCache(receipt.filePath)] : []),
    ]);
    return NextResponse.json({ ok: true });
  });
}
