import Link from "next/link";
import { redirect } from "next/navigation";
import { getFormatter, getTimeZone, getTranslations } from "next-intl/server";
import { currentUserId, signInPath } from "@/auth";
import { prisma } from "@/lib/prisma";
import { formatCents } from "@/lib/money";
import { relativeDateLabel } from "@/lib/date-label";
import { embeddingEnabled } from "@/lib/embeddings/settings";
import { esignSetupSnapshot } from "@/lib/esign/nudge-server";

export const dynamic = "force-dynamic";

// Full e-sign workflow chip set (docs/ESIGN_DESIGN.md §6.1). Labels live in
// Common.status; draft shows as "needs review" in this list.
const STATUS_STYLES: Record<string, string> = {
  draft: "bg-amber-100 text-amber-800",
  generated: "bg-teal-100 text-teal-800",
  submitted: "bg-sky-100 text-sky-800",
  rejected: "bg-red-100 text-red-800",
  approved: "bg-emerald-100 text-emerald-800",
  paid: "bg-indigo-100 text-indigo-800",
};
const STATUS_KEYS = ["generated", "submitted", "rejected", "approved", "paid"] as const;

// Each <Link> scrolled into view costs a server render just for the loading
// shell. Newest first, so the rows people actually open stay covered.
const PREFETCH_ROWS = 10;

export default async function ClaimsPage() {
  const userId = await currentUserId();
  if (!userId) redirect(signInPath("/claims"));

  const [claims, itemCounts, receiptCounts, searchEnabled, esign, t, tStatus, tDate, format, timeZone] =
    await Promise.all([
      prisma.reimbursement.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        select: { id: true, status: true, totalCents: true, createdAt: true, archivedAt: true },
      }),
      // Not `_count` on the claims query: Prisma compiles that to an aggregate
      // over the whole table (every member's rows) before joining.
      prisma.lineItem.groupBy({
        by: ["reimbursementId"],
        where: { reimbursement: { userId } },
        _count: { _all: true },
      }),
      prisma.reimbursementReceipt.groupBy({
        by: ["reimbursementId"],
        where: { reimbursement: { userId } },
        _count: { _all: true },
      }),
      embeddingEnabled().catch(() => false),
      // EP3 (docs/ESIGN_SETUP_DISCOVERABILITY.md §3.2): the subtitle is
      // state-aware. Today's copy promised "or sent for approval" to everyone —
      // including users outside the switch/allowlist (for whom the promise leaks a
      // feature they don't have) and un-set-up users (for whom the tap dead-ends).
      esignSetupSnapshot(userId, { homeCard: false }).catch(() => null),
      getTranslations("Claims"),
      getTranslations("Common.status"),
      getTranslations("Common.date"),
      getFormatter(),
      getTimeZone(),
    ]);
  const itemCountOf = new Map(itemCounts.map((g) => [g.reimbursementId, g._count._all]));
  const receiptCountOf = new Map(receiptCounts.map((g) => [g.reimbursementId, g._count._all]));
  const subtitleKey = !esign?.eligible
    ? ("subtitlePaper" as const)
    : esign.identityStatus === "attested"
      ? ("subtitle" as const)
      : esign.identityStatus === "pending"
        ? ("subtitlePending" as const)
        : esign.identityStatus === "revoked"
          ? ("subtitlePaper" as const)
          : ("subtitleSetup" as const);
  const now = new Date();
  const dateLabels = { today: tDate("today"), yesterday: tDate("yesterday") };

  const active = claims.filter((c) => !c.archivedAt);
  const archived = claims.filter((c) => c.archivedAt);
  const claimRow = (c: (typeof claims)[number], prefetch: boolean) => (
    <li key={c.id}>
      <Link href={`/claims/${c.id}`} prefetch={prefetch ? undefined : false} className="card card-lift pressable flex items-center justify-between p-4 short:py-2.5" data-testid={`claim-${c.id}`}>
        <div>
          <div className="font-semibold">
            {relativeDateLabel(c.createdAt, now, timeZone, dateLabels, (d) =>
              format.dateTime(d, { year: "numeric", month: "long", day: "numeric" })
            )}
          </div>
          <div className="text-sm text-stone-500">
            {t("counts", {
              items: itemCountOf.get(c.id) ?? 0,
              receipts: receiptCountOf.get(c.id) ?? 0,
            })}
          </div>
        </div>
        <div className="flex items-center gap-4">
          <span className="text-lg font-bold">{formatCents(c.totalCents)}</span>
          <span
            className={`rounded-full px-3 py-1 text-xs font-semibold ${STATUS_STYLES[c.status] ?? STATUS_STYLES.generated}`}
          >
            {c.status === "draft"
              ? tStatus("needsReview")
              : tStatus(
                  STATUS_KEYS.find((k) => k === c.status) ?? "generated"
                )}
          </span>
        </div>
      </Link>
    </li>
  );

  return (
    <div className="space-y-6 short:space-y-3">
      <div>
        <h1 className="keyboard-smooth text-2xl font-bold short:text-lg">{t("title")}</h1>
        <div className="collapse-short">
          <p className="text-sm text-stone-500" data-testid="claims-subtitle">
            {subtitleKey === "subtitlePaper" || subtitleKey === "subtitle"
              ? t(subtitleKey)
              : t.rich(subtitleKey, {
                  link: (chunks) => (
                    <Link
                      href="/profile?open=esign"
                      className="text-indigo-600 underline"
                      data-testid="claims-subtitle-esign-link"
                    >
                      {chunks}
                    </Link>
                  ),
                })}
          </p>
        </div>
      </div>

      {searchEnabled && (
        <Link
          href="/search?type=claim"
          data-testid="claims-search-pill"
          className="card pressable flex items-center gap-2 px-4 py-2.5 text-sm text-stone-500"
        >
          <span aria-hidden>🔍</span> {t("searchPill")}
        </Link>
      )}

      {claims.length === 0 ? (
        <div className="card p-10 text-center text-stone-500">
          <div className="text-4xl">🧾</div>
          <p className="mt-2 font-medium">{t("emptyTitle")}</p>
          <p className="text-sm">
            {t.rich("emptyBody", {
              link: (chunks) => (
                <Link href="/" className="text-indigo-600 underline">
                  {chunks}
                </Link>
              ),
            })}
          </p>
        </div>
      ) : (
        <>
          {active.length > 0 ? (
            <ul className="space-y-3">{active.map((c, i) => claimRow(c, i < PREFETCH_ROWS))}</ul>
          ) : (
            <p className="card p-6 text-center text-sm text-stone-500">{t("allArchived")}</p>
          )}
          {archived.length > 0 && (
            <details data-testid="archived-claims">
              <summary className="cursor-pointer py-2 text-sm font-semibold text-stone-600">
                {t("archivedSection", { count: archived.length })}
              </summary>
              <ul className="mt-2 space-y-3">{archived.map((c) => claimRow(c, false))}</ul>
            </details>
          )}
        </>
      )}
    </div>
  );
}
