import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireUserId, handleApi } from "@/lib/api";
import { esignAccessAllowed, getRegistry } from "@/lib/esign/server";
import { esignNudgesEnabled } from "@/lib/esign/nudge-server";
import { parseNudgeState } from "@/lib/esign/nudge-state";

export const runtime = "nodejs";

interface BadgeRow {
  // User columns are null when the session outlived its account.
  role: string | null;
  esignAllowed: boolean | number | bigint | null;
  approvalsPaused: boolean | number | bigint | null;
  prefersPaper: boolean | number | bigint | null;
  esignNudgesJson: string | null;
  identityStatus: string | null;
  approvals: number | bigint;
  finance: number | bigint | null;
}

/** NavBar badge counts (docs/ESIGN_DESIGN.md §6.1) — there are no
 *  notifications, so the UI must surface pending work. Cheap mirror reads:
 *  every signed-in tab polls this, so it is ONE statement on the single
 *  SQLite connection rather than a query per number. */
export async function GET() {
  return handleApi(async () => {
    const userId = await requireUserId();
    const registry = await getRegistry();
    // Master switch off ⇒ the nav shows nothing e-sign related (A5).
    if (!registry?.enabled) return NextResponse.json({ enabled: false });
    // approvals: claims already assigned still count while paused (A10) —
    // pausing stops NEW submissions, not the ones waiting on you.
    // finance: a paused treasurer loses the queue outright (null = no tab).
    const [me] = await prisma.$queryRaw<BadgeRow[]>`
      SELECT u."role", u."esignAllowed", u."approvalsPaused", u."prefersPaper", u."esignNudgesJson",
        (SELECT s."status" FROM "SignerIdentity" s WHERE s."userId" = u."id") AS "identityStatus",
        (SELECT COUNT(*) FROM "Reimbursement" a
          WHERE a."approverUserId" = me."id" AND a."status" = 'submitted') AS "approvals",
        CASE WHEN u."role" IN ('treasurer', 'admin') AND NOT u."financePaused"
          THEN (SELECT COUNT(*) FROM "Reimbursement" f WHERE f."status" = 'approved')
        END AS "finance"
      FROM (SELECT ${userId} AS "id") me LEFT JOIN "User" u ON u."id" = me."id"`;
    const { role } = me;
    // Outside the rollout allowlist (A8) ⇒ same nothing-to-see as switched off.
    if (role !== null && !esignAccessAllowed(registry, { role, esignAllowed: !!me.esignAllowed })) {
      return NextResponse.json({ enabled: false });
    }
    // EP7 wayfinding row (docs/ESIGN_SETUP_DISCOVERABILITY.md §3.3): the
    // account menu's setup door. All new fields ride ONLY this enabled branch
    // — pre-eligibility callers still get the bare {enabled:false}. The row
    // survives a decline/prefers-paper (a door, not a to-do) but drops its
    // to-do chip; attested users get no row; revoked keeps a chip-less row
    // (the profile card owns that story). Wayfinding — NOT gated by the
    // persuasion kill-switch (which the home-card island reads from
    // `nudgesEnabled` to clear cards within one poll).
    const { identityStatus } = me;
    const nudges = parseNudgeState(me.esignNudgesJson);
    const optedOut = !!nudges.declined || !!me.prefersPaper;
    const setup =
      identityStatus === "attested"
        ? null
        : {
            kind: identityStatus === "pending" ? ("qr" as const) : ("setup" as const),
            chip:
              identityStatus === "revoked" || optedOut
                ? null
                : identityStatus === "pending"
                  ? ("pending" as const)
                  : ("none" as const),
          };
    return NextResponse.json({
      enabled: true,
      role: role ?? "member",
      approvals: Number(me.approvals),
      approvalsPaused: !!me.approvalsPaused,
      finance: me.finance === null ? null : Number(me.finance),
      // Only attested members can vouch (§4.3) — gates the nav's Vouch tab.
      vouch: identityStatus === "attested",
      identityStatus,
      setup,
      nudgesEnabled: esignNudgesEnabled(),
    });
  });
}
