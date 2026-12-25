import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireUserId, handleApi, ApiError } from "@/lib/api";
import { searchCapabilitiesFor } from "@/lib/roles";
import { embeddingEnabled } from "@/lib/embeddings/settings";
import { runSearch } from "@/lib/embeddings/search";
import { recordSearchHistory } from "@/lib/embeddings/history";

export const runtime = "nodejs";

const BodySchema = z.object({
  query: z.string().max(300).default(""),
  types: z.array(z.enum(["receipt", "claim"])).min(1).max(2).optional(),
  scope: z.enum(["mine", "all", "decided", "team"]).optional(),
  cursor: z.string().max(20).optional(),
});

/**
 * Semantic + exact search (docs/SEARCH_DESIGN.md §6.1). POST because queries
 * are user content and must not land in access logs. Cross-tenant scopes are
 * gated by the verified role mirror AND the A10 duty pauses (§6.3): a
 * role-holder who has paused the relevant duty gets the standard member 404 on
 * that scope (indistinguishable from not-found, hard invariant 2).
 */
export async function POST(req: NextRequest) {
  return handleApi(async () => {
    const userId = await requireUserId();
    if (!(await embeddingEnabled())) throw new ApiError(404, "Not found", "notFound");
    const parsed = BodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "Invalid search request", "searchInvalid");

    // Omitted scope means "mine" for EVERYONE — role-holders reach the
    // cross-tenant scopes only by asking explicitly.
    const scope = parsed.data.scope ?? "mine";
    // Your own items need no grant; only a wider scope reads the capabilities.
    const caps = scope === "mine" ? null : await searchCapabilitiesFor(userId);
    if (scope === "all" && !caps?.canAll) throw new ApiError(404, "Not found", "notFound");
    if (scope === "decided" && !caps?.canDecided) throw new ApiError(404, "Not found", "notFound");
    // Team scope (§6.3 team amendment): membership-derived, standard 404 when
    // the caller holds no team read grant.
    if (scope === "team" && !caps?.canTeam) throw new ApiError(404, "Not found", "notFound");
    // decided/team browse their sets on an empty query; other scopes need one.
    if (!parsed.data.query.trim() && scope !== "decided" && scope !== "team") {
      throw new ApiError(400, "Empty query", "searchEmptyQuery");
    }

    const result = await runSearch({
      userId,
      isRoleHolder: !!caps?.canAll,
      query: parsed.data.query,
      types: parsed.data.types ?? ["receipt", "claim"],
      scope,
      cursor: parsed.data.cursor,
    });
    // Remember the query for the cross-device "Recent searches" dropdown. Only
    // first-page runs (no cursor) so "Show more" pagination doesn't re-record;
    // best-effort and never blocks the response.
    if (!parsed.data.cursor) void recordSearchHistory(userId, parsed.data.query);
    return NextResponse.json(result);
  });
}
