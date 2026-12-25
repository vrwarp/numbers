import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { handleApi, requireUserId, ApiError } from "@/lib/api";
import { prisma } from "@/lib/prisma";
import { requireMinistryEditor } from "@/lib/ministries-guard";
import { loadAllMinistryRows } from "@/lib/ministries-catalog";
import {
  isValidMinistryCode,
  RESERVED_UNCATEGORIZED_CODE,
  composeMinistry,
  ministryGroupsFromEntries,
} from "@/lib/ministries";

export const runtime = "nodejs";

/**
 * The church-wide budget-category catalog (docs/agent/ARCHITECTURE.md).
 *
 *   GET             active catalog for the "Ministry / Fund" pickers — any
 *                   signed-in user. `?scope=all` returns every row (active +
 *                   archived) for the treasurer's editor and is editor-gated.
 *   PUT             replace the catalog — treasurer/admin only, audited. The
 *                   composed "<code> <name>" a pick stores on a line item never
 *                   changes here, so history is never rewritten.
 */

const RowSchema = z.object({
  id: z.string().optional(),
  code: z.string().trim(),
  name: z.string().trim().min(1).max(100),
  group: z.string().trim().max(100).default(""),
  description: z.string().trim().max(500).default(""),
  active: z.boolean().default(true),
  // Optional default-approver Position (custom approval role). "" / null = none.
  defaultPositionId: z.string().nullish(),
});
// knownIds: same stale-editor guard as /api/teams — never archive a category
// this client never loaded (a concurrent editor may have just added it).
const PutSchema = z.object({
  ministries: z.array(RowSchema).max(500),
  knownIds: z.array(z.string()).max(1000).optional(),
});

export async function GET(req: Request) {
  return handleApi(async () => {
    if (new URL(req.url).searchParams.get("scope") === "all") {
      await requireMinistryEditor();
      return NextResponse.json({ rows: await loadAllMinistryRows() });
    }
    await requireUserId();
    // One catalog read; active entries and grouped options derive from it
    // (each loader would otherwise run its own findMany over the same table).
    const allRows = await loadAllMinistryRows();
    const entries = allRows.filter((r) => r.active).map(({ id: _id, defaultPositionId: _p, ...e }) => e);
    const groups = ministryGroupsFromEntries(entries);
    // Retired (archived) composed values: consumers keep rendering a stored
    // value with its code chip and group context instead of demoting it to a
    // free-text "Other…" the moment its category is archived. Names only —
    // nothing sensitive — and they are NOT offered for new picks.
    const active = new Set(entries.map((e) => composeMinistry(e.code, e.name)));
    const retired = allRows
      .filter((r) => !r.active)
      .map((r) => composeMinistry(r.code, r.name))
      .filter((v) => !active.has(v));
    return NextResponse.json({ groups, entries, retired });
  });
}

export async function PUT(req: Request) {
  return handleApi(async () => {
    const userId = await requireMinistryEditor();
    const parsed = PutSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) throw new ApiError(400, "Invalid ministries payload", "ministry.invalid");
    const rows = parsed.data.ministries;

    // Codes are 3 digits and never the reserved 999; no two ACTIVE rows may
    // share a code (an archived row may keep an old code so history matches).
    const activeCodes = new Set<string>();
    for (const r of rows) {
      if (!isValidMinistryCode(r.code)) {
        throw new ApiError(
          400,
          `Account code must be 3 digits and not ${RESERVED_UNCATEGORIZED_CODE}: "${r.code}"`,
          "ministry.codeFormat",
          { code: r.code }
        );
      }
      if (r.active) {
        if (activeCodes.has(r.code)) {
          throw new ApiError(400, `Duplicate active code: ${r.code}`, "ministry.codeDuplicate", {
            code: r.code,
          });
        }
        activeCodes.add(r.code);
      }
    }

    // Order by (group first-seen, then code) and stamp sortOrder — the list
    // sorts itself, so the editor needs no manual reorder control.
    const groupOrder: string[] = [];
    for (const r of rows) if (!groupOrder.includes(r.group)) groupOrder.push(r.group);
    const ordered = [...rows].sort((a, b) => {
      const g = groupOrder.indexOf(a.group) - groupOrder.indexOf(b.group);
      return g !== 0 ? g : a.code.localeCompare(b.code);
    });

    const existing = await prisma.ministry.findMany({
      select: {
        id: true,
        code: true,
        name: true,
        group: true,
        description: true,
        active: true,
        sortOrder: true,
        defaultPositionId: true,
      },
    });
    const existingById = new Map(existing.map((e) => [e.id, e]));
    const keptIds = new Set(
      ordered.filter((r) => r.id && existingById.has(r.id)).map((r) => r.id as string)
    );

    // The editor always sends the whole chart of accounts, so rows that already
    // match are skipped instead of rewriting every category on each save.
    const writes: Prisma.PrismaPromise<unknown>[] = ordered.flatMap((r, i) => {
      const data = {
        code: r.code,
        name: r.name,
        group: r.group,
        description: r.description,
        active: r.active,
        sortOrder: i,
        defaultPositionId: r.defaultPositionId || null,
      };
      const current = r.id ? existingById.get(r.id) : undefined;
      if (!current) return [prisma.ministry.create({ data })];
      const same = (Object.keys(data) as (keyof typeof data)[]).every((k) => current[k] === data[k]);
      return same ? [] : [prisma.ministry.update({ where: { id: current.id }, data })];
    });

    // Rows the payload dropped entirely are archived, never hard-deleted, so a
    // historical composed value keeps a catalog match. The editor archives via
    // the toggle rather than dropping, so this is a safety net.
    const seen = parsed.data.knownIds ? new Set(parsed.data.knownIds) : null;
    const dropped = existing
      .filter((e) => !keptIds.has(e.id) && (!seen || seen.has(e.id)))
      .map((e) => e.id);
    if (dropped.length) {
      writes.push(
        prisma.ministry.updateMany({ where: { id: { in: dropped } }, data: { active: false } })
      );
    }
    writes.push(
      prisma.auditEvent.create({
        data: { userId, action: "admin-ministries", detail: JSON.stringify({ count: ordered.length }) },
      })
    );
    await prisma.$transaction(writes);
    return NextResponse.json({ rows: await loadAllMinistryRows() });
  });
}
