import fs from "fs/promises";
import path from "path";
import { dataDir, uploadsDir } from "./config";

/** Save a receipt file under DATA_DIR/uploads/<userId>/<fileName>. Returns the path relative to DATA_DIR. */
export async function saveReceiptFile(
  userId: string,
  fileName: string,
  data: Buffer
): Promise<string> {
  const dir = path.join(uploadsDir(), userId);
  await fs.mkdir(dir, { recursive: true });
  const absPath = path.join(dir, fileName);
  await fs.writeFile(absPath, data);
  return path.relative(dataDir(), absPath);
}

/** Absolute path of a DATA_DIR-relative one, refusing traversal outside DATA_DIR. */
function resolveStored(relPath: string): string {
  const abs = path.resolve(dataDir(), relPath);
  if (!abs.startsWith(dataDir() + path.sep)) {
    throw new Error("Invalid file path");
  }
  return abs;
}

/** Read a stored file by its DATA_DIR-relative path, refusing traversal outside DATA_DIR. */
export async function readStoredFile(relPath: string): Promise<Buffer> {
  return fs.readFile(resolveStored(relPath));
}

export async function storedFileExists(relPath: string): Promise<boolean> {
  return fs.access(resolveStored(relPath)).then(
    () => true,
    () => false
  );
}

/** Weak validator from size + mtime, for stored files with no recorded hash. */
export async function storedFileEtag(relPath: string): Promise<string> {
  const { size, mtimeMs } = await fs.stat(resolveStored(relPath));
  return `W/"${size.toString(36)}-${Math.trunc(mtimeMs).toString(36)}"`;
}

/** A Buffer as a response body over the same memory (`new Uint8Array(buffer)`
 *  would copy every byte). */
export function bufferBody(data: Buffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
}

/** DATA_DIR-relative path of a claim's generated packet PDF. Overwritten on
 *  every (re)generation, so it is always the LATEST version — the target the
 *  QR capability link (/c/<publicToken>) serves. */
export function generatedPdfPath(userId: string, reimbursementId: string): string {
  return path.join("generated", userId, `${reimbursementId}.pdf`);
}

/** Persist a claim's generated packet at its well-known path (see above). */
export async function saveGeneratedPdf(
  userId: string,
  reimbursementId: string,
  data: Uint8Array
): Promise<void> {
  const abs = path.resolve(dataDir(), generatedPdfPath(userId, reimbursementId));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, data);
}

// --- PDF preview cache ------------------------------------------------------
// A PDF receipt's raster preview is per-page WebP images plus a small JSON
// manifest, all beside the original: uploads/<userId>/<id>.pdf →
// …/<id>.preview.json + …/<id>.preview-p1.webp, -p2.webp, …

/** DATA_DIR-relative path of the preview manifest ({pages, omitted}). */
export function previewManifestPath(filePath: string): string {
  return filePath.replace(/\.[^.]+$/, "") + ".preview.json";
}

/** DATA_DIR-relative path of one rendered preview page (1-based). */
export function previewPagePath(filePath: string, page: number): string {
  return filePath.replace(/\.[^.]+$/, "") + `.preview-p${page}.webp`;
}

/** Best-effort removal of a receipt's whole preview cache (manifest, pages,
 *  and any legacy single-strip .preview.jpg). Never throws. */
export async function deletePreviewCache(filePath: string): Promise<void> {
  try {
    const manifest = JSON.parse(
      (await readStoredFile(previewManifestPath(filePath))).toString("utf8")
    ) as { pages?: number };
    await Promise.all(
      Array.from({ length: manifest.pages ?? 0 }, (_, i) =>
        deleteStoredFile(previewPagePath(filePath, i + 1)).catch(() => {})
      )
    );
  } catch {
    // No/unreadable manifest — nothing page-wise to clean.
  }
  await deleteStoredFile(previewManifestPath(filePath)).catch(() => {});
  await deleteStoredFile(filePath.replace(/\.[^.]+$/, "") + ".preview.jpg").catch(() => {});
}

export async function deleteStoredFile(relPath: string): Promise<void> {
  await fs.rm(resolveStored(relPath), { force: true });
}
