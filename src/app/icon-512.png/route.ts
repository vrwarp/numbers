import { renderBrandIcon } from "@/lib/brand/icons";
import { brandIconResponse } from "@/lib/brand/respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** PWA 512px (maskable) icon — CANARY-aware, see src/lib/brand/icons.ts. */
export async function GET(req: Request) {
  const body = await renderBrandIcon("icon-512");
  return brandIconResponse(req, new Uint8Array(body));
}
