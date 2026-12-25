import fs from "fs/promises";
import path from "path";
import { createHash } from "crypto";
import sharp from "sharp";
import { createId } from "@paralleldrive/cuid2";
import { dataDir } from "@/lib/config";
import { deleteStoredFile, readStoredFile, storedFileExists } from "@/lib/storage";

/**
 * Small WebP renditions of image receipts for the wall and search results,
 * which otherwise download and decode a 1600px page per ~180px tile. Cached
 * beside the original as <id>.thumb-<hash>.webp; the content hash is in the
 * name, so an edited image can never be answered from the old rendition.
 */

/** Wide enough for a wall tile on a 3x phone screen. */
const THUMB_WIDTH = 560;

const inFlight = new Map<string, Promise<Buffer>>();

function thumbPath(filePath: string, fileSha256: string): string {
  return `${filePath.replace(/\.[^.]+$/, "")}.thumb-${fileSha256.slice(0, 16)}.webp`;
}

async function render(filePath: string, fileSha256: string, rel: string): Promise<Buffer> {
  const source = await readStoredFile(filePath);
  const data = await sharp(source)
    .rotate()
    .resize({ width: THUMB_WIDTH, withoutEnlargement: true })
    .webp({ quality: 40, effort: 4 })
    .toBuffer();
  // An edit rewrites the file just before its row: never store one version's
  // pixels under the other's hash.
  if (createHash("sha256").update(source).digest("hex") !== fileSha256) return data;
  // Rename into place: a crash mid-write must not leave a truncated image.
  const abs = path.resolve(dataDir(), rel);
  const tmp = `${abs}.${createId()}.tmp`;
  try {
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, abs);
    // The receipt may have been deleted while this rendered.
    if (!(await storedFileExists(filePath))) await deleteStoredFile(rel);
  } catch {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
  return data;
}

/** The thumbnail bytes, rendering (once, shared by concurrent requests) on a miss. */
export async function receiptThumbnail(filePath: string, fileSha256: string): Promise<Buffer> {
  const rel = thumbPath(filePath, fileSha256);
  const pending = inFlight.get(rel);
  if (pending) return pending;
  const work = readStoredFile(rel)
    .catch(() => render(filePath, fileSha256, rel))
    .finally(() => inFlight.delete(rel));
  inFlight.set(rel, work);
  return work;
}

/** Best-effort removal of the rendition of one version of a receipt. Never throws. */
export async function deleteReceiptThumbnail(filePath: string, fileSha256: string): Promise<void> {
  if (fileSha256) await deleteStoredFile(thumbPath(filePath, fileSha256)).catch(() => {});
}
