import { NextResponse } from "next/server";
import { handleApi } from "@/lib/api";
import { requireAdmin } from "@/lib/admin/guard";
import { computeOverview, computeStats } from "@/lib/admin/overview";

export const runtime = "nodejs";

/**
 * Admin dashboard payload (docs/ADMIN.md): "problems" health checks + headline
 * usage stats. Read-only; admin-gated (404 for everyone else). `?only=stats`
 * skips the health checks for the Usage tab, which doesn't show them.
 */
export async function GET(req: Request) {
  return handleApi(async () => {
    await requireAdmin();
    if (new URL(req.url).searchParams.get("only") === "stats") {
      return NextResponse.json({ stats: await computeStats() });
    }
    return NextResponse.json(await computeOverview());
  });
}
