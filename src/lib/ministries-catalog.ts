import { prisma } from "@/lib/prisma";
import {
  DEFAULT_MINISTRY_ENTRIES,
  composeMinistry,
  ministryGroupsFromEntries,
  type MinistryEntry,
} from "@/lib/ministries";

/**
 * Reads of the church-wide budget-category catalog (the `Ministry` table).
 * While the table is EMPTY every loader falls back to the built-in defaults,
 * so a fresh deployment behaves exactly like the old hard-coded list and the
 * treasurer's editor opens pre-filled with today's chart of accounts. Once a
 * single row exists the table is authoritative. SERVER ONLY (prisma).
 */

/** A catalog entry with its DB id (null for a built-in default entry) and its
 *  optional default-approver Position (null for a built-in default entry). */
export type MinistryRow = MinistryEntry & { id: string | null; defaultPositionId: string | null };

const ENTRY_SELECT = {
  code: true,
  name: true,
  group: true,
  description: true,
  active: true,
  sortOrder: true,
} as const;

type DbRow = {
  code: string;
  name: string;
  group: string;
  description: string;
  active: boolean;
  sortOrder: number;
};

function toEntry(r: DbRow): MinistryEntry {
  return {
    code: r.code,
    name: r.name,
    group: r.group,
    description: r.description,
    active: r.active,
    sortOrder: r.sortOrder,
  };
}

/** Every catalog row (active + archived), for the treasurer's editor. */
export async function loadAllMinistryRows(): Promise<MinistryRow[]> {
  const rows = await prisma.ministry.findMany({
    orderBy: { sortOrder: "asc" },
    select: { id: true, defaultPositionId: true, ...ENTRY_SELECT },
  });
  if (rows.length === 0)
    return DEFAULT_MINISTRY_ENTRIES.map((e) => ({ id: null, defaultPositionId: null, ...e }));
  return rows.map((r) => ({ id: r.id, defaultPositionId: r.defaultPositionId, ...toEntry(r) }));
}

/** Active entries in display order — the dropdown + AI-suggest source. A
 *  non-empty but all-archived table returns [] (no default resurrection).
 *  Degrades to the defaults when the table can't be read at all — the same
 *  contract as loadChurchContext(): the picker/suggest paths must work with
 *  no database (the unit suite runs db-less), and a briefly unreadable
 *  catalog should behave like the built-in list, not break review. */
export async function loadActiveMinistryEntries(): Promise<MinistryEntry[]> {
  let rows;
  try {
    rows = await prisma.ministry.findMany({ orderBy: { sortOrder: "asc" }, select: ENTRY_SELECT });
  } catch {
    return DEFAULT_MINISTRY_ENTRIES.filter((e) => e.active);
  }
  if (rows.length === 0) return DEFAULT_MINISTRY_ENTRIES.filter((e) => e.active);
  return rows.filter((r) => r.active).map(toEntry);
}

/** Active categories as grouped dropdown options ({label, options}). */
export async function loadActiveMinistryGroups(): Promise<{ label: string; options: string[] }[]> {
  return ministryGroupsFromEntries(await loadActiveMinistryEntries());
}

/** Active categories as the AI-suggestion prompt needs them: the composed
 *  value the model must copy verbatim (also the validation set — an answer is
 *  only accepted if it matches one), plus the treasurer's optional guidance
 *  description (the configurable per-category note, which helps the model
 *  disambiguate look-alike categories). */
export async function loadActiveMinistryOptions(): Promise<{ value: string; description: string }[]> {
  return (await loadActiveMinistryEntries()).map((e) => ({
    value: composeMinistry(e.code, e.name),
    description: e.description,
  }));
}
