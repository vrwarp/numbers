import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireUserId, handleApi, ApiError } from "@/lib/api";
import { bufferBody, readStoredFile, storedFileEtag } from "@/lib/storage";
import { hasRoleReadGrant } from "@/lib/roles";
import { canReadReceiptViaTeam } from "@/lib/teams-catalog";
import { contentDisposition } from "@/lib/http";
import { receiptThumbnail } from "@/lib/receipt-thumb";

export const runtime = "nodejs";

/** If-None-Match is a list compared weakly (RFC 9110 §13.1.2): a compressing
 *  proxy downgrades our strong ETag to W/"…" and the browser echoes that. */
function etagMatches(header: string | null, etag: string): boolean {
  const opaque = (tag: string) => tag.trim().replace(/^W\//, "");
  return !!header && header.split(",").some((tag) => opaque(tag) === opaque(etag));
}

/** Serve the stored receipt file. Auth: owner, or a verified
 *  approver/treasurer/admin role — the ratified role-read grant
 *  (docs/SEARCH_DESIGN.md §6.3) — or the team read grant (§6.3 team
 *  amendment): a member clicking a team-scope search result must see the
 *  image. Everyone else gets the standard 404. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    const userId = await requireUserId();
    const { id } = await ctx.params;
    let receipt = await prisma.receipt.findFirst({ where: { id, userId } });
    if (
      !receipt &&
      ((await hasRoleReadGrant(userId)) || (await canReadReceiptViaTeam(userId, id)))
    ) {
      receipt = await prisma.receipt.findUnique({ where: { id } });
    }
    if (!receipt) throw new ApiError(404, "Receipt not found", "receiptNotFound");
    const query = new URL(req.url).searchParams;
    const wantOriginal = query.get("original") === "1";
    // ?thumb=1 (wall tiles, search results): a small rendition. Rows with no
    // recorded hash have nothing to key it by and get the full image.
    const wantThumb =
      !wantOriginal &&
      query.get("thumb") === "1" &&
      !!receipt.fileSha256 &&
      receipt.mimeType.startsWith("image/");
    const relPath =
      wantOriginal && receipt.originalFilePath ? receipt.originalFilePath : receipt.filePath;
    // fileSha256 tracks the current bytes (edits rewrite it), so it's a valid
    // strong ETag: after max-age the browser revalidates for a 304 instead of
    // re-downloading ~100 KB per thumbnail. The `original` sidecar and rows from
    // before the hash column have no recorded hash → size+mtime validator. In-
    // session edits stay instant via the client's ?v= cache-buster.
    const etag =
      !wantOriginal && receipt.fileSha256
        ? `"${receipt.fileSha256}${wantThumb ? "-thumb" : ""}"`
        : await storedFileEtag(relPath);
    const cacheHeaders: Record<string, string> = {
      "Cache-Control": "private, max-age=3600",
      ETag: etag,
    };
    if (etagMatches(req.headers.get("if-none-match"), etag)) {
      return new NextResponse(null, { status: 304, headers: cacheHeaders });
    }
    // An image sharp can't read still shows the way it always did: in full.
    const thumb = wantThumb
      ? await receiptThumbnail(receipt.filePath, receipt.fileSha256).catch(() => null)
      : null;
    const data = thumb ?? (await readStoredFile(relPath));
    return new NextResponse(bufferBody(data), {
      headers: {
        "Content-Type": thumb ? "image/webp" : receipt.mimeType,
        "Content-Disposition": contentDisposition(receipt.originalName),
        ...cacheHeaders,
      },
    });
  });
}
