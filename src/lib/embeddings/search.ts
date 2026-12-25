import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { teamPrefetch } from "@/lib/teams-catalog";
import { sha256Hex } from "./content";
import { embeddingSettings, modelConfigOf, type EmbeddingSettingsRow } from "./settings";
import { embedText } from "./provider";
import { normalizeQuery } from "./normalize";
import { queryVector } from "./query-cache";
import { indexEntries, dot, type IndexEntry } from "./index-cache";
import { exactMatchPass, type ExactScope } from "./exact";
import { formatMinistryEvent } from "@/lib/ministries";
import { appTimeZone } from "@/lib/config";
import { zonedYear } from "@/lib/timezone";

/** The search engine behind POST /api/search (docs/SEARCH_DESIGN.md §6). */

export type SearchTypes = ("receipt" | "claim")[];
export type SearchScopeName = "mine" | "all" | "decided" | "team";

export type ReceiptItem = {
  kind: "receipt";
  id: string;
  score?: number;
  merchant: string;
  purchaseDate: string;
  note: string;
  mimeType: string;
  ownerName?: string;
  ownerId: string;
  year: number;
  claims: { id: string; status: string }[];
};
export type ClaimItem = {
  kind: "claim";
  id: string;
  score?: number;
  status: string;
  totalCents: number;
  claimDescription: string;
  ministries: string[];
  ownerName?: string;
  ownerId: string;
  approverUserId: string | null;
  year: number;
  createdAt: string;
};
export type SearchItem = ReceiptItem | ClaimItem;

export type SearchResult = {
  exact: SearchItem[];
  exactTotal: number;
  best: SearchItem | null;
  groups: { year: number; items: SearchItem[] }[];
  indexed: {
    myPendingReceipts: number;
    myPendingClaims: number;
    myNextReadyAt?: string;
    rebuildPending?: number;
  };
  degraded?: "semanticUnavailable";
  nextCursor?: string;
};

const TOP_K = 50;
const BROWSE_PAGE = 20;

const decidedWhere = (userId: string) =>
  ({
    approverUserId: userId,
    status: { in: ["approved", "rejected", "paid"] },
  }) satisfies Prisma.ReimbursementWhereInput;

export async function decidedPrefetch(userId: string, withReceipts = true) {
  const claims = await prisma.reimbursement.findMany({
    where: decidedWhere(userId),
    select: {
      id: true,
      receipts: withReceipts ? { select: { receiptId: true } } : undefined,
    },
  });
  return {
    claimIds: claims.map((c) => c.id),
    receiptIds: [...new Set(claims.flatMap((c) => (c.receipts ?? []).map((r) => r.receiptId)))],
  };
}

/** Per-kind scope constraints re-applied at hydration (§6.1 step 6): `mine`
 *  restricts by owner, decided/team by the prefetched allowed-id sets
 *  (`allowed`), `all` is genuinely unrestricted. An index-cache bug can never
 *  leak a row the DB query itself excludes. */
type ScopeWheres = {
  receipt: Prisma.ReceiptWhereInput;
  claim: Prisma.ReimbursementWhereInput;
};
type AllowedIds = { receipt: Set<string>; claim: Set<string> } | null;

const receiptSelect = (includeOwner: boolean) =>
  ({
    id: true,
    userId: true,
    merchant: true,
    purchaseDate: true,
    note: true,
    mimeType: true,
    createdAt: true,
    user: includeOwner ? { select: { fullName: true, email: true } } : undefined,
    reimbursements: {
      select: { reimbursement: { select: { id: true, status: true } } },
    },
  }) satisfies Prisma.ReceiptSelect;

const claimSelect = (includeOwner: boolean) =>
  ({
    id: true,
    userId: true,
    status: true,
    totalCents: true,
    claimDescription: true,
    approverUserId: true,
    submittedAt: true,
    createdAt: true,
    user: includeOwner ? { select: { fullName: true, email: true } } : undefined,
    lineItems: { where: { isExcluded: false }, select: { ministry: true, event: true } },
  }) satisfies Prisma.ReimbursementSelect;

type ReceiptRow = Prisma.ReceiptGetPayload<{ select: ReturnType<typeof receiptSelect> }>;
type ClaimRow = Prisma.ReimbursementGetPayload<{ select: ReturnType<typeof claimSelect> }>;

function receiptItem(r: ReceiptRow): ReceiptItem {
  return {
    kind: "receipt",
    id: r.id,
    merchant: r.merchant,
    purchaseDate: r.purchaseDate,
    note: r.note,
    mimeType: r.mimeType,
    ownerId: r.userId,
    year: /^(\d{4})-/.test(r.purchaseDate)
      ? Number(r.purchaseDate.slice(0, 4))
      : zonedYear(r.createdAt, appTimeZone()),
    ownerName: r.user?.fullName || r.user?.email || undefined,
    claims: r.reimbursements.map((j) => ({
      id: j.reimbursement.id,
      status: j.reimbursement.status,
    })),
  };
}

function claimItem(c: ClaimRow): ClaimItem {
  return {
    kind: "claim",
    id: c.id,
    status: c.status,
    totalCents: c.totalCents,
    claimDescription: c.claimDescription,
    ministries: [
      ...new Set(
        c.lineItems.map((i) => formatMinistryEvent(i.ministry, i.event)).filter(Boolean)
      ),
    ].slice(0, 3),
    ownerName: c.user?.fullName || c.user?.email,
    ownerId: c.userId,
    approverUserId: c.approverUserId,
    year: zonedYear(c.submittedAt ?? c.createdAt, appTimeZone()),
    createdAt: c.createdAt.toISOString(),
  };
}

async function hydrate(
  receiptIds: string[],
  claimIds: string[],
  scopeWheres: ScopeWheres,
  allowed: AllowedIds,
  includeOwner: boolean
): Promise<Map<string, SearchItem>> {
  if (allowed) {
    receiptIds = receiptIds.filter((id) => allowed.receipt.has(id));
    claimIds = claimIds.filter((id) => allowed.claim.has(id));
  }
  const [receipts, claims] = await Promise.all([
    receiptIds.length
      ? prisma.receipt.findMany({
          where: { AND: [{ id: { in: receiptIds } }, scopeWheres.receipt] },
          select: receiptSelect(includeOwner),
        })
      : [],
    claimIds.length
      ? prisma.reimbursement.findMany({
          where: { AND: [{ id: { in: claimIds } }, scopeWheres.claim] },
          select: claimSelect(includeOwner),
        })
      : [],
  ]);
  const out = new Map<string, SearchItem>();
  for (const r of receipts) out.set(`receipt:${r.id}`, receiptItem(r));
  for (const c of claims) out.set(`claim:${c.id}`, claimItem(c));
  return out;
}

// Browse pages fetch one row past the page: its presence is the "more" signal.
// Ids break timestamp ties so pages never overlap.

async function browseDecided(userId: string, offset: number): Promise<SearchItem[]> {
  const rows = await prisma.reimbursement.findMany({
    where: decidedWhere(userId),
    orderBy: [{ decidedAt: "desc" }, { id: "asc" }],
    skip: offset,
    take: BROWSE_PAGE + 1,
    select: claimSelect(true),
  });
  return rows.map(claimItem);
}

async function browseTeam(userId: string, offset: number): Promise<SearchItem[]> {
  const team = await teamPrefetch(userId);
  if (!team.receiptIds.length) return [];
  // Raw because Prisma can't page an `in` list past its ~1000-parameter chunk
  // size (the engine panics); one JSON parameter has no such limit.
  const page = await prisma.$queryRaw<{ id: string }[]>`
    SELECT r.id FROM Receipt r
    WHERE r.id IN (SELECT value FROM json_each(${JSON.stringify(team.receiptIds)}))
    ORDER BY r.createdAt DESC, r.id ASC
    LIMIT ${BROWSE_PAGE + 1} OFFSET ${offset}`;
  const ids = page.map((r) => r.id);
  const allowed = { receipt: new Set(team.receiptIds), claim: new Set(team.claimIds) };
  const hydrated = await hydrate(ids, [], { receipt: {}, claim: {} }, allowed, true);
  return ids.map((id) => hydrated.get(`receipt:${id}`)).filter((x): x is SearchItem => !!x);
}

/** Items arrive already ranked (score desc / recency for browse); grouping
 *  preserves that order within each year, newest year first. */
function groupByYear(items: SearchItem[]): { year: number; items: SearchItem[] }[] {
  const byYear = new Map<number, SearchItem[]>();
  for (const item of items) {
    const list = byYear.get(item.year) ?? [];
    list.push(item);
    byYear.set(item.year, list);
  }
  return [...byYear.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([year, list]) => ({ year, items: list }));
}

async function pendingCounts(userId: string): Promise<SearchResult["indexed"]> {
  const [mine, rebuild] = await Promise.all([
    prisma.embeddingJob.groupBy({
      by: ["kind"],
      where: { userId, status: { in: ["queued", "running"] } },
      _count: { _all: true },
      _min: { nextAttemptAt: true },
    }),
    prisma.embeddingJob.count({
      where: { priority: 1, status: { in: ["queued", "running"] } },
    }),
  ]);
  const claims = mine.find((g) => g.kind === "claim");
  const myPendingReceipts = mine.find((g) => g.kind === "receipt")?._count._all ?? 0;
  const myPendingClaims = claims?._count._all ?? 0;
  const nextReady = claims?._min.nextAttemptAt;
  return {
    myPendingReceipts,
    myPendingClaims,
    ...(nextReady ? { myNextReadyAt: nextReady.toISOString() } : {}),
    // Aggregate exception (§6.3): coarse, only while a rebuild/backfill runs.
    ...(rebuild > 0 ? { rebuildPending: Math.max(10, Math.round(rebuild / 10) * 10) } : {}),
  };
}

type Scored = { entry: IndexEntry; score: number };

/** Embed the query (cached/shared per normalized text), logging the AI call. */
function embedQuery(
  userId: string,
  query: string,
  normalized: string,
  settings: EmbeddingSettingsRow
): Promise<Float32Array> {
  const lruKey = [settings.model, settings.queryPrefix, normalized].join("␟");
  return queryVector(lruKey, async () => {
    const t0 = Date.now();
    try {
      const qv = await embedText(settings.queryPrefix + query, modelConfigOf(settings));
      await prisma.extractionLog.create({
        data: {
          userId,
          kind: "embedding",
          model: settings.model,
          prompt: "query",
          parsedJson: JSON.stringify({
            dim: qv.length,
            promptSha256: sha256Hex(normalized),
            promptChars: query.length,
          }),
          status: "success",
          durationMs: Date.now() - t0,
        },
      });
      return qv;
    } catch (err) {
      await prisma.extractionLog
        .create({
          data: {
            userId,
            kind: "embedding",
            model: settings.model,
            prompt: "query",
            parsedJson: JSON.stringify({
              promptSha256: sha256Hex(normalized),
              promptChars: query.length,
            }),
            status: "error",
            errorMessage: String(err).slice(0, 500),
            durationMs: Date.now() - t0,
          },
        })
        .catch(() => {});
      throw err;
    }
  });
}

/** The TOP_K best-scoring in-scope entries, score desc (index order on ties). */
async function semanticPass(opts: {
  userId: string;
  query: string;
  normalized: string;
  types: SearchTypes;
  scope: SearchScopeName;
  allowed: AllowedIds;
  settings: EmbeddingSettingsRow;
}): Promise<Scored[]> {
  const { userId, types, scope, allowed, settings } = opts;
  // A cold index loads alongside the embed; re-asking afterwards is free when
  // fresh and picks up anything the worker changed meanwhile.
  const [qv] = await Promise.all([
    embedQuery(userId, opts.query, opts.normalized, settings),
    indexEntries(settings.model),
  ]);
  const entries = await indexEntries(settings.model);
  const minScore = settings.minScoreMilli / 1000;
  const top: Scored[] = [];
  for (const entry of entries) {
    if (!types.includes(entry.kind)) continue;
    // Tenant scoping is a PRE-filter, never post (§6.1 step 4).
    if (scope === "mine" && entry.userId !== userId) continue;
    if (allowed && !allowed[entry.kind].has(entry.targetId)) continue;
    const score = dot(qv, entry.vector);
    if (!(score >= minScore)) continue;
    if (top.length === TOP_K && score <= top[TOP_K - 1].score) continue;
    let at = top.length;
    while (at > 0 && top[at - 1].score < score) at--;
    top.splice(at, 0, { entry, score });
    if (top.length > TOP_K) top.pop();
  }
  return top;
}

export async function runSearch(opts: {
  userId: string;
  isRoleHolder: boolean;
  query: string;
  types: SearchTypes;
  scope: SearchScopeName;
  cursor?: string;
  adminScores?: boolean;
}): Promise<SearchResult> {
  const { userId, query, types, scope } = opts;
  const settings = await embeddingSettings();
  if (!settings) throw new Error("search unconfigured"); // route 404s before this

  const normalized = normalizeQuery(query);

  // Browse mode: decided scope + empty query = the decided set newest-first;
  // team scope + empty query = the team's receipts newest-first ("list all the
  // receipts under my teams' budgets"). Claims join the latter only on an
  // actual query — the browse list keeps the receipt as the spine.
  if ((scope === "decided" || scope === "team") && !normalized) {
    const offset = Number(opts.cursor ?? 0) || 0;
    const [items, indexed] = await Promise.all([
      scope === "decided" ? browseDecided(userId, offset) : browseTeam(userId, offset),
      pendingCounts(userId),
    ]);
    return {
      exact: [],
      exactTotal: 0,
      best: null,
      groups: groupByYear(items.slice(0, BROWSE_PAGE)),
      indexed,
      ...(items.length > BROWSE_PAGE ? { nextCursor: String(offset + BROWSE_PAGE) } : {}),
    };
  }

  const decided =
    scope === "decided" ? await decidedPrefetch(userId, types.includes("receipt")) : null;
  // Team scope (§6.3 team amendment): allowed-id sets from live membership —
  // receipts whose own line item carries a team code on a non-draft claim,
  // plus the containing claims.
  const team = scope === "team" ? await teamPrefetch(userId) : null;
  const scopeWheres: ScopeWheres =
    scope === "mine" ? { receipt: { userId }, claim: { userId } } : { receipt: {}, claim: {} };
  const grant = decided ?? team;
  const allowed: AllowedIds = grant
    ? { receipt: new Set(grant.receiptIds), claim: new Set(grant.claimIds) }
    : null;
  const includeOwner = scope !== "mine";

  const exactScope: ExactScope =
    scope === "mine"
      ? { kind: "mine", userId }
      : scope === "decided"
        ? { kind: "decided", ...decided! }
        : scope === "team"
          ? { kind: "team", ...team! }
          : { kind: "all" };

  // The exact pass and the pending counts don't depend on the vector, so they
  // run while the (~500 ms) query embed is on the wire.
  const [exactRaw, semanticHits, indexed] = await Promise.all([
    exactMatchPass(query, exactScope, types),
    // Degraded (exact-only) when the embed call fails.
    semanticPass({ userId, query, normalized, types, scope, allowed, settings }).catch(() => null),
    pendingCounts(userId),
  ]);
  const degraded = !semanticHits;
  const scored = semanticHits ?? [];

  // Dedupe semantic hits already present in exact.
  const exactKeys = new Set([
    ...exactRaw.receiptIds.map((id) => `receipt:${id}`),
    ...exactRaw.claimIds.map((id) => `claim:${id}`),
  ]);
  const semantic = scored.filter(
    (s) => !exactKeys.has(`${s.entry.kind}:${s.entry.targetId}`)
  );

  const hydrated = await hydrate(
    [...exactRaw.receiptIds, ...semantic.filter((s) => s.entry.kind === "receipt").map((s) => s.entry.targetId)],
    [...exactRaw.claimIds, ...semantic.filter((s) => s.entry.kind === "claim").map((s) => s.entry.targetId)],
    scopeWheres,
    allowed,
    includeOwner
  );

  const exactItems = [...exactRaw.receiptIds.map((id) => `receipt:${id}`), ...exactRaw.claimIds.map((id) => `claim:${id}`)]
    .map((k) => hydrated.get(k))
    .filter((x): x is SearchItem => !!x);

  const semanticItems = semantic
    .map((s) => {
      const item = hydrated.get(`${s.entry.kind}:${s.entry.targetId}`);
      if (!item) return null; // hydration re-applied scope: index bug can't leak
      return { ...item, ...(opts.adminScores ? { score: s.score } : {}) };
    })
    .filter((x): x is SearchItem => !!x);

  // Pin the top hit ONLY when exact is empty (§6.1 step 5).
  let best: SearchItem | null = null;
  let grouped = semanticItems;
  if (!exactItems.length && semanticItems.length) {
    best = semanticItems[0];
    grouped = semanticItems.slice(1);
  }

  const groups = groupByYear(grouped);

  return {
    exact: exactItems,
    exactTotal: exactItems.length,
    best,
    groups,
    indexed,
    ...(degraded ? { degraded: "semanticUnavailable" as const } : {}),
  };
}
