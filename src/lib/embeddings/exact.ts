import { prisma } from "@/lib/prisma";
import { queryTerms, escapeLike, parseQueryMoneyCents } from "./normalize";

/**
 * The exact-match pass (docs/SEARCH_DESIGN.md §6.2): tokenized AND over
 * merchant/note/originalName/description/claimDescription plus cents equality
 * for money-like terms. Raw LIKE ? ESCAPE '\' because Prisma `contains` on
 * SQLite doesn't escape wildcards. LIKE already folds ASCII case on both sides
 * (all LOWER() would fold), so columns are matched bare, not copied per term.
 * A scoped table scan — fine at church scale. No provider dependency, so it
 * doubles as the degraded mode when the embed call fails.
 */

export type ExactScope =
  | { kind: "mine"; userId: string }
  | { kind: "all" }
  // decided/team: pre-fetched allowed-id sets (docs/SEARCH_DESIGN.md §6.3).
  | { kind: "decided"; claimIds: string[]; receiptIds: string[] }
  | { kind: "team"; claimIds: string[]; receiptIds: string[] };

export type ExactMatches = { receiptIds: string[]; claimIds: string[] };

const CAP = 20; // API cap; UI shows 3 + "Show all N"

export async function exactMatchPass(
  rawQuery: string,
  scope: ExactScope,
  types: ("receipt" | "claim")[]
): Promise<ExactMatches> {
  const terms = queryTerms(rawQuery);
  if (!terms.length) return { receiptIds: [], claimIds: [] };

  const [receiptIds, claimIds] = await Promise.all([
    types.includes("receipt") ? exactReceipts(terms, scope) : [],
    types.includes("claim") ? exactClaims(terms, scope) : [],
  ]);
  return { receiptIds, claimIds };
}

/** The scope pre-filter as SQL; null = nothing is in scope. Allowed-id sets
 *  travel as ONE JSON parameter, so the statement text stays constant (and
 *  clear of SQLite's bound-variable limit) however many ids are granted. */
function scopeFilter(
  scope: ExactScope,
  alias: "r" | "c"
): { sql: string; params: string[] } | null {
  if (scope.kind === "all") return { sql: "", params: [] };
  if (scope.kind === "mine") return { sql: ` AND ${alias}.userId = ?`, params: [scope.userId] };
  const ids = alias === "r" ? scope.receiptIds : scope.claimIds;
  if (!ids.length) return null;
  return {
    sql: ` AND ${alias}.id IN (SELECT value FROM json_each(?))`,
    params: [JSON.stringify(ids)],
  };
}

async function exactReceipts(terms: string[], scope: ExactScope): Promise<string[]> {
  const filter = scopeFilter(scope, "r");
  if (!filter) return [];
  const conds: string[] = [];
  const params: (string | number)[] = [];
  const amounts: number[] = [];
  for (const term of terms) {
    const like = `%${escapeLike(term)}%`;
    const cents = parseQueryMoneyCents(term);
    const money = cents !== null ? " OR r.extractedTotalCents = ? OR li.amountCents = ?" : "";
    conds.push(
      `(r.merchant LIKE ? ESCAPE '\\' OR r.note LIKE ? ESCAPE '\\' OR r.originalName LIKE ? ESCAPE '\\'${money})`
    );
    params.push(like, like, like);
    if (cents !== null) {
      params.push(cents, cents);
      amounts.push(cents);
    }
  }
  // A line item can only match a receipt through its amount: no money term
  // means no join, and otherwise only rows with a queried amount matter.
  const join = amounts.length
    ? `LEFT JOIN LineItem li ON li.receiptId = r.id AND li.amountCents IN (${amounts.map(() => "?").join(",")})`
    : "";
  const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
    `SELECT ${join ? "DISTINCT " : ""}r.id, r.createdAt FROM Receipt r ${join}
     WHERE ${conds.join(" AND ")}${filter.sql}
     ORDER BY r.createdAt DESC LIMIT ${CAP}`,
    ...amounts,
    ...params,
    ...filter.params
  );
  return rows.map((r) => r.id);
}

async function exactClaims(terms: string[], scope: ExactScope): Promise<string[]> {
  const filter = scopeFilter(scope, "c");
  if (!filter) return [];
  // All terms must match on the claim alone, or on the claim plus ONE of its
  // line items (the terms never spread across several rows).
  const claimConds: string[] = [];
  const claimParams: (string | number)[] = [];
  const rowConds: string[] = [];
  const rowParams: (string | number)[] = [];
  for (const term of terms) {
    const like = `%${escapeLike(term)}%`;
    const cents = parseQueryMoneyCents(term);
    const own = `c.claimDescription LIKE ? ESCAPE '\\'${cents !== null ? " OR c.totalCents = ?" : ""}`;
    const row = `li.description LIKE ? ESCAPE '\\'${cents !== null ? " OR li.amountCents = ?" : ""}`;
    const values = cents !== null ? [like, cents] : [like];
    claimConds.push(`(${own})`);
    claimParams.push(...values);
    rowConds.push(`(${own} OR ${row})`);
    rowParams.push(...values, ...values);
  }
  const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
    `SELECT c.id, c.createdAt FROM Reimbursement c
     WHERE ((${claimConds.join(" AND ")}) OR EXISTS (
       SELECT 1 FROM LineItem li
       WHERE li.reimbursementId = c.id AND ${rowConds.join(" AND ")}
     ))${filter.sql}
     ORDER BY c.createdAt DESC LIMIT ${CAP}`,
    ...claimParams,
    ...rowParams,
    ...filter.params
  );
  return rows.map((r) => r.id);
}
