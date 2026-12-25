import fs from "node:fs";
import path from "node:path";
import { dataDir } from "@/lib/config";

/**
 * On-disk storage for opt-in feedback screenshots (docs/FEEDBACK_DESIGN.md §5).
 * SERVER ONLY. Bytes live under `<DATA_DIR>/feedback/<reportId>.<ext>`, never a
 * DB blob — same discipline as receipts (`src/lib/storage.ts`). The filename is
 * the report's cuid, so it can't traverse; reads still re-check the resolved
 * path stays inside the feedback dir. Best-effort: a screenshot that won't
 * decode is dropped, never a reason to fail the report.
 */

const MAX_BYTES = 2_500_000;
// Longest data URL that can still decode to MAX_BYTES (base64 plus the prefix).
const MAX_DATA_URL_CHARS = Math.ceil(MAX_BYTES / 3) * 4 + 64;
const EXT_FOR_TYPE: Record<string, string> = {
  "image/webp": "webp",
  "image/jpeg": "jpg",
  "image/png": "png",
};
const TYPE_FOR_EXT: Record<string, string> = {
  webp: "image/webp",
  jpg: "image/jpeg",
  png: "image/png",
};

function feedbackDir(): string {
  return path.join(dataDir(), "feedback");
}

/** Decode a `data:image/...;base64,...` URL, enforce type + size, write to disk.
 *  Returns the relative path (for `FeedbackReport.screenshotPath`) or null. */
export async function saveFeedbackScreenshot(
  reportId: string,
  dataUrl: string
): Promise<string | null> {
  // Refuse oversized input before the regex and decode touch every byte of it.
  if (dataUrl.length > MAX_DATA_URL_CHARS) return null;
  const m = /^data:(image\/(?:webp|jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) return null;
  const ext = EXT_FOR_TYPE[m[1]];
  if (!ext) return null;
  let buf: Buffer;
  try {
    buf = Buffer.from(m[2], "base64");
  } catch {
    return null;
  }
  if (buf.length === 0 || buf.length > MAX_BYTES) return null;
  const dir = feedbackDir();
  await fs.promises.mkdir(dir, { recursive: true });
  const rel = path.join("feedback", `${reportId}.${ext}`);
  await fs.promises.writeFile(path.join(dataDir(), rel), buf);
  return rel;
}

/** Absolute path of a stored screenshot, or null when it escapes the feedback dir. */
function screenshotAbsPath(relPath: string): string | null {
  if (!relPath) return null;
  const abs = path.resolve(dataDir(), relPath);
  const base = feedbackDir();
  return abs !== base && !abs.startsWith(base + path.sep) ? null : abs;
}

function contentTypeFor(abs: string): string {
  const ext = path.extname(abs).slice(1).toLowerCase();
  return TYPE_FOR_EXT[ext] ?? "application/octet-stream";
}

/** Read a stored screenshot, guarding against path traversal. */
export async function loadFeedbackScreenshot(
  relPath: string
): Promise<{ bytes: Buffer; contentType: string } | null> {
  const abs = screenshotAbsPath(relPath);
  if (!abs) return null;
  try {
    return { bytes: await fs.promises.readFile(abs), contentType: contentTypeFor(abs) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}
