import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireUserId, handleApi, ApiError } from "@/lib/api";
import { requireEsignAccess } from "@/lib/esign/server";
import { claimSummary, claimSummarySelect } from "@/lib/esign/claim-server";

export const runtime = "nodejs";

/**
 * Treasurer queue (docs/ESIGN_DESIGN.md §6.2): approved claims awaiting
 * payment plus the paid history, across all users — gated by the verified
 * role mirror (treasurer/admin), §6.3's third non-owner read grant. List
 * state is mirror-labeled; the mark-paid ceremony re-verifies client-side.
 */
export async function GET() {
  return handleApi(async () => {
    const userId = await requireUserId();
    const me = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, esignAllowed: true, financePaused: true },
    });
    await requireEsignAccess(userId, me);
    // Duty pause (A10): a paused treasurer gets the same 404 as a non-
    // treasurer — the queue vanishes until they flip the profile toggle back.
    if ((me?.role !== "treasurer" && me?.role !== "admin") || me.financePaused) {
      throw new ApiError(404, "Not found");
    }
    const claims = await prisma.reimbursement.findMany({
      where: { status: { in: ["approved", "paid"] } },
      select: {
        ...claimSummarySelect,
        signatureLedgerKey: true,
        user: { select: { fullName: true, email: true } },
      },
      orderBy: [{ status: "asc" }, { decidedAt: "desc" }],
    });
    const items = claims.map((claim) => ({
      ...claimSummary(claim, claim.user.fullName || claim.user.email),
      signatureLedgerKey: claim.signatureLedgerKey,
    }));
    return NextResponse.json({ claims: items });
  });
}
