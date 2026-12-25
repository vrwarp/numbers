import { prisma } from "@/lib/prisma";
import { parseMinistryCode } from "@/lib/ministries";
import {
  approverEligibility,
  pickSuggestedApprover,
  type ApproverEligibility,
  type PositionForSuggest,
  type PositionNameSet,
  type SuggestedApprover,
} from "@/lib/positions";

/**
 * Server reads of the Positions catalog (the `Position` / `PositionHolder`
 * tables) and the claim pre-fill resolution. SERVER ONLY (prisma). The pure
 * eligibility rule + selection live in positions.ts so they stay db-free and
 * unit-tested; this module just assembles the data.
 */

/** A holder as the editor renders it: who, their live eligibility, and order. */
export interface PositionHolderRow {
  userId: string;
  name: string;
  role: string;
  eligibility: ApproverEligibility;
  order: number;
}

/** A position with its holders, for the editor and the Budget Categories
 *  "routes to" display. */
export interface PositionRow {
  id: string;
  name: string;
  nameZhHans: string | null;
  nameZhHant: string | null;
  description: string;
  active: boolean;
  sortOrder: number;
  holders: PositionHolderRow[];
}

/** A candidate the editor can assign as a holder — every enrolled/known user,
 *  with the eligibility badge so a plain member is flagged before assignment. */
export interface PositionMember {
  userId: string;
  name: string;
  email: string;
  role: string;
  eligibility: ApproverEligibility;
}

type UserLite = {
  role: string;
  approvalsPaused: boolean;
  signerIdentity: { status: string } | null;
};

function eligibilityOf(u: UserLite): ApproverEligibility {
  return approverEligibility({
    role: u.role,
    attested: u.signerIdentity?.status === "attested",
    approvalsPaused: u.approvalsPaused,
  });
}

/** Every position with holders (any active state), for the editor. Empty until
 *  the treasurer creates positions — the editor offers a one-click "load
 *  defaults" (DEFAULT_POSITION_ENTRIES) from the empty state rather than the
 *  catalog silently materializing them. */
export async function loadPositionsWithHolders(): Promise<PositionRow[]> {
  const positions = await prisma.position.findMany({
    orderBy: { sortOrder: "asc" },
    include: {
      holders: {
        orderBy: { order: "asc" },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              role: true,
              approvalsPaused: true,
              signerIdentity: { select: { status: true } },
            },
          },
        },
      },
    },
  });
  return positions.map((p) => ({
    id: p.id,
    name: p.name,
    nameZhHans: p.nameZhHans,
    nameZhHant: p.nameZhHant,
    description: p.description,
    active: p.active,
    sortOrder: p.sortOrder,
    holders: p.holders.map((h) => ({
      userId: h.userId,
      name: h.user.fullName || h.user.email,
      role: h.user.role,
      eligibility: eligibilityOf(h.user),
      order: h.order,
    })),
  }));
}

/** Positions with holders AND the member directory, for the Positions editor.
 *  Holders are resolved from the directory instead of re-reading the same users
 *  (positions are read first, so a holder missing from it was just deleted). */
export async function loadPositionsAndMembers(): Promise<{
  positions: PositionRow[];
  members: PositionMember[];
}> {
  const rows = await prisma.position.findMany({
    orderBy: { sortOrder: "asc" },
    select: {
      id: true,
      name: true,
      nameZhHans: true,
      nameZhHant: true,
      description: true,
      active: true,
      sortOrder: true,
      holders: { orderBy: { order: "asc" }, select: { userId: true, order: true } },
    },
  });
  const members = await loadPositionMembers();
  const byId = new Map(members.map((m) => [m.userId, m]));
  const positions = rows.map((p) => ({
    ...p,
    holders: p.holders.flatMap(({ userId, order }) => {
      const m = byId.get(userId);
      return m ? [{ userId, name: m.name, role: m.role, eligibility: m.eligibility, order }] : [];
    }),
  }));
  return { positions, members };
}

/** userId → the name set of the first active Position they hold (by catalog
 *  sortOrder). Used to label a member by their custom approval role (Position)
 *  in the approver picker, falling back to the system role when absent. The
 *  full set (not a resolved string) is returned so the client localizes a custom
 *  name in the reader's language. Members with no active position are omitted. */
export async function loadMemberPositionNames(): Promise<Map<string, PositionNameSet>> {
  const positions = await prisma.position.findMany({
    where: { active: true },
    orderBy: { sortOrder: "asc" },
    select: { name: true, nameZhHans: true, nameZhHant: true, holders: { select: { userId: true } } },
  });
  const byUser = new Map<string, PositionNameSet>();
  for (const p of positions) {
    for (const h of p.holders)
      if (!byUser.has(h.userId))
        byUser.set(h.userId, { name: p.name, nameZhHans: p.nameZhHans, nameZhHant: p.nameZhHant });
  }
  return byUser;
}

/** The member directory the holder picker offers, name-sorted. */
export async function loadPositionMembers(): Promise<PositionMember[]> {
  const users = await prisma.user.findMany({
    select: {
      id: true,
      fullName: true,
      email: true,
      role: true,
      approvalsPaused: true,
      signerIdentity: { select: { status: true } },
    },
  });
  return users
    .map((u) => ({
      userId: u.id,
      name: u.fullName || u.email,
      email: u.email,
      role: u.role,
      eligibility: eligibilityOf(u),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The approver to pre-fill on a claim, resolved from its line items' budget
 * categories → default positions → first eligible holder (see
 * pickSuggestedApprover). Returns null — never throws — when nothing routes or
 * the catalog can't be read, so a claim's review screen never depends on it
 * (positions are a convenience, not a gate). Runs on every draft review load, so
 * it reads only the categories this claim uses and the positions they route to,
 * and short-circuits before touching either when nothing can route.
 */
export async function resolveSuggestedApprover(claim: {
  userId: string;
  lineItems: { ministry: string; amountCents: number; isExcluded: boolean }[];
}): Promise<SuggestedApprover | null> {
  try {
    const lineItems = claim.lineItems
      .filter((li) => !li.isExcluded)
      .map((li) => ({ ministry: li.ministry, amountCents: li.amountCents }));
    const codes = new Set<string>();
    for (const li of lineItems) {
      const code = parseMinistryCode(li.ministry);
      if (code) codes.add(code);
    }
    if (codes.size === 0) return null;

    const ministries = await prisma.ministry.findMany({
      where: { active: true, code: { in: [...codes] } },
      select: { code: true, defaultPositionId: true },
    });
    const categoryDefault = new Map(ministries.map((m) => [m.code, m.defaultPositionId]));
    const positionIds = [
      ...new Set([...categoryDefault.values()].filter((v): v is string => !!v)),
    ];
    if (positionIds.length === 0) return null;

    const positions = await prisma.position.findMany({
      where: { id: { in: positionIds }, active: true },
      select: {
        id: true,
        name: true,
        nameZhHans: true,
        nameZhHant: true,
        active: true,
        holders: {
          orderBy: { order: "asc" },
          select: {
            userId: true,
            user: {
              select: {
                role: true,
                approvalsPaused: true,
                signerIdentity: { select: { status: true } },
              },
            },
          },
        },
      },
    });
    const positionMap = new Map<string, PositionForSuggest>(
      positions.map((p) => [
        p.id,
        {
          name: p.name,
          nameZhHans: p.nameZhHans,
          nameZhHant: p.nameZhHant,
          active: p.active,
          holderUserIds: p.holders.map((h) => h.userId),
        },
      ])
    );

    const eligibility = new Map<string, ApproverEligibility>(
      positions.flatMap((p) => p.holders.map((h) => [h.userId, eligibilityOf(h.user)] as const))
    );

    return pickSuggestedApprover({
      lineItems,
      categoryDefault,
      positions: positionMap,
      eligibility,
      ownerUserId: claim.userId,
    });
  } catch {
    return null;
  }
}
