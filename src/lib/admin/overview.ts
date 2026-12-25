import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { configValue } from "@/lib/config-file";
import { appTimeZone, isAiMock, isAuthTestMode } from "@/lib/config";
import { zonedDayKey } from "@/lib/timezone";
import { getRegistry } from "@/lib/esign/server";

/**
 * Server-computed admin dashboard: "problems" health checks + headline usage
 * stats. Health checks carry machine-readable codes (Admin.health.<code>) the
 * client localizes — same contract as API error codes. Money is only ever the
 * real `totalCents` of settled claims; no per-model pricing is invented.
 * SERVER ONLY.
 */

export type HealthLevel = "error" | "warn" | "info";

export interface HealthItem {
  level: HealthLevel;
  code: string;
  params?: Record<string, string | number>;
}

const DAY_MS = 24 * 60 * 60 * 1000;
// Day boundaries in every IANA zone fall on a UTC quarter hour.
const QUARTER_HOUR_MS = 15 * 60 * 1000;

async function computeHealth(aiErrors24h: number): Promise<HealthItem[]> {
  const items: HealthItem[] = [];
  const now = Date.now();

  // --- AI extraction readiness ---------------------------------------------
  if (isAiMock()) {
    items.push({ level: "info", code: "aiMock" });
  } else {
    const provider = (configValue("AI_PROVIDER") || "openrouter").toLowerCase();
    const keyVar = provider === "google" ? "GEMINI_API_KEY" : "OPENROUTER_API_KEY";
    if (!configValue(keyVar)?.trim()) {
      items.push({ level: "error", code: "aiNoKey", params: { provider, keyVar } });
    }
  }

  const { loadChurchContext } = await import("@/lib/church-context");
  const [churchContext, registry, stuck] = await Promise.all([
    loadChurchContext(),
    getRegistry(),
    prisma.reimbursement.count({
      where: { status: "submitted", submittedAt: { lt: new Date(now - 14 * DAY_MS) } },
    }),
  ]);

  // --- Recent extraction failures ------------------------------------------
  if (aiErrors24h > 0) items.push({ level: "warn", code: "aiErrors", params: { count: aiErrors24h } });

  // --- Church context -------------------------------------------------------
  if (!churchContext) items.push({ level: "info", code: "contextMissing" });

  // --- Public URL / QR self-link -------------------------------------------
  if (!configValue("PUBLIC_BASE_URL")?.trim()) items.push({ level: "info", code: "publicUrlUnset" });

  // --- Sign-in configuration ------------------------------------------------
  const firebaseReady =
    !!configValue("FIREBASE_API_KEY")?.trim() &&
    !!configValue("FIREBASE_AUTH_DOMAIN")?.trim() &&
    !!configValue("FIREBASE_PROJECT_ID")?.trim();
  if (!firebaseReady && !isAuthTestMode()) items.push({ level: "warn", code: "firebaseIncomplete" });

  // --- E-sign state ---------------------------------------------------------
  if (!registry) items.push({ level: "info", code: "esignNotSetUp" });
  else if (!registry.enabled) items.push({ level: "info", code: "esignDisabled" });

  // --- Stuck approvals ------------------------------------------------------
  if (stuck > 0) items.push({ level: "warn", code: "claimsStuck", params: { count: stuck, days: 14 } });

  return items;
}

export interface UsageStats {
  users: number;
  enrolledMembers: number;
  receipts: number;
  claimsByStatus: Record<string, number>;
  last7: { claims: number; receipts: number };
  last30: { claims: number; receipts: number };
  ai: {
    total: number;
    success: number;
    error: number;
    byKind: Record<string, number>;
    /** App-time-zone day buckets over the last 30 days (oldest → newest). */
    daily: { date: string; success: number; error: number }[];
  };
  provider: { name: string; model: string; mock: boolean };
}

/** The app-zone days touching [from, to], and the instant each one after the
 *  first begins — lets SQL bucket by local day (DST included) by comparison. */
function daysBetween(from: number, to: number, day: (d: Date) => string) {
  const keyAt = (quarter: number) => day(new Date(quarter * QUARTER_HOUR_MS));
  const last = Math.floor(to / QUARTER_HOUR_MS);
  const lastKey = keyAt(last);
  let lo = Math.floor(from / QUARTER_HOUR_MS);
  const keys = [keyAt(lo)];
  const starts: number[] = [];
  while (keys[keys.length - 1] !== lastKey) {
    // The next day begins within 48h of any instant; bisect to its first quarter.
    let hi = Math.min(last, lo + 192);
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (keyAt(mid) === keys[keys.length - 1]) lo = mid;
      else hi = mid;
    }
    lo = hi;
    keys.push(keyAt(hi));
    starts.push(hi * QUARTER_HOUR_MS);
  }
  return { keys, starts };
}

export async function computeStats(): Promise<UsageStats> {
  return (await loadStats()).stats;
}

/** Health + stats together: the health panel's 24h failure count falls out of
 *  the stats' ExtractionLog pass, so that table is scanned once. */
export async function computeOverview(): Promise<{ health: HealthItem[]; stats: UsageStats }> {
  const { stats, aiErrors24h } = await loadStats();
  return { health: await computeHealth(aiErrors24h), stats };
}

async function loadStats(): Promise<{ stats: UsageStats; aiErrors24h: number }> {
  const timeZone = appTimeZone();
  const day = (d: Date) => zonedDayKey(d, timeZone);
  const now = Date.now();
  // DateTime columns are integer epoch milliseconds; raw queries compare them as such.
  const since30 = now - 30 * DAY_MS;
  const since7 = now - 7 * DAY_MS;
  const days = daysBetween(since30, now, day);
  const dayIndex = Prisma.sql`CASE ${Prisma.join(
    days.starts.map((start, i) => Prisma.sql`WHEN "createdAt" < ${start} THEN ${i}`),
    " "
  )} ELSE ${days.starts.length} END`;

  const [users, enrolledMembers, [receiptCounts], claimGroups, aiGroups] = await Promise.all([
    prisma.user.count(),
    prisma.signerIdentity.count({ where: { status: "attested" } }),
    prisma.$queryRaw<{ total: bigint; last7: bigint | null; last30: bigint | null }[]>`
      SELECT COUNT(*) AS total,
             SUM("createdAt" >= ${since7}) AS last7,
             SUM("createdAt" >= ${since30}) AS last30
      FROM "Receipt"`,
    prisma.$queryRaw<{ status: string; total: bigint; last7: bigint; last30: bigint }[]>`
      SELECT "status",
             COUNT(*) AS total,
             SUM("createdAt" >= ${since7}) AS last7,
             SUM("createdAt" >= ${since30}) AS last30
      FROM "Reimbursement"
      GROUP BY "status"
      ORDER BY "status"`,
    prisma.$queryRaw<{ status: string; kind: string; day: bigint; n: bigint; last24h: bigint }[]>`
      SELECT "status", "kind", ${dayIndex} AS day, COUNT(*) AS n,
             SUM("createdAt" >= ${now - DAY_MS}) AS last24h
      FROM "ExtractionLog"
      WHERE "createdAt" >= ${since30}
      GROUP BY 1, 2, 3`,
  ]);

  const claimsByStatus: Record<string, number> = {};
  let claims7 = 0;
  let claims30 = 0;
  for (const g of claimGroups) {
    claimsByStatus[g.status] = Number(g.total);
    claims7 += Number(g.last7);
    claims30 += Number(g.last30);
  }

  const byKind: Record<string, number> = {};
  const dayMap = new Map<string, { success: number; error: number }>();
  // Seed every day so the chart has no gaps.
  for (let i = 29; i >= 0; i--) dayMap.set(day(new Date(now - i * DAY_MS)), { success: 0, error: 0 });
  let success = 0;
  let error = 0;
  let aiErrors24h = 0;
  for (const g of aiGroups) {
    const n = Number(g.n);
    byKind[g.kind] = (byKind[g.kind] ?? 0) + n;
    const bucket = dayMap.get(days.keys[Number(g.day)]);
    if (g.status === "success") {
      success += n;
      if (bucket) bucket.success += n;
    } else {
      if (g.status === "error") aiErrors24h += Number(g.last24h);
      error += n;
      if (bucket) bucket.error += n;
    }
  }
  const daily = [...dayMap.entries()].map(([date, v]) => ({ date, ...v }));

  const stats: UsageStats = {
    users,
    enrolledMembers,
    receipts: Number(receiptCounts.total),
    claimsByStatus,
    last7: { claims: claims7, receipts: Number(receiptCounts.last7 ?? 0) },
    last30: { claims: claims30, receipts: Number(receiptCounts.last30 ?? 0) },
    ai: { total: success + error, success, error, byKind, daily },
    provider: {
      name: isAiMock() ? "mock" : (configValue("AI_PROVIDER") || "openrouter").toLowerCase(),
      model: isAiMock()
        ? "mock"
        : (configValue("AI_PROVIDER") || "openrouter").toLowerCase() === "google"
          ? configValue("GEMINI_MODEL") || "gemini-3.1-flash-lite"
          : configValue("OPENROUTER_MODEL") || "google/gemini-3.1-flash-lite",
      mock: isAiMock(),
    },
  };
  return { stats, aiErrors24h };
}
