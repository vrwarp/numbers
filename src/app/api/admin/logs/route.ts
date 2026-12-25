import { NextResponse } from "next/server";
import { handleApi } from "@/lib/api";
import { requireAdmin } from "@/lib/admin/guard";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";

/**
 * Cross-user audit + extraction trail for troubleshooting (docs/ADMIN.md).
 * Admin-only, so the cross-tenant read is intentional. Extraction defaults to
 * FAILURES (`?extraction=all` for successes too) since problems are what an
 * admin comes here for. `?only=audit|extraction` returns just that list, for a
 * filter change that leaves the other one as it was. Read-only.
 */
export async function GET(req: Request) {
  return handleApi(async () => {
    await requireAdmin();
    const url = new URL(req.url);
    const action = url.searchParams.get("action") || undefined;
    const extractionAll = url.searchParams.get("extraction") === "all";
    // Clamp into [1, 200]: a negative ?limit reaches Prisma `take` and quietly
    // returns rows from the opposite end of the ordering.
    const rawLimit = Number(url.searchParams.get("limit")) || 50;
    const limit = Math.min(Math.max(Math.floor(rawLimit), 1), 200);

    const only = url.searchParams.get("only");
    const [audit, extraction, distinctActions] = await Promise.all([
      only === "extraction"
        ? undefined
        : prisma.auditEvent.findMany({
            where: action ? { action } : undefined,
            orderBy: { createdAt: "desc" },
            take: limit,
            select: {
              id: true,
              action: true,
              detail: true,
              createdAt: true,
              reimbursementId: true,
              user: { select: { email: true, fullName: true } },
            },
          }),
      only === "audit"
        ? undefined
        : prisma.extractionLog.findMany({
            where: extractionAll ? undefined : { status: "error" },
            orderBy: { createdAt: "desc" },
            take: limit,
            // Never the prompt/rawResponse/parsedJson blobs — the list doesn't show them.
            select: {
              id: true,
              kind: true,
              model: true,
              status: true,
              errorMessage: true,
              durationMs: true,
              createdAt: true,
              reimbursementId: true,
              user: { select: { email: true, fullName: true } },
            },
          }),
      // groupBy, not `distinct`: Prisma dedupes `distinct` in memory after
      // fetching every audit row.
      only === "extraction"
        ? undefined
        : prisma.auditEvent.groupBy({ by: ["action"], orderBy: { action: "asc" } }),
    ]);

    return NextResponse.json({
      actions: distinctActions?.map((a) => a.action),
      audit: audit?.map((e) => ({
        id: e.id,
        action: e.action,
        detail: e.detail,
        createdAt: e.createdAt,
        reimbursementId: e.reimbursementId,
        user: e.user.fullName || e.user.email,
      })),
      extraction: extraction?.map((e) => ({
        id: e.id,
        kind: e.kind,
        model: e.model,
        status: e.status,
        errorMessage: e.errorMessage,
        durationMs: e.durationMs,
        createdAt: e.createdAt,
        reimbursementId: e.reimbursementId,
        user: e.user.fullName || e.user.email,
      })),
    });
  });
}
