import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireUserId, handleApi, ApiError } from "@/lib/api";
import { reportRosterEvents, requireEsignAccess } from "@/lib/esign/server";

export const runtime = "nodejs";

/**
 * Roster event report (docs/ESIGN_DESIGN.md §5.5): clients push raw event
 * docs (the server cannot read the ledger itself); the server decrypts,
 * verifies signatures, re-runs the roster reducer, and only then updates the
 * SignerIdentity / User.role mirrors. Unverifiable reports change nothing.
 */
export async function POST(req: Request) {
  return handleApi(async () => {
    const userId = await requireUserId();
    const me = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, esignAllowed: true, signerIdentity: { select: { id: true } } },
    });
    const registry = await requireEsignAccess(userId, me);
    if (!me?.signerIdentity) throw new ApiError(404, "Not enrolled", "esign.notEnrolled");
    const body = (await req.json().catch(() => ({}))) as { events?: unknown };
    const roster = await reportRosterEvents(registry, body.events);
    return NextResponse.json({
      attestedKeys: roster.members.filter((m) => m.revokedAtMs === undefined).length,
      pending: roster.pending.size,
      anomalies: roster.anomalies.length,
    });
  });
}
