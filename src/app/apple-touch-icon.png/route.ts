import { renderBrandIcon } from "@/lib/brand/icons";
import { brandIconResponse } from "@/lib/brand/respond";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** iOS home-screen icon (180px) — CANARY-aware, see src/lib/brand/icons.ts. */
export async function GET(req: Request) {
  const body = await renderBrandIcon("apple-touch-icon");
  return brandIconResponse(req, new Uint8Array(body));
}
