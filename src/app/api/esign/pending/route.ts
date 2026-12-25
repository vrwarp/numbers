import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireUserId, handleApi, ApiError } from "@/lib/api";
import { requireEsignAccess } from "@/lib/esign/server";

export const runtime = "nodejs";

/** Enrollment candidates awaiting vouches — the manual-entry fallback on the
 *  vouch screen (docs/ESIGN_DESIGN.md §4.3). Enrolled users only. */
export async function GET() {
  return handleApi(async () => {
    const userId = await requireUserId();
    const me = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, esignAllowed: true, signerIdentity: { select: { id: true } } },
    });
    await requireEsignAccess(userId, me);
    if (!me?.signerIdentity) throw new ApiError(404, "Not enrolled", "esign.notEnrolled");
    const rows = await prisma.signerIdentity.findMany({
      where: { status: "pending", publicKey: { not: "" } },
      // Not the whole row: signatureImage alone is up to 150 KB per member.
      select: { userId: true, publicKey: true, user: { select: { email: true, fullName: true } } },
      orderBy: { createdAt: "asc" },
    });
    return NextResponse.json({
      pending: rows.map((r) => ({
        uid: r.userId,
        email: r.user.email,
        name: r.user.fullName || r.user.email,
        publicKey: r.publicKey,
      })),
    });
  });
}
