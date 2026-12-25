import { NextRequest, NextResponse } from "next/server";
import path from "path";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireUserId, handleApi, ApiError } from "@/lib/api";
import { readStoredFile, saveReceiptFile } from "@/lib/storage";
import { ImageTransformError, transformReceiptImage } from "@/lib/image";
import { deleteReceiptThumbnail } from "@/lib/receipt-thumb";
import { createHash } from "crypto";
import { enqueueReceiptEmbedding } from "@/lib/embeddings/queue";
import { enqueueReceiptAnnotation } from "@/lib/extraction/queue";

export const runtime = "nodejs";

const CropSchema = z
  .object({
    left: z.number().min(0).max(1),
    top: z.number().min(0).max(1),
    width: z.number().min(0.05).max(1),
    height: z.number().min(0.05).max(1),
  })
  // Small epsilon: the fractions arrive through client float arithmetic.
  .refine((c) => c.left + c.width <= 1.001 && c.top + c.height <= 1.001, {
    message: "Crop region exceeds the image bounds",
  });

const BodySchema = z.object({
  rotate: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).default(0),
  crop: CropSchema.optional(),
  // Discard the current edits and restore the pristine uploaded image. When set
  // the rotate/crop fields are ignored.
  restore: z.boolean().optional(),
  // Optional: which claim the edit was made from, so the tuning trail
  // (extraction-logs detail) picks the event up alongside the row edits.
  reimbursementId: z.string().optional(),
});

/** DATA_DIR-relative path of the pristine-original sidecar, e.g.
 *  uploads/<userId>/<id>.orig.jpg alongside <id>.jpg. */
function originalSidecarName(filePath: string): string {
  const base = path.basename(filePath);
  const ext = path.extname(base);
  return `${base.slice(0, base.length - ext.length)}.orig${ext}`;
}

/** Sniff the stored image format from magic bytes. Edits re-encode as WebP
 *  while a restore puts back the pristine bytes (JPEG on legacy receipts), so
 *  the DB mimeType must track what the file actually holds. */
function detectImageMime(bytes: Buffer, fallback: string): string {
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
    return "image/webp";
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  return fallback;
}

/** Report whether an earlier (pristine) version exists to restore. */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    const userId = await requireUserId();
    const { id } = await ctx.params;
    const receipt = await prisma.receipt.findFirst({
      where: { id, userId },
      select: { id: true, originalFilePath: true },
    });
    if (!receipt) throw new ApiError(404, "Receipt not found", "receiptNotFound");
    return NextResponse.json({ hasOriginal: receipt.originalFilePath != null });
  });
}

/**
 * Rotate/crop a receipt image. The first edit copies the current file to a
 * sidecar so the pristine upload stays restorable; later edits keep pointing at
 * that same copy. With `restore` the transform reads the sidecar instead of the
 * current file (rotate/crop still apply on top), so `{restore:true}` with no
 * transform is a plain "put the original back". Overwriting the stored file is
 * refused while any GENERATED claim holds the receipt: its frozen PDF packet
 * must keep re-downloading with the appendix images it was filed with.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    const userId = await requireUserId();
    const { id } = await ctx.params;
    const parsed = BodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "Invalid image edit", "invalidImageEdit");
    const { rotate, crop, restore, reimbursementId } = parsed.data;
    const hasTransform = rotate !== 0 || !!crop;
    if (!restore && !hasTransform) throw new ApiError(400, "Nothing to change", "nothingToChange");

    const receipt = await prisma.receipt.findFirst({ where: { id, userId } });
    if (!receipt) throw new ApiError(404, "Receipt not found", "receiptNotFound");
    if (!receipt.mimeType.startsWith("image/")) {
      throw new ApiError(400, "Only image receipts can be rotated or cropped", "imageEditImagesOnly");
    }
    if (receipt.status === "processed") {
      throw new ApiError(
        409,
        "This receipt is on a generated claim — revert that claim before editing the image",
        "receiptFrozenByClaim"
      );
    }
    if (restore && !receipt.originalFilePath) {
      throw new ApiError(400, "This receipt has no earlier version to restore", "nothingToRestore");
    }

    let claimIdForAudit: string | null = null;
    if (reimbursementId) {
      const claim = await prisma.reimbursement.findFirst({
        where: { id: reimbursementId, userId, receipts: { some: { receiptId: id } } },
        select: { id: true },
      });
      if (!claim) throw new ApiError(404, "Claim not found", "claimNotFound");
      claimIdForAudit = claim.id;
    }

    // A reset transforms the pristine upload; a normal edit transforms the
    // current file. Any rotate/crop applies on top of whichever source.
    const sourcePath = restore ? receipt.originalFilePath! : receipt.filePath;
    const source = await readStoredFile(sourcePath);

    let output = source;
    if (hasTransform) {
      try {
        output = (await transformReceiptImage(source, { rotate, crop })).data;
      } catch (err) {
        if (err instanceof ImageTransformError) throw new ApiError(400, err.message, "cropTooSmall");
        throw err;
      }
    }

    // Preserve the pristine upload the first time a normal edit overwrites it,
    // so it stays restorable no matter how many edits pile up on top. A reset
    // already has its sidecar.
    let originalFilePath = receipt.originalFilePath;
    if (!restore && !originalFilePath) {
      originalFilePath = await saveReceiptFile(
        userId,
        originalSidecarName(receipt.filePath),
        source
      );
    }

    // An AI annotation read the PREVIOUS image — a crop can remove the very
    // numbers it transcribed — so the edit invalidates it and queues a re-read.
    // A HUMAN transcription survives: the person read the paper receipt, not
    // the pixels, and the worker must never overwrite manual entry.
    const invalidateAnnotation = receipt.annotationSource !== "manual";
    await saveReceiptFile(userId, path.basename(receipt.filePath), output);
    const updated = await prisma.receipt.update({
      where: { id },
      data: {
        sizeBytes: output.length,
        originalFilePath,
        mimeType: detectImageMime(output, receipt.mimeType),
        // File bytes changed → new hash → the search sweep/worker see it stale.
        fileSha256: createHash("sha256").update(output).digest("hex"),
        ...(invalidateAnnotation ? { annotatedAt: null, annotationSource: "" } : {}),
      },
      select: { id: true, sizeBytes: true },
    });
    await deleteReceiptThumbnail(receipt.filePath, receipt.fileSha256);
    enqueueReceiptEmbedding(id, userId);
    if (invalidateAnnotation) enqueueReceiptAnnotation(id, userId);

    const pureRestore = restore && !hasTransform;
    await prisma.auditEvent.create({
      data: {
        userId,
        reimbursementId: claimIdForAudit,
        action: pureRestore ? "restore-receipt-image" : "edit-receipt-image",
        detail: JSON.stringify(
          pureRestore
            ? { receiptId: id, originalName: receipt.originalName }
            : {
                receiptId: id,
                originalName: receipt.originalName,
                rotate,
                crop: crop ?? null,
                ...(restore ? { fromOriginal: true } : {}),
              }
        ),
      },
    });

    return NextResponse.json({ receipt: updated });
  });
}
