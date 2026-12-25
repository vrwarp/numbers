// Round-trip guards for the browser-side e-sign flows: how many times the
// registry and a ledger are fetched, and when the Firestore SDK is touched.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateLedgerKey, generateSigningKeyPair, sealEnvelope } from "@/lib/esign/envelope";
import type { RawLedgerEventDoc } from "@/lib/esign/types";

const fake = vi.hoisted(() => ({
  identity: { publicKeyB64: "", privateKeyB64: "" },
  firestoreLoads: 0,
  log: [] as string[],
  setDoc: null as null | ((path: string) => Promise<void>),
  user: null as null | { email: string },
  apps: [] as unknown[],
}));

vi.mock("@/lib/esign/custody", () => ({
  getCustody: () => ({ getIdentity: async () => fake.identity }),
  rememberRoster: async () => {},
}));
vi.mock("firebase/app", () => ({
  getApps: () => fake.apps,
  initializeApp: (cfg: unknown) => {
    fake.apps.push(cfg);
    fake.log.push("app");
    return cfg;
  },
}));
vi.mock("firebase/auth", () => ({
  getAuth: () => ({ currentUser: fake.user, authStateReady: async () => {} }),
  connectAuthEmulator: () => fake.log.push("auth-emulator"),
  onAuthStateChanged: (_auth: unknown, cb: (user: unknown) => void) => {
    cb(fake.user);
    return () => {};
  },
}));
vi.mock("firebase/firestore", () => {
  fake.firestoreLoads++;
  return {
    initializeFirestore: () => fake.log.push("firestore-init"),
    connectFirestoreEmulator: () => fake.log.push("firestore-emulator"),
    getFirestore: () => ({}),
    serverTimestamp: () => null,
    doc: (_db: unknown, ...path: string[]) => path.join("/"),
    setDoc: (path: string) => fake.setDoc!(path),
  };
});

beforeEach(() => {
  vi.resetModules();
  Object.assign(fake, { firestoreLoads: 0, log: [], setDoc: null, user: null, apps: [] });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe("loadEnv", () => {
  it("shares one registry request within a burst and reads fresh afterwards", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async () => json({ backend: "mock", me: {}, n: ++calls }));
    const { loadEnv } = await import("@/lib/esign/client");
    const [a, b] = (await Promise.all([loadEnv(), loadEnv()])) as unknown as { n: number }[];
    expect([a.n, b.n, calls]).toEqual([1, 1, 1]);
    expect(((await loadEnv()) as unknown as { n: number }).n).toBe(2);
  });

  it("never joins a request that a completed mutation may have outdated", async () => {
    let registryCalls = 0;
    const release: (() => void)[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      if (url !== "/api/esign/registry") return Promise.resolve(json({}));
      const n = ++registryCalls;
      return new Promise((r) => release.push(() => r(json({ backend: "mock", me: {}, n }))));
    });
    const { loadEnv, updateSignatureImage } = await import("@/lib/esign/client");
    const before = loadEnv();
    await updateSignatureImage("data:");
    const after = loadEnv();
    release.forEach((r) => r());
    expect(((await before) as unknown as { n: number }).n).toBe(1);
    expect(((await after) as unknown as { n: number }).n).toBe(2);
  });
});

describe("roster appends", () => {
  async function rosterServer() {
    const root = await generateSigningKeyPair();
    fake.identity = root;
    const key = await generateLedgerKey();
    const events: RawLedgerEventDoc[] = [
      {
        eventId: "genesis-0",
        createdAtMs: 1,
        ...(await sealEnvelope(key, root.privateKeyB64, root.publicKeyB64, {
          t: "GENESIS",
          v: 1,
          ledger: "roster-1",
          ts: 1,
          root: { uid: "root", email: "r@x.org", name: "Root", publicKey: root.publicKeyB64 },
        })),
      },
    ];
    const seen = { lists: 0, reported: [] as RawLedgerEventDoc[] };
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "/api/esign/report") {
        seen.reported = JSON.parse(init!.body as string).events;
        return json({});
      }
      if (init?.method === "POST") {
        events.push({ createdAtMs: events.length + 1, ...JSON.parse(init.body as string) });
        return json({ ok: true });
      }
      seen.lists++;
      return json({ events });
    });
    const env = {
      backend: "mock",
      bootstrapped: true,
      rosterLedgerId: "roster-1",
      rosterLedgerKey: key,
      rootPublicKey: root.publicKeyB64,
      me: { userId: "root", email: "r@x.org", name: "Root" },
    } as unknown as import("@/lib/esign/client").EsignEnv;
    return { env, seen, events };
  }

  it("grants a role with one ledger read, reports it, and the next chain check reuses it", async () => {
    const { env, seen, events } = await rosterServer();
    const client = await import("@/lib/esign/client");
    await client.grantRole(env, "ann", "treasurer");
    expect(seen.lists).toBe(1);
    expect(seen.reported).toEqual(events);
    expect(seen.reported).toHaveLength(2);
    const { roster } = await client.loadRosterCached(env);
    expect(seen.lists).toBe(1);
    expect(roster.rolesAt("ann", 10)).toEqual(["treasurer"]);
  });

  it("refuses to report a roster whose genesis is not the registry's root", async () => {
    const { env, seen } = await rosterServer();
    const client = await import("@/lib/esign/client");
    const other = { ...env, rootPublicKey: "someone-else" };
    await expect(client.grantRole(other, "ann", "treasurer")).rejects.toThrow(/registry root key/);
    expect(seen.reported).toEqual([]);
    // …and the failed verification is not served from the cache.
    await client.loadRosterCached(env);
    expect(seen.lists).toBe(2);
  });

  it("reuses a fresh roster load for later claim checks", async () => {
    const { env, seen } = await rosterServer();
    const client = await import("@/lib/esign/client");
    await client.loadRoster(env);
    await client.loadRosterCached(env);
    expect(seen.lists).toBe(1);
    await client.loadRoster(env); // explicit loads always read
    expect(seen.lists).toBe(2);
  });
});

describe("firebase bootstrap", () => {
  const cfg = { apiKey: "k", authDomain: "d", projectId: "p" } as never;

  it("checks for a session without loading or initializing Firestore", async () => {
    fake.user = { email: "me@x.org" };
    const fc = await import("@/lib/esign/firebase-client");
    fc.configureFirebase(cfg, "Me@x.org");
    const matched = vi.fn();
    await fc.onMatchingFirebaseAuth(matched);
    expect(matched).toHaveBeenCalledTimes(1);
    expect(await fc.hasMatchingFirebaseSession()).toBe(true);
    expect(fake.firestoreLoads).toBe(0);
    await Promise.all([fc.getDb(), fc.getDb()]);
    expect(fake.log).toEqual(["app", "firestore-init"]);
  });

  it("wires both emulators exactly once, before anyone gets a handle", async () => {
    const fc = await import("@/lib/esign/firebase-client");
    fc.configureFirebase(
      { ...(cfg as object), emulator: { firestore: "h:1", auth: "h:2" } } as never,
      "me@x.org"
    );
    await Promise.all([fc.getDb(), fc.getDb()]);
    expect(fake.log).toEqual(["app", "auth-emulator", "firestore-init", "firestore-emulator"]);
  });
});

describe("Firestore ledger append", () => {
  it("stops rewriting a ledger pointer it has seen exist", async () => {
    fake.user = { email: "me@x.org" };
    const denied = Object.assign(new Error("denied"), { code: "permission-denied" });
    const writes: string[] = [];
    let eventsDenied = true;
    fake.setDoc = async (path) => {
      writes.push(path);
      if (!path.includes("/events/") || eventsDenied) throw denied;
    };
    const fc = await import("@/lib/esign/firebase-client");
    fc.configureFirebase({ apiKey: "k" } as never, "me@x.org");
    const { FirestoreLedgerStore } = await import("@/lib/esign/store-firestore");
    const append = (eventId: string) =>
      new FirestoreLedgerStore().append("led", { eventId, encryptedData: "", iv: "" });
    await append("e1"); // everything denied: proves nothing about the pointer
    eventsDenied = false;
    await append("e2"); // pointer denied, event accepted: the pointer exists
    await append("e3");
    expect(writes).toEqual([
      "polls/led",
      "polls/led/events/e1",
      "polls/led",
      "polls/led/events/e2",
      "polls/led/events/e3",
    ]);
  });
});
