/**
 * Server-side e-sign pipeline (docs/ESIGN_DESIGN.md §5.5) — SERVER ONLY.
 *
 * The numbers server has NO Firestore access (keyless firebase-admin), so
 * everything it knows about ledgers arrives as client-reported raw event
 * docs. This module is the gate: it decrypts envelopes with the relayed
 * ledger keys, checks ECDSA signatures, and re-runs the SAME isomorphic
 * reducers the browser uses — mirrors (SignerIdentity, User.role, claim
 * status, SignatureRecord) are written only from events that verify.
 * Residual gap by design: omission (nobody reports an event) — filled by any
 * participant's reconciling view.
 */

import { prisma } from "@/lib/prisma";
import { ApiError } from "@/lib/api";
import { openLedger } from "./envelope";
import { replayRoster, type RosterTimeline } from "./roster";
import { evaluateClaimLedger, type ClaimEvaluation } from "./validity";
import type { ClaimAction, EsignRole, RawLedgerEventDoc, RosterAction, VerifiedEvent } from "./types";
import { ROLE_RANK } from "./types";

export interface RegistryRow {
  id: string;
  rosterLedgerId: string;
  rosterLedgerKey: string;
  rootPublicKey: string;
  rootUserId: string;
  consentVersion: string;
  enabled: boolean;
  scope: string; // "allowlist" | "everyone" (A8)
}

// The registry row is read on nearly every authenticated request (badges,
// approvals, finance, certificates) but written only from the admin setup/
// switch route. A short-TTL process cache absorbs that read amplification;
// the admin route invalidates on write so a switch flip is visible at once
// in-process (other processes converge within the TTL).
let registryCache: { row: RegistryRow | null; at: number } | null = null;
const REGISTRY_TTL_MS = 5_000;

export function invalidateRegistryCache() {
  registryCache = null;
}

export async function getRegistry(): Promise<RegistryRow | null> {
  if (registryCache && Date.now() - registryCache.at < REGISTRY_TTL_MS) return registryCache.row;
  const row = await prisma.esignRegistry.findFirst();
  registryCache = { row, at: Date.now() };
  return row;
}

/** Registry exists — enough for VERIFICATION surfaces (/v, packet,
 *  certificate), which stay available even while the system is switched
 *  off: retention never turns off. */
export async function requireRegistry(): Promise<RegistryRow> {
  const registry = await getRegistry();
  if (!registry) throw new ApiError(404, "E-sign is not set up yet");
  return registry;
}

/** Registry exists AND the admin's master switch is on — required by every
 *  ceremony, queue, and enrollment route (docs/ESIGN_DESIGN.md A5). */
export async function requireEnabledRegistry(): Promise<RegistryRow> {
  const registry = await requireRegistry();
  if (!registry.enabled) {
    throw new ApiError(409, "Electronic signing is turned off", "esign.switchedOff");
  }
  return registry;
}

/** Whether this user clears the A8 rollout scope (admins always do —
 *  they operate the switch and the allowlist). */
export function esignAccessAllowed(
  registry: RegistryRow,
  user: { role: string; esignAllowed: boolean }
): boolean {
  return registry.scope !== "allowlist" || user.role === "admin" || user.esignAllowed;
}

/**
 * Per-member gate under the master switch (A8): with scope "allowlist" only
 * allowlisted members may enroll or run ceremonies/queues. Like A5 this gates
 * the APP's surfaces only — roster validity is cryptographic and unaffected;
 * signatures collected while allowed stay valid forever, and verification
 * surfaces never check it. A caller that already read this user's row in the
 * SAME request passes it as `loaded` (null = no such user) to skip the re-read.
 */
export async function requireEsignAccess(
  userId: string,
  loaded?: { role: string; esignAllowed: boolean } | null
): Promise<RegistryRow> {
  const registry = await requireEnabledRegistry();
  if (registry.scope === "allowlist") {
    const user =
      loaded !== undefined
        ? loaded
        : await prisma.user.findUnique({
            where: { id: userId },
            select: { role: true, esignAllowed: true },
          });
    if (!user || !esignAccessAllowed(registry, user)) {
      throw new ApiError(
        409,
        "Electronic signing is not enabled for your account",
        "esign.notAllowed"
      );
    }
  }
  return registry;
}

const RAW_DOC_LIMIT = 500;

function checkRawDocs(docs: unknown): RawLedgerEventDoc[] {
  if (!Array.isArray(docs) || docs.length === 0 || docs.length > RAW_DOC_LIMIT) {
    throw new ApiError(400, "Bad event report");
  }
  return docs.map((d) => {
    const doc = d as Partial<RawLedgerEventDoc>;
    if (
      typeof doc.eventId !== "string" ||
      !/^[A-Za-z0-9_-]{8,80}$/.test(doc.eventId) ||
      typeof doc.createdAtMs !== "number" ||
      // Reject NaN/Infinity: they pass `typeof === "number"` but later
      // BigInt(Math.round(NaN)) throws a RangeError → unhandled 500 for every
      // route that mirrors this doc. A negative timestamp is nonsense too.
      !Number.isFinite(doc.createdAtMs) ||
      doc.createdAtMs < 0 ||
      typeof doc.encryptedData !== "string" ||
      typeof doc.iv !== "string" ||
      doc.iv.length > 100 ||
      doc.encryptedData.length > 200_000
    ) {
      throw new ApiError(400, "Bad event doc");
    }
    return doc as RawLedgerEventDoc;
  });
}

interface MirrorRow {
  ledgerId: string;
  eventId: string;
  createdAtMs: bigint;
  encryptedData: string;
  iv: string;
}

/**
 * Create the mirror rows a ledger lacks (create-once per (ledgerId, eventId);
 * the first of two rows sharing an eventId wins). Reports re-offer the whole
 * ledger, so nearly every row already exists: read the known ids once instead
 * of provoking a unique violation per row. Any failure other than "already
 * there" goes to `onError` — a silently dropped event is a silently wrong
 * mirror.
 */
export async function createMissingMirrorRows(
  ledgerId: string,
  rows: MirrorRow[],
  onError: (row: MirrorRow, err: unknown) => void
): Promise<void> {
  const missing = new Map<string, MirrorRow>();
  for (const row of rows) if (!missing.has(row.eventId)) missing.set(row.eventId, row);
  if (missing.size > 1) {
    const known = await prisma.ledgerEventMirror.findMany({
      where: { ledgerId, eventId: { in: [...missing.keys()] } },
      select: { eventId: true },
    });
    for (const { eventId } of known) missing.delete(eventId);
  }
  if (missing.size > 1) {
    try {
      await prisma.ledgerEventMirror.createMany({ data: [...missing.values()] });
      return;
    } catch {
      // A concurrent report may have landed some of these: settle row by row.
    }
  }
  for (const row of missing.values()) {
    try {
      await prisma.ledgerEventMirror.create({ data: row, select: { id: true } });
    } catch (err) {
      // Duplicate report (same ledgerId+eventId) is idempotent success.
      if ((err as { code?: string })?.code !== "P2002") onError(row, err);
    }
  }
}

/** Append raw docs to the mirror (create-once per (ledgerId, eventId)). */
async function mirrorRawDocs(ledgerId: string, docs: RawLedgerEventDoc[]): Promise<void> {
  await createMissingMirrorRows(
    ledgerId,
    docs.map((doc) => ({
      ledgerId,
      eventId: doc.eventId,
      // Firestore reports live with nanosecond precision → fractional ms;
      // BigInt() throws on fractions, so round. (Found by the emulator
      // e2e — the SQLite mock only ever produced integer timestamps.)
      createdAtMs: BigInt(Math.round(doc.createdAtMs)),
      encryptedData: doc.encryptedData,
      iv: doc.iv,
    })),
    (_row, err) => {
      throw err;
    }
  );
}

export async function mirroredRawDocs(ledgerId: string): Promise<RawLedgerEventDoc[]> {
  const rows = await prisma.ledgerEventMirror.findMany({
    where: { ledgerId },
    orderBy: [{ createdAtMs: "asc" }, { eventId: "asc" }],
    select: { eventId: true, createdAtMs: true, encryptedData: true, iv: true },
  });
  return rows.map((r) => ({
    eventId: r.eventId,
    createdAtMs: Number(r.createdAtMs),
    encryptedData: r.encryptedData,
    iv: r.iv,
  }));
}

/** Stamp the decrypted action kind onto mirror rows once verified. */
async function stampKinds(ledgerId: string, events: VerifiedEvent[]): Promise<void> {
  try {
    // Rows are stamped once, so on a repeat report almost none are left to do.
    const unstamped =
      events.length > 1
        ? new Set(
            (
              await prisma.ledgerEventMirror.findMany({
                where: { ledgerId, kind: "" },
                select: { eventId: true },
              })
            ).map((r) => r.eventId)
          )
        : null;
    const idsByKind = new Map<string, string[]>();
    for (const e of events) {
      if (unstamped && !unstamped.has(e.eventId)) continue;
      const kind = (e.action as { t?: string }).t ?? "?";
      idsByKind.set(kind, [...(idsByKind.get(kind) ?? []), e.eventId]);
    }
    for (const [kind, eventIds] of idsByKind) {
      await prisma.ledgerEventMirror.updateMany({
        where: { ledgerId, eventId: { in: eventIds }, kind: "" },
        data: { kind, verifiedAt: new Date() },
      });
    }
  } catch {
    // Diagnostic labels only — never fail a report over them.
  }
}

// --- Roster --------------------------------------------------------------------

export async function rosterTimeline(registry: RegistryRow): Promise<RosterTimeline> {
  const docs = await mirroredRawDocs(registry.rosterLedgerId);
  const { events } = await openLedger(registry.rosterLedgerKey, docs);
  const roster = replayRoster(registry.rosterLedgerId, events as VerifiedEvent<RosterAction>[]);
  if (roster.root.publicKey !== registry.rootPublicKey) {
    throw new ApiError(409, "Roster genesis does not match the registered root key");
  }
  return roster;
}

/**
 * Accept reported roster events, verify, and resync the SignerIdentity /
 * User.role mirrors from the full replay. Returns the replay for the caller.
 */
export async function reportRosterEvents(
  registry: RegistryRow,
  rawDocs: unknown
): Promise<RosterTimeline> {
  const docs = checkRawDocs(rawDocs);
  await mirrorRawDocs(registry.rosterLedgerId, docs);
  const allDocs = await mirroredRawDocs(registry.rosterLedgerId);
  const { events } = await openLedger(registry.rosterLedgerKey, allDocs);
  await stampKinds(registry.rosterLedgerId, events);
  const roster = replayRoster(registry.rosterLedgerId, events as VerifiedEvent<RosterAction>[]);
  if (roster.root.publicKey !== registry.rootPublicKey) {
    throw new ApiError(409, "Roster genesis does not match the registered root key");
  }
  await syncRosterMirrors(roster);
  return roster;
}

async function syncRosterMirrors(roster: RosterTimeline): Promise<void> {
  const now = Date.now();
  // Never select signatureImage here: it is up to 150 KB per member.
  const identities = await prisma.signerIdentity.findMany({
    select: {
      id: true,
      userId: true,
      publicKey: true,
      status: true,
      attestedAt: true,
      user: { select: { role: true } },
    },
  });
  for (const identity of identities) {
    // Judge the identity row by its DECLARED key, never by uid alone: a
    // member mid-re-enrollment (start-over) has already declared a NEW
    // pending key while the roster still attests their OLD one — a
    // uid-keyed sync would clobber the re-enrollment back to the old key
    // (found by the emulator e2e; supersession retires the old key only
    // once the new one is vouched, §4.5/A7).
    const entries = roster.members.filter((m) => m.publicKey === identity.publicKey);
    const active = entries.find(
      (m) => m.revokedAtMs === undefined || m.revokedAtMs > now
    );
    if (active) {
      const attestedAt = new Date(active.attestedAtMs);
      if (
        identity.status !== "attested" ||
        identity.attestedAt?.getTime() !== attestedAt.getTime()
      ) {
        await prisma.signerIdentity.update({
          where: { id: identity.id },
          data: { status: "attested", attestedAt },
          select: { id: true },
        });
      }
    } else if (entries.length > 0 && identity.status !== "revoked") {
      // The declared key WAS on the roster and is now revoked/superseded.
      await prisma.signerIdentity.update({
        where: { id: identity.id },
        data: { status: "revoked" },
        select: { id: true },
      });
    }
    // A key the roster has never seen stays as-is (pending enrollment).
    // Role mirror: highest active roster role (root stays admin).
    const roles = roster.rolesAt(identity.userId, now);
    const highest = roles.sort((a, b) => (ROLE_RANK[b] ?? 0) - (ROLE_RANK[a] ?? 0))[0] as
      | EsignRole
      | undefined;
    const role = highest ?? "member";
    if (identity.user.role === role) continue;
    await prisma.user
      .update({ where: { id: identity.userId }, data: { role }, select: { id: true } })
      .catch((err) => {
        // The role mirror drives every app-surface grant, so a lost write
        // leaves someone silently under- or over-privileged until the next
        // roster report re-syncs them. Never fatal (the roster is the truth),
        // but never silent either.
        console.error(`role mirror write failed for user ${identity.userId}:`, err);
      });
  }
}

// --- Claim ledgers ---------------------------------------------------------------

export interface ClaimLedgerContext {
  ledgerId: string;
  ledgerKey: string;
  ownerUid: string;
  claimId: string;
}

export async function claimEvaluation(
  registry: RegistryRow,
  ctx: ClaimLedgerContext
): Promise<{ roster: RosterTimeline; evaluation: ClaimEvaluation; events: VerifiedEvent<ClaimAction>[] }> {
  // Independent ledgers: their WebCrypto work overlaps on the thread pool.
  const [roster, { events }] = await Promise.all([
    rosterTimeline(registry),
    mirroredRawDocs(ctx.ledgerId).then((docs) => openLedger(ctx.ledgerKey, docs)),
  ]);
  const evaluation = evaluateClaimLedger({
    claimId: ctx.claimId,
    ledgerId: ctx.ledgerId,
    ownerUid: ctx.ownerUid,
    roster,
    events: events as VerifiedEvent<ClaimAction>[],
  });
  return { roster, evaluation, events: events as VerifiedEvent<ClaimAction>[] };
}

/**
 * Verify one reported ceremony event doc against the claim ledger key and
 * return the verified event. Throws 409 when the envelope doesn't verify —
 * the mirror never believes an unverified report.
 */
export async function verifyReportedClaimEvent(
  ctx: ClaimLedgerContext,
  rawDoc: unknown
): Promise<VerifiedEvent<ClaimAction>> {
  const [doc] = checkRawDocs([rawDoc]);
  await mirrorRawDocs(ctx.ledgerId, [doc]);
  const { events, rejected } = await openLedger(ctx.ledgerKey, [doc]);
  if (events.length !== 1) {
    throw new ApiError(409, `Reported event does not verify: ${rejected[0]?.reason ?? "unknown"}`);
  }
  await stampKinds(ctx.ledgerId, events);
  return events[0] as VerifiedEvent<ClaimAction>;
}

/** Record a verified ceremony event; idempotent on action hash. */
export async function recordSignature(
  claimId: string,
  signerUserId: string,
  event: VerifiedEvent<ClaimAction>
): Promise<void> {
  const a = event.action as { t: string; typedName?: string; packetSha256?: string };
  await prisma.signatureRecord
    .create({
      data: {
        reimbursementId: claimId,
        kind: a.t.toLowerCase().replace("mark_", ""),
        signerUserId,
        signerPublicKey: event.signerPublicKey,
        typedName: a.typedName ?? "",
        packetSha256: a.packetSha256 ?? "",
        payloadJson: JSON.stringify(event.action),
        actionHash: event.actionHash,
        ledgerEventId: event.eventId,
      },
    })
    .catch((err: { code?: string }) => {
      // A duplicate report (same actionHash) IS the idempotency contract —
      // expected, ignore. Anything else means this claim's certificate trail
      // is missing a signature it should carry (invariant 9): the ledger
      // still holds the cryptographic truth and `reconcile` can replay it,
      // but the operator has to be able to SEE that it happened. Logged
      // rather than thrown so a mirror hiccup never fails a ceremony whose
      // signature already committed to the ledger.
      if (err?.code === "P2002") return;
      console.error(
        `signature mirror write failed (claim ${claimId}, event ${event.eventId}); ` +
          `re-run reconcile to restore it:`,
        err
      );
    });
}
