import { createHash } from "crypto";

/**
 * Serve a runtime-painted brand icon. Browsers re-check these every few
 * minutes (the short max-age is what lets a CANARY toggle surface), so the
 * content-hash ETag turns each unchanged re-check into a bodyless 304.
 */
export function brandIconResponse(req: Request, body: Uint8Array<ArrayBuffer>): Response {
  const etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`;
  const headers = {
    "Content-Type": "image/png",
    "Cache-Control": "public, max-age=300, must-revalidate",
    ETag: etag,
  };
  // Proxies that compress may hand the tag back in its weak form.
  const known = (req.headers.get("if-none-match") ?? "")
    .split(",")
    .some((tag) => tag.trim().replace(/^W\//, "") === etag);
  return known ? new Response(null, { status: 304, headers }) : new Response(body, { headers });
}
