"use client";

/**
 * Browser-side e-sign flows (docs/ESIGN_DESIGN.md §4–§5): environment
 * loading, root-anchor checks, chain verification, and the ceremonies
 * (enroll, vouch, submit, decide, pay, withdraw). Every ceremony is
 * fail-closed: it independently hashes the bytes/refs it is about to sign
 * and refuses on any mismatch with the server's preflight payload.
 */

import type { FirebaseWebConfig } from "@/components/SignInCard";
// Static (not dynamic) import: firebase-client's module top-level is type-only,
// so this pulls in no Firebase SDK — but it lets connectSigningSession() reach
// signInWithPopup with no `await import` between the click and window.open,
// which iOS/Safari requires (see firebase-client `warm`).
import {
  ensureFirebaseAuth,
  hasMatchingFirebaseSession,
  preloadFirebase,
} from "./firebase-client";
import { actionHash, fingerprintMatches, keyFingerprint, sha256Hex } from "./canonical";
import { CONSENT_TEXT } from "./consent";
import { generateLedgerKey, openLedger, sealEnvelope, type SigningKeyPair } from "./envelope";
import { getCustody, rememberRoster, type KeyCustody } from "./custody";
import { placementsEqual, roundPlacement, type SignaturePlacement } from "./placement";
import { getLedgerStore, type EsignBackend, type LedgerStore } from "./store";
import { replayRoster, type RosterTimeline } from "./roster";
import { evaluateClaimLedger, type ClaimEvaluation } from "./validity";
import type {
  AttestAction,
  ClaimAction,
  GenesisAction,
  RawLedgerEventDoc,
  RosterAction,
  SubmitAction,
  VerifiedEvent,
  WithdrawAction,
} from "./types";

export interface EsignMe {
  userId: string;
  email: string;
  name: string;
  role: string;
  /** Duty pause (A10): a paused admin's role-management controls hide. */
  adminPaused: boolean;
  identityStatus: string | null;
  publicKey: string | null;
  signatureImage: string | null;
}

export interface EsignEnv {
  bootstrapped: boolean;
  /** Admin master switch (A5) — OFF by default; UI treats disabled like absent. */
  enabled?: boolean;
  /** Rollout scope (A8): "allowlist" (default) or "everyone". */
  scope?: "allowlist" | "everyone";
  /** Whether the signed-in user clears the rollout scope (admins always do). */
  allowed?: boolean;
  canToggle?: boolean;
  backend: EsignBackend;
  canBootstrap?: boolean;
  consentVersion?: string;
  rootPublicKey?: string;
  rootFingerprint?: string;
  configuredRootFingerprint?: string | null;
  rosterLedgerId?: string;
  rosterLedgerKey?: string | null;
  firebaseConfig?: FirebaseWebConfig | null;
  me: EsignMe;
}

/**
 * Thrown when a signing ceremony overruns its watchdog. The multi-step
 * ceremonies (bootstrap, enroll) do charproof AMK custody + Firestore ledger
 * writes; in a wedged transport (the installed-PWA / WebKit failure family)
 * those awaits can HANG rather than reject, so the busy button — "Setting up…"
 * — would spin forever with no way out. The watchdog converts that into a
 * visible, retryable error. Carries a `code` so the UI can translate it.
 */
export class EsignTimeoutError extends Error {
  code = "esign.timedOut";
  payload = { code: "esign.timedOut" };
  constructor(label: string) {
    super(`${label} timed out`);
    this.name = "EsignTimeoutError";
  }
}

/** Reject with EsignTimeoutError if `p` hasn't settled within `ms`. Used to
 *  bound the ceremonies whose Firestore/charproof steps can hang silently. */
export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new EsignTimeoutError(label)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/** Watchdog budget for the setup ceremonies (bootstrap/enroll). Generous — a
 *  church network doing several Firestore round-trips is fine; only a genuine
 *  hang overruns it. One-time actions, so a long ceiling costs nothing. */
export const CEREMONY_TIMEOUT_MS = 45_000;

async function jsonOrThrow(res: Response) {
  // Any response handled here may have changed what the registry reports.
  envBurst = null;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    // Carry the server body so the UI can translate by `code`
    // (useThrownErrorMessage in src/lib/use-api-error.ts).
    const err = new Error(data?.error ?? `Request failed (${res.status})`) as Error & {
      payload?: unknown;
    };
    err.payload = data;
    throw err;
  }
  return data;
}

/**
 * One page mounts several e-sign surfaces (device banner, review page, submit
 * panel), each asking for the env in the same moment. Callers that arrive in
 * that burst share the request already in flight; nothing is kept once it
 * settles, so a later call always reads fresh.
 */
const ENV_BURST_MS = 500;
let envBurst: { at: number; load: Promise<EsignEnv> } | null = null;

export async function loadEnv(): Promise<EsignEnv> {
  if (envBurst && Date.now() - envBurst.at < ENV_BURST_MS) return envBurst.load;
  const load = fetchEnv();
  envBurst = { at: Date.now(), load };
  const settled = () => {
    if (envBurst?.load === load) envBurst = null;
  };
  load.then(settled, settled);
  return load;
}

async function fetchEnv(): Promise<EsignEnv> {
  const env = (await jsonOrThrow(await fetch("/api/esign/registry"))) as EsignEnv;
  // Configure Firebase whenever the real backend is in play — including
  // BEFORE bootstrap, whose genesis ceremony already writes the ledger.
  if (env.backend === "firestore" && env.firebaseConfig) {
    const { configureFirebase } = await import("./firebase-client");
    configureFirebase(env.firebaseConfig, env.me.email);
  }
  return env;
}

// --- Signing session (the interactive Google popup) ------------------------------
//
// Only the production Firestore backend needs the Google sign-in popup; the
// mock backend has no Firebase and the emulator signs in silently. Because
// iOS/Safari blocks a popup opened after any async gap, e-sign surfaces
// establish the session up front from an explicit "Connect signing" click
// (SigningConnect.tsx) instead of letting it surface mid-ceremony.

/** True only when signing here would require the real Google popup. */
export function backendNeedsPopup(env: EsignEnv): boolean {
  return env.backend === "firestore" && !env.firebaseConfig?.emulator;
}

/** Does this device already have a usable signing session, so no interactive
 *  connect is needed? Always true for mock/emulator; otherwise a popup-free
 *  check of the restored Firebase session. */
export async function hasSigningSession(env: EsignEnv): Promise<boolean> {
  if (!backendNeedsPopup(env)) return true;
  return hasMatchingFirebaseSession();
}

/** Warm the Firebase SDK so the connect click can open the popup in-gesture.
 *  Never opens a popup; safe to call on mount. No-op when none is needed. */
export async function preloadSigningSession(env: EsignEnv): Promise<void> {
  if (!backendNeedsPopup(env)) return;
  await preloadFirebase();
}

/** Establish the signing session. For production Firestore this opens the
 *  Google popup and MUST be called straight from a user gesture (preload
 *  first). On the emulator it signs in silently; on mock it is a no-op. */
export async function connectSigningSession(env: EsignEnv): Promise<void> {
  if (env.backend !== "firestore") return;
  await ensureFirebaseAuth();
}

// --- Firestore reachability preflight -------------------------------------------
//
// The setup ceremonies write to Cloud Firestore. If the operator hasn't
// created the database yet (or hasn't deployed the forked rules), the SDK
// queues those writes and retries forever instead of erroring — the ceremony
// hangs (the watchdog above now surfaces it at 45s). This cheap probe lets the
// UI warn BEFORE the hang, pointing at the one-time setup instead.

const PROBE_TIMEOUT_MS = 8_000;

/** Map a probe read's rejection to a verdict. A definitely-not-set-up signal
 *  (no database, or default locked rules denying the owner read our rules
 *  allow) is "unreachable"; any other/unknown error fails OPEN to "ok" so a
 *  working deployment is never blocked by a quirk. Pure + exported for tests. */
export function classifyProbeError(err: unknown): "ok" | "unreachable" {
  const code = (err as { code?: string })?.code ?? "";
  if (
    code === "permission-denied" ||
    code === "not-found" ||
    code === "unavailable" ||
    code === "failed-precondition"
  ) {
    return "unreachable";
  }
  return "ok";
}

/**
 * Is the production Firestore backend actually set up — database created AND
 * the forked rules deployed — so a write ceremony won't hang on it? Reads an
 * owner-only, non-existent doc the deployed rules ALLOW (resolves fast when
 * reachable), forced to the server so it truly tests reachability, and bounded
 * by a short timeout. Fail-open everywhere: mock/emulator, unknown errors, and
 * probe-machinery failures all return "ok" — the warning fires only on a clear
 * not-set-up signal, never on a healthy deployment.
 */
export async function probeFirestoreReachable(env: EsignEnv): Promise<"ok" | "unreachable"> {
  if (!backendNeedsPopup(env)) return "ok";
  try {
    const { getDb } = await import("./firebase-client");
    const { doc, getDocFromServer } = await import("firebase/firestore");
    const db = await getDb();
    const ref = doc(db, `users/${env.me.userId}/_probe/reachability`);
    const read: Promise<"ok" | "unreachable"> = getDocFromServer(ref).then(
      () => "ok",
      (err) => classifyProbeError(err)
    );
    const timeout = new Promise<"unreachable">((resolve) =>
      setTimeout(() => resolve("unreachable"), PROBE_TIMEOUT_MS)
    );
    return await Promise.race([read, timeout]);
  } catch {
    return "ok";
  }
}

export function storeFor(env: EsignEnv): LedgerStore {
  return getLedgerStore(env.backend);
}

export function custodyFor(env: EsignEnv): KeyCustody {
  return getCustody(env.backend, env.me, env.rosterLedgerId);
}

function newLedgerId(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

/** Ceremony event ids derive from the action hash (§5.5): a double append is
 *  a create-on-existing no-op instead of a duplicate. */
function eventIdFor(hash: string): string {
  return `e${hash.slice(0, 40)}`;
}

// --- Root anchor (§4.6) --------------------------------------------------------

export type AnchorStatus =
  | { ok: true; pinnedBy: "deployment" | "tofu" | "first-use"; fingerprint: string }
  | { ok: false; reason: string };

export async function checkRootAnchor(env: EsignEnv, custody: KeyCustody): Promise<AnchorStatus> {
  if (!env.rootPublicKey) return { ok: false, reason: "No root key in the registry" };
  const fingerprint = await keyFingerprint(env.rootPublicKey);
  if (env.rootFingerprint && env.rootFingerprint !== fingerprint) {
    return { ok: false, reason: "Server-relayed fingerprint does not match the root key" };
  }
  if (env.configuredRootFingerprint) {
    return fingerprintMatches(fingerprint, env.configuredRootFingerprint)
      ? { ok: true, pinnedBy: "deployment", fingerprint }
      : { ok: false, reason: "Root key does not match this deployment's configured fingerprint" };
  }
  const pinned = await custody.getRootPin();
  if (pinned) {
    return fingerprintMatches(fingerprint, pinned) || pinned === fingerprint
      ? { ok: true, pinnedBy: "tofu", fingerprint }
      : { ok: false, reason: "Root key changed since this device pinned it — STOP and verify in person" };
  }
  await custody.setRootPin(fingerprint);
  return { ok: true, pinnedBy: "first-use", fingerprint };
}

// --- Roster & chain verification -------------------------------------------------

export interface RosterLoad {
  roster: RosterTimeline;
  rawDocs: RawLedgerEventDoc[];
  rejectedCount: number;
}

export async function loadRoster(env: EsignEnv): Promise<RosterLoad> {
  if (!env.rosterLedgerId || !env.rosterLedgerKey) {
    throw new Error("Roster key is not available — enroll first");
  }
  const load = verifyRosterDocs(env, storeFor(env).list(env.rosterLedgerId));
  // Always read fresh here, but let the claim verifications that follow reuse
  // the result instead of re-listing and re-verifying the same ledger.
  cacheRosterLoad(env.rosterLedgerId, load);
  return load;
}

async function verifyRosterDocs(
  env: EsignEnv,
  docs: RawLedgerEventDoc[] | Promise<RawLedgerEventDoc[]>
): Promise<RosterLoad> {
  if (!env.rosterLedgerId || !env.rosterLedgerKey) {
    throw new Error("Roster key is not available — enroll first");
  }
  const rawDocs = await docs;
  const { events, rejected } = await openLedger(env.rosterLedgerKey, rawDocs);
  const roster = replayRoster(env.rosterLedgerId, events as VerifiedEvent<RosterAction>[]);
  if (roster.root.publicKey !== env.rootPublicKey) {
    throw new Error("Roster genesis does not match the registry root key");
  }
  return { roster, rawDocs, rejectedCount: rejected.length };
}

/**
 * Short-lived cache of the verified roster. Opening several claims
 * back-to-back (or the inbox warm-up below) re-lists and re-verifies the
 * same append-only ledger each time; within this window the already-verified
 * result is reused. This does not weaken fail-closed: the roster WAS fully
 * verified on this device seconds ago, staleness is bounded by the TTL, any
 * roster append from this device invalidates immediately, and the
 * server/ledger validity rules enforce roles at signing time regardless.
 */
const ROSTER_CACHE_MS = 60_000;
let rosterCache: { ledgerId: string; at: number; load: Promise<RosterLoad> } | null = null;

export function invalidateRosterCache(): void {
  rosterCache = null;
}

function cacheRosterLoad(ledgerId: string, load: Promise<RosterLoad>): void {
  rosterCache = { ledgerId, at: Date.now(), load };
  // Never cache a failure — the next caller retries fresh.
  load.catch(() => {
    if (rosterCache?.load === load) rosterCache = null;
  });
}

export async function loadRosterCached(env: EsignEnv): Promise<RosterLoad> {
  const ledgerId = env.rosterLedgerId;
  if (!ledgerId) return loadRoster(env); // throws the standard "enroll first" error
  if (
    !rosterCache ||
    rosterCache.ledgerId !== ledgerId ||
    Date.now() - rosterCache.at > ROSTER_CACHE_MS
  ) {
    return loadRoster(env);
  }
  return rosterCache.load;
}

/** Live-watch the roster ledger so a vouch (pending → attested), role grant, or
 *  key revocation made on another device surfaces here without a manual reload
 *  (§4.3). `onChange` fires only on changes after subscription — the caller
 *  re-reads and re-reports the roster to refresh the mirror. Returns the
 *  unsubscribe; a no-op when no roster is enrolled yet. */
export function subscribeRoster(env: EsignEnv, onChange: () => void): () => void {
  if (!env.rosterLedgerId) return () => {};
  return storeFor(env).subscribe(env.rosterLedgerId, onChange);
}

/** Push the full roster to the server's verified-mirror pipeline (§5.5). */
export async function reportRoster(env: EsignEnv, rawDocs: RawLedgerEventDoc[]): Promise<void> {
  await jsonOrThrow(
    await fetch("/api/esign/report", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ events: rawDocs }),
    })
  );
}

export interface ClaimChain {
  anchor: AnchorStatus;
  roster: RosterTimeline;
  evaluation: ClaimEvaluation;
  claimDocs: RawLedgerEventDoc[];
  /** Hash of the archived packet bytes fetched from the server, or null. */
  packetSha256: string | null;
  packetBytes: ArrayBuffer | null;
}

export async function verifyClaimChain(
  env: EsignEnv,
  claim: {
    id: string;
    ownerUid: string;
    signatureLedgerId: string;
    signatureLedgerKey: string;
    packetSha256?: string | null;
  }
): Promise<ClaimChain> {
  const custody = custodyFor(env);
  const store = storeFor(env);
  // The four legs are independent — anchor pin, roster verify, claim-ledger
  // list+open, packet download+hash — so they run concurrently: the packet
  // bytes (often megabytes of appended receipts) download while the crypto runs.
  const [anchor, { roster }, { claimDocs, events }, packet] = await Promise.all([
    checkRootAnchor(env, custody),
    loadRosterCached(env),
    store.list(claim.signatureLedgerId).then(async (docs) => ({
      claimDocs: docs,
      events: (await openLedger(claim.signatureLedgerKey, docs)).events,
    })),
    fetchPacketHashed(claim),
  ]);
  const evaluation = evaluateClaimLedger({
    claimId: claim.id,
    ledgerId: claim.signatureLedgerId,
    ownerUid: claim.ownerUid,
    roster,
    events: events as VerifiedEvent<ClaimAction>[],
  });
  return { anchor, roster, evaluation, claimDocs, ...packet };
}

async function fetchPacketHashed(claim: {
  id: string;
  packetSha256?: string | null;
}): Promise<{ packetSha256: string | null; packetBytes: ArrayBuffer | null }> {
  const res = await fetch(
    `/api/reimbursements/${claim.id}/packet${claim.packetSha256 ? `?sha=${claim.packetSha256}` : ""}`
  );
  if (!res.ok) return { packetSha256: null, packetBytes: null };
  const packetBytes = await res.arrayBuffer();
  return { packetSha256: await sha256Hex(new Uint8Array(packetBytes)), packetBytes };
}

/**
 * Best-effort warm-up for the decision/paid ceremonies, called while the
 * member is still reading the inbox list: load the env, pull the Firebase
 * SDK + restored session, and pre-verify the roster — so opening a claim
 * only has the claim ledger and the packet bytes left to wait on. Never
 * opens the Google popup and never surfaces errors; the ceremony's own
 * fail-closed verification is authoritative.
 */
export async function warmClaimVerification(): Promise<void> {
  try {
    const env = await loadEnv();
    await preloadSigningSession(env);
    if (!(await hasSigningSession(env))) return;
    if (env.rosterLedgerId && env.rosterLedgerKey) await loadRosterCached(env);
  } catch {
    // Opportunistic only — the real open re-runs everything and reports.
  }
}

/** Reconcile the mirror from a verifying view (§5.5). */
export async function reconcileClaim(claimId: string, docs: RawLedgerEventDoc[]): Promise<unknown> {
  return jsonOrThrow(
    await fetch(`/api/reimbursements/${claimId}/reconcile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ events: docs }),
    })
  );
}

// --- Enrollment & vouching (§4.2–4.3) ---------------------------------------------

export async function enroll(
  env: EsignEnv,
  signatureImage: string
): Promise<{ publicKey: string; status: string }> {
  // Row first (unlocks key relay + records consent), then key, then report it.
  const first = await jsonOrThrow(
    await fetch("/api/esign/identity", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signatureImage }),
    })
  );
  const custody = custodyFor(env);
  const identity = await custody.ensureIdentity(first.rosterLedgerId, first.rosterLedgerKey);
  await rememberRoster(first.rosterLedgerId);
  const second = await jsonOrThrow(
    await fetch("/api/esign/identity", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicKey: identity.publicKeyB64, signatureImage }),
    })
  );
  return { publicKey: identity.publicKeyB64, status: second.identityStatus };
}

/** Finish a half-completed enrollment (§4.2). enroll() is a multi-step,
 *  non-atomic flow — the identity row lands first, the roster key is
 *  reported last — so a death in between (the production case: Safari
 *  killing the tab's Firestore channel mid-custody, then a refresh) leaves
 *  status "pending" with NO publicKey: no vouch QR, invisible in
 *  /api/esign/pending, and no UI path out. A device whose custody is ready
 *  can always re-derive the key (ensureIdentity returns the existing
 *  keypair, or mints one where enroll() itself would have — the route
 *  treats a changed key as a fresh enrollment restart), so the identity
 *  card calls this opportunistically. Returns true when a key was
 *  (re)reported and the env should be reloaded. */
export async function repairEnrollment(env: EsignEnv): Promise<boolean> {
  if (!env.me.identityStatus || env.me.publicKey) return false;
  if (!env.rosterLedgerId || !env.rosterLedgerKey) return false;
  const identity = await custodyFor(env).ensureIdentity(env.rosterLedgerId, env.rosterLedgerKey);
  await rememberRoster(env.rosterLedgerId);
  await jsonOrThrow(
    await fetch("/api/esign/identity", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicKey: identity.publicKeyB64 }),
    })
  );
  return true;
}

/** Update the hand-drawn signature alone (never touches attestation). */
export async function updateSignatureImage(signatureImage: string): Promise<void> {
  await jsonOrThrow(
    await fetch("/api/esign/identity", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signatureImage }),
    })
  );
}

async function appendToLedger(
  env: EsignEnv,
  ledgerId: string,
  ledgerKey: string,
  identity: SigningKeyPair,
  action: RosterAction | ClaimAction
): Promise<{ doc: RawLedgerEventDoc; docs: RawLedgerEventDoc[] }> {
  const sealed = await sealEnvelope(ledgerKey, identity.privateKeyB64, identity.publicKeyB64, action);
  const hash = await actionHash(action);
  const eventId = eventIdFor(hash);
  const store = storeFor(env);
  await store.append(ledgerId, { eventId, ...sealed });
  // A roster append (vouch, role change, key revocation) must be visible to
  // the very next verification — drop the cached verified roster.
  if (ledgerId === env.rosterLedgerId) invalidateRosterCache();
  const docs = await store.list(ledgerId);
  const doc = docs.find((d) => d.eventId === eventId);
  if (!doc) throw new Error("Appended event did not come back from the store");
  return { doc, docs };
}

/** Append a roster event, re-verify the ledger as it stands with that event on
 *  it, and refresh the server mirror. The append's own read-back is the fresh
 *  copy, so the roster is not listed a second time. */
async function appendToRoster(
  env: EsignEnv,
  ledgerId: string,
  ledgerKey: string,
  identity: SigningKeyPair,
  action: RosterAction
): Promise<void> {
  const { docs } = await appendToLedger(env, ledgerId, ledgerKey, identity, action);
  const load = verifyRosterDocs(env, docs);
  cacheRosterLoad(ledgerId, load);
  const { rawDocs } = await load;
  await reportRoster(env, rawDocs);
}

export async function bootstrapRegistry(env: EsignEnv): Promise<void> {
  const custody = custodyFor(env);
  const rosterLedgerId = newLedgerId();
  const rosterLedgerKey = await generateLedgerKey();
  const identity = await custody.ensureIdentity(rosterLedgerId, rosterLedgerKey);
  const genesis: GenesisAction = {
    t: "GENESIS",
    v: 1,
    ledger: rosterLedgerId,
    ts: Date.now(),
    root: {
      uid: env.me.userId,
      email: env.me.email,
      name: env.me.name,
      publicKey: identity.publicKeyB64,
    },
  };
  const { doc: genesisDoc } = await appendToLedger(env, rosterLedgerId, rosterLedgerKey, identity, genesis);
  await jsonOrThrow(
    await fetch("/api/esign/registry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rosterLedgerId,
        rosterLedgerKey,
        rootPublicKey: identity.publicKeyB64,
        genesisDoc,
      }),
    })
  );
  await rememberRoster(rosterLedgerId);
  await custody.setRootPin(await keyFingerprint(identity.publicKeyB64));
}

export interface VouchSubject {
  uid: string;
  email: string;
  name: string;
  publicKey: string;
}

export async function vouchFor(env: EsignEnv, subject: VouchSubject): Promise<void> {
  if (!env.rosterLedgerId || !env.rosterLedgerKey) throw new Error("Enroll before vouching");
  const custody = custodyFor(env);
  const identity = await custody.getIdentity(env.rosterLedgerId);
  if (!identity) throw new Error("No signing identity on this device");
  const attest: AttestAction = {
    t: "ATTEST",
    v: 1,
    ledger: env.rosterLedgerId,
    ts: Date.now(),
    subject,
  };
  await appendToRoster(env, env.rosterLedgerId, env.rosterLedgerKey, identity, attest);
}

/** Grant/revoke a role, then refresh the mirror. Valid only when this device's
 *  signer is the root or an executive officer/admin at signing time (the
 *  reducer's role-management rule); the admin role itself is never offered. */
export async function grantRole(
  env: EsignEnv,
  uid: string,
  role: "approver" | "secretary" | "chairman" | "treasurer",
  revoke = false
): Promise<void> {
  if (!env.rosterLedgerId || !env.rosterLedgerKey) throw new Error("Not enrolled");
  const custody = custodyFor(env);
  const identity = await custody.getIdentity(env.rosterLedgerId);
  if (!identity) throw new Error("No signing identity on this device");
  await appendToRoster(env, env.rosterLedgerId, env.rosterLedgerKey, identity, {
    t: revoke ? "REVOKE_ROLE" : "GRANT_ROLE",
    v: 1,
    ledger: env.rosterLedgerId,
    ts: Date.now(),
    uid,
    role,
  });
}

/** Root-only: revoke a member's signing KEY (§4.5 compromised-device path).
 *  Forward-only — history signed by the key stays valid via stateAt (§4.4). */
export async function revokeMemberKey(env: EsignEnv, publicKey: string): Promise<void> {
  if (!env.rosterLedgerId || !env.rosterLedgerKey) throw new Error("Not enrolled");
  const custody = custodyFor(env);
  const identity = await custody.getIdentity(env.rosterLedgerId);
  if (!identity) throw new Error("No signing identity on this device");
  await appendToRoster(env, env.rosterLedgerId, env.rosterLedgerKey, identity, {
    t: "REVOKE_KEY",
    v: 1,
    ledger: env.rosterLedgerId,
    ts: Date.now(),
    publicKey,
  });
}

// --- Claim ceremonies (§5.5: preflight → verify → append → report) ---------------

async function ceremonyIdentity(env: EsignEnv): Promise<SigningKeyPair> {
  if (!env.rosterLedgerId) throw new Error("Not enrolled");
  const identity = await custodyFor(env).getIdentity(env.rosterLedgerId);
  if (!identity) {
    throw new Error("Your signing key is not on this device — enroll or recover it first");
  }
  return identity;
}

/** The signer must be shown/sign the exact consent text hash it carries. */
async function assertConsentHash(payload: unknown): Promise<void> {
  const hash = (payload as { consentSha256?: unknown }).consentSha256;
  if (typeof hash === "string" && hash !== (await sha256Hex(CONSENT_TEXT))) {
    throw new Error("Consent text mismatch — refusing to sign");
  }
}

export async function runSubmitCeremony(
  claim: { id: string; signatureLedgerId?: string | null; signatureLedgerKey?: string | null },
  form: { approverUserId: string; typedName: string; placement?: SignaturePlacement }
): Promise<void> {
  const env = await loadEnv();
  const identity = await ceremonyIdentity(env);
  const custody = custodyFor(env);

  let ledgerId = claim.signatureLedgerId ?? null;
  let ledgerKey = claim.signatureLedgerKey ?? null;
  if (!ledgerId) {
    ledgerId = newLedgerId();
    ledgerKey = await generateLedgerKey();
  }
  const preflight = (await jsonOrThrow(
    await fetch(`/api/reimbursements/${claim.id}/submit?preflight=1`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...form, ledgerId }),
    })
  )) as { payload: SubmitAction; needLedgerKey: boolean };
  const payload = preflight.payload;

  // Fail-closed: refuse to sign a placement we didn't choose.
  if (form.placement && !placementsEqual(payload.signaturePlacement, roundPlacement(form.placement))) {
    throw new Error("Server placed the signature differently than you did — refusing to sign");
  }

  // Fail-closed (§5.3): hash the exact stored bytes ourselves; sign OUR hash
  // only if the server pinned the same one.
  const res = await fetch(`/api/reimbursements/${claim.id}/packet`);
  if (!res.ok) throw new Error("Could not fetch the packet to hash");
  const myHash = await sha256Hex(new Uint8Array(await res.arrayBuffer()));
  if (myHash !== payload.packetSha256) {
    throw new Error("The packet on the server changed under you — reload and retry");
  }
  await assertConsentHash(payload);
  if (payload.requestorUid !== env.me.userId || payload.approverUid !== form.approverUserId) {
    throw new Error("Preflight payload does not match this ceremony — refusing to sign");
  }

  if (!ledgerKey) {
    ledgerKey = (await custody.getLedgerKey(payload.ledger)) ?? null;
    if (!ledgerKey) throw new Error("Missing the claim ledger key on this device");
  }
  const { doc } = await appendToLedger(env, payload.ledger, ledgerKey, identity, payload);
  await custody.saveLedgerKey(payload.ledger, ledgerKey, identity);
  try {
    await jsonOrThrow(
      await fetch(`/api/reimbursements/${claim.id}/submit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...doc, ledgerKey: preflight.needLedgerKey ? ledgerKey : undefined }),
      })
    );
  } catch (err) {
    // The ledger holds the signature; try to reconcile the mirror, then tell
    // the UI this is a lag, not a failure (a retry would double-sign).
    await reconcileClaim(claim.id, [doc]).catch(() => {});
    throw new LedgerCommittedError(err);
  }
}

/**
 * Thrown when the signature IS committed to the append-only ledger but the
 * follow-up server mirror update failed. The signed action itself succeeded —
 * retrying the whole ceremony would attempt a SECOND signature — so UIs must
 * treat this as "done, but the page may lag" and refresh, never re-run.
 */
export class LedgerCommittedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "mirror update failed after ledger commit");
    this.name = "LedgerCommittedError";
  }
}

export async function runDecisionCeremony(
  claim: { id: string; signatureLedgerId: string; signatureLedgerKey: string },
  form: { decision: "approve" | "reject"; comment?: string; typedName?: string; placement?: SignaturePlacement },
  expected: { submitRef: string; packetSha256: string }
): Promise<void> {
  const env = await loadEnv();
  const identity = await ceremonyIdentity(env);
  const payload = (
    (await jsonOrThrow(
      await fetch(`/api/reimbursements/${claim.id}/decision?preflight=1`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      })
    )) as { payload: ClaimAction }
  ).payload as ClaimAction & {
    submitRef: string;
    packetSha256: string;
    signaturePlacement?: SignaturePlacement;
    approvedPacketSha256?: string;
  };
  // The decision must reference EXACTLY the SUBMIT this client verified.
  if (payload.submitRef !== expected.submitRef || payload.packetSha256 !== expected.packetSha256) {
    throw new Error("Server's decision target differs from what you verified — refusing to sign");
  }
  if (
    form.decision === "approve" &&
    form.placement &&
    !placementsEqual(payload.signaturePlacement, roundPlacement(form.placement))
  ) {
    throw new Error("Server placed the signature differently than you did — refusing to sign");
  }
  // Fail-closed on the approved copy (tier 3): signing an APPROVE binds its
  // hash too, so hash the exact archived bytes ourselves before signing.
  if (form.decision === "approve") {
    if (!payload.approvedPacketSha256) {
      throw new Error("Server did not derive the approved copy — refusing to sign");
    }
    const copy = await fetch(
      `/api/reimbursements/${claim.id}/packet?sha=${payload.approvedPacketSha256}`
    );
    if (!copy.ok) throw new Error("Could not fetch the approved copy to hash");
    const copyHash = await sha256Hex(new Uint8Array(await copy.arrayBuffer()));
    if (copyHash !== payload.approvedPacketSha256) {
      throw new Error("The approved copy's bytes do not match its pinned hash — refusing to sign");
    }
  }
  await assertConsentHash(payload);
  const { doc } = await appendToLedger(env, claim.signatureLedgerId, claim.signatureLedgerKey, identity, payload);
  try {
    await jsonOrThrow(
      await fetch(`/api/reimbursements/${claim.id}/decision`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(doc),
      })
    );
  } catch (err) {
    await reconcileClaim(claim.id, [doc]).catch(() => {});
    throw new LedgerCommittedError(err);
  }
}

export async function runPaidCeremony(
  claim: { id: string; signatureLedgerId: string; signatureLedgerKey: string },
  form: { checkNumber?: string; typedName: string },
  expected: { approveRef: string; packetSha256: string }
): Promise<void> {
  const env = await loadEnv();
  const identity = await ceremonyIdentity(env);
  const payload = (
    (await jsonOrThrow(
      await fetch(`/api/reimbursements/${claim.id}/paid?preflight=1`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      })
    )) as { payload: ClaimAction }
  ).payload as ClaimAction & { approveRef: string; packetSha256: string };
  if (payload.approveRef !== expected.approveRef || payload.packetSha256 !== expected.packetSha256) {
    throw new Error("Server's payment target differs from what you verified — refusing to sign");
  }
  await assertConsentHash(payload);
  const { doc } = await appendToLedger(env, claim.signatureLedgerId, claim.signatureLedgerKey, identity, payload);
  try {
    await jsonOrThrow(
      await fetch(`/api/reimbursements/${claim.id}/paid`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(doc),
      })
    );
  } catch (err) {
    await reconcileClaim(claim.id, [doc]).catch(() => {});
    throw new LedgerCommittedError(err);
  }
}

/** Close the open submission (reassignment / pre-revert honesty marker). */
export async function withdrawSubmission(
  claim: { id: string; signatureLedgerId: string; signatureLedgerKey: string },
  submitActionHash: string
): Promise<void> {
  const env = await loadEnv();
  const identity = await ceremonyIdentity(env);
  const action: WithdrawAction = {
    t: "WITHDRAW",
    v: 1,
    ledger: claim.signatureLedgerId,
    ts: Date.now(),
    claimId: claim.id,
    submitRef: submitActionHash,
  };
  const { doc } = await appendToLedger(env, claim.signatureLedgerId, claim.signatureLedgerKey, identity, action);
  try {
    await reconcileClaim(claim.id, [doc]);
  } catch (err) {
    throw new LedgerCommittedError(err);
  }
}
