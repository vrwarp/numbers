// Cost guards for the e-sign core: a ledger open imports each key once however
// many envelopes it holds, and classifies every envelope exactly as opening
// them one by one does.
import { afterEach, describe, expect, it, vi } from "vitest";
import { actionHash } from "@/lib/esign/canonical";
import {
  generateLedgerKey,
  generateSigningKeyPair,
  openEnvelope,
  openLedger,
  sealEnvelope,
} from "@/lib/esign/envelope";
import { replayRoster } from "@/lib/esign/roster";
import type { RawLedgerEventDoc, RosterAction, VerifiedEvent } from "@/lib/esign/types";

afterEach(() => {
  vi.restoreAllMocks();
});

async function fixture() {
  const ledgerKey = await generateLedgerKey();
  const [alice, bob] = [await generateSigningKeyPair(), await generateSigningKeyPair()];
  const seal = async (i: number, signer = alice, claimedKey = signer.publicKeyB64) => ({
    eventId: `event-${String(i).padStart(4, "0")}`,
    createdAtMs: 1_000 + i,
    ...(await sealEnvelope(ledgerKey, signer.privateKeyB64, claimedKey, {
      t: "TEST",
      z: i,
      a: { 名: "值", skip: undefined },
    })),
  });
  return { ledgerKey, alice, bob, seal };
}

describe("openLedger key handling", () => {
  it("imports the ledger key once and each signer key once", async () => {
    const { ledgerKey, bob, seal } = await fixture();
    const docs: RawLedgerEventDoc[] = [];
    for (let i = 0; i < 12; i++) docs.push(await seal(i, i % 3 === 0 ? bob : undefined));

    const importKey = vi.spyOn(globalThis.crypto.subtle, "importKey");
    const { events, rejected } = await openLedger(ledgerKey, docs);
    expect(rejected).toEqual([]);
    expect(events.map((e) => e.eventId)).toEqual(docs.map((d) => d.eventId));
    expect(importKey.mock.calls.filter(([format]) => format === "raw")).toHaveLength(1);
    expect(importKey.mock.calls.filter(([format]) => (format as string) === "spki")).toHaveLength(2);
    for (const e of events) expect(e.actionHash).toBe(await actionHash(e.action));
  });

  it("rejects bad envelopes with the same verdicts as opening them alone", async () => {
    const { ledgerKey, alice, bob, seal } = await fixture();
    const good = await seal(0);
    const forged = await seal(1, bob, alice.publicKeyB64); // bob signs as alice
    const junkSigner = await seal(2, alice, "not-a-key");
    const junkSigner2 = await seal(3, bob, "not-a-key");
    const wrongKey = {
      ...(await seal(4)),
      ...(await sealEnvelope(await generateLedgerKey(), alice.privateKeyB64, alice.publicKeyB64, {})),
    };
    const replay = { ...good, eventId: "event-0005", createdAtMs: 1_005 };
    const alsoGood = await seal(6);
    const docs = [good, forged, junkSigner, junkSigner2, wrongKey, replay, alsoGood];

    const { events, rejected } = await openLedger(ledgerKey, docs);
    expect(events.map((e) => e.eventId)).toEqual([good.eventId, alsoGood.eventId]);
    expect(rejected.map((r) => [r.eventId, r.reason])).toEqual([
      [forged.eventId, "signature does not verify"],
      [junkSigner.eventId, "signature does not verify"],
      [junkSigner2.eventId, "signature does not verify"],
      [wrongKey.eventId, "undecryptable (wrong key or junk write)"],
      [replay.eventId, "duplicate action (replayed envelope)"],
    ]);
    for (const doc of [good, forged, junkSigner, wrongKey]) {
      const alone = await openEnvelope(ledgerKey, doc);
      const verdict = "ok" in alone ? "ok" : alone.rejected.reason;
      expect(verdict).toBe(rejected.find((r) => r.eventId === doc.eventId)?.reason ?? "ok");
    }
  });

  it("classifies every envelope as undecryptable when the ledger key is junk", async () => {
    const { seal } = await fixture();
    const docs = [await seal(0), await seal(1)];
    const { events, rejected } = await openLedger("AAAA", docs);
    expect(events).toEqual([]);
    expect(rejected.map((r) => r.reason)).toEqual([
      "undecryptable (wrong key or junk write)",
      "undecryptable (wrong key or junk write)",
    ]);
  });
});

describe("replayRoster member lookup", () => {
  const subject = (uid: string, publicKey: string) => ({ uid, email: uid, name: uid, publicKey });
  const event = (at: number, action: object): VerifiedEvent<RosterAction> => ({
    eventId: `event-${at}`,
    createdAtMs: at,
    signerPublicKey: "root-key",
    actionHash: `hash-${at}`,
    action: { v: 1, ledger: "L", ts: at, ...action } as RosterAction,
  });

  it("keeps a key's separate attestation periods, and retires a uid's older keys", () => {
    const roster = replayRoster("L", [
      event(0, { t: "GENESIS", root: subject("root", "root-key") }),
      event(10, { t: "ATTEST", subject: subject("ann", "key-1") }),
      event(20, { t: "REVOKE_KEY", publicKey: "key-1" }),
      event(30, { t: "ATTEST", subject: subject("ann", "key-1") }),
      event(40, { t: "ATTEST", subject: subject("ann", "key-2") }), // supersedes key-1
      event(50, { t: "REVOKE_KEY", publicKey: "key-1" }), // nothing left to revoke
    ]);
    const at = (key: string, t: number) => roster.memberAt(key, t)?.attestedAtMs;
    expect([5, 10, 20, 30, 39, 40].map((t) => at("key-1", t))).toEqual([
      undefined,
      10,
      undefined,
      30,
      30,
      undefined,
    ]);
    expect([39, 40, 99].map((t) => at("key-2", t))).toEqual([undefined, 40, 40]);
    expect(roster.members.map((m) => [m.publicKey, m.revokedAtMs])).toEqual([
      ["root-key", undefined],
      ["key-1", 20],
      ["key-1", 40],
      ["key-2", undefined],
    ]);
    expect(roster.anomalies.map((a) => a.reason)).toEqual(["REVOKE_KEY for an unknown key"]);
  });
});

describe("pdf worker route", () => {
  it("serves the same script gzipped or plain, per Accept-Encoding", async () => {
    const { GET } = await import("@/app/api/esign/pdf-worker/route");
    const { gunzipSync } = await import("zlib");
    const get = (encoding?: string) =>
      GET(
        new Request("http://x/api/esign/pdf-worker", {
          headers: encoding ? { "accept-encoding": encoding } : {},
        })
      );
    const [plain, refused, zipped] = [await get(), await get("gzip;q=0, br"), await get("gzip, br")];
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(refused.headers.get("content-encoding")).toBeNull();
    expect(zipped.headers.get("content-encoding")).toBe("gzip");
    expect(zipped.headers.get("vary")).toBe("Accept-Encoding");
    expect(zipped.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const [raw, body] = [
      Buffer.from(await plain.arrayBuffer()),
      Buffer.from(await zipped.arrayBuffer()),
    ];
    expect(gunzipSync(body).equals(raw)).toBe(true);
    expect(body.length).toBeLessThan(raw.length * 0.4);
  });
});
