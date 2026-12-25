import { prisma } from "@/lib/prisma";
import type { EmbeddingKind } from "./types";

/**
 * In-memory scoring engine (docs/SEARCH_DESIGN.md §6.4): all current-model
 * vectors as Float32Arrays + parallel metadata. Two rules keep it cheap while
 * a 4-hour backfill finalizes a job every ~15 s:
 *  - DELTA application: the worker upserts/removes its own row in-process;
 *    the version counter forces a full reload only on delete/reset/rebuild.
 *  - SINGLE-FLIGHT: concurrent searches share one in-flight reload promise.
 * A reload reads row metadata first and only fetches vectors it doesn't already
 * hold, in batches: one read of every vector would block the event loop while
 * tens of MB of base64 are parsed.
 */

export type IndexEntry = {
  kind: EmbeddingKind;
  targetId: string;
  userId: string;
  year: number;
  vector: Float32Array;
};

// updatedAt = the DB row this vector was read from; absent on worker deltas,
// which simply re-read their row on the next reload.
type CachedEntry = IndexEntry & { updatedAt?: number };

type CacheState = {
  version: number; // bumped externally to force a reload
  loadedVersion: number;
  loadedModel: string;
  entries: Map<string, CachedEntry>; // key = kind:targetId
  loading: Promise<void> | null;
  // Worker deltas landing mid-reload (null = removed), replayed on install: the
  // batch already read may predate them.
  deltas?: { model: string; byKey: Map<string, CachedEntry | null> } | null;
};

const g = globalThis as unknown as { __embedIndex?: CacheState };
function state(): CacheState {
  if (!g.__embedIndex) {
    g.__embedIndex = {
      version: 1,
      loadedVersion: 0,
      loadedModel: "",
      entries: new Map(),
      loading: null,
    };
  }
  return g.__embedIndex;
}

const key = (kind: string, targetId: string) => `${kind}:${targetId}`;

/** Force a full reload on next search (delete/reset/rebuild paths). */
export function invalidateIndexCache(): void {
  state().version++;
}

/** Worker delta after finalize — no reload, no version bump. */
export function indexCacheUpsert(entry: IndexEntry, model: string): void {
  const s = state();
  if (s.deltas?.model === model) s.deltas.byKey.set(key(entry.kind, entry.targetId), entry);
  if (s.loadedVersion !== s.version || s.loadedModel !== model) return; // not loaded → next load picks it up
  s.entries.set(key(entry.kind, entry.targetId), entry);
}

export function indexCacheRemove(kind: EmbeddingKind, targetId: string): void {
  const s = state();
  s.deltas?.byKey.set(key(kind, targetId), null);
  s.entries.delete(key(kind, targetId));
}

const VECTOR_BATCH = 200;

async function reload(model: string): Promise<void> {
  const s = state();
  const targetVersion = s.version;
  const deltas = new Map<string, CachedEntry | null>();
  s.deltas = { model, byKey: deltas };
  const held = s.loadedModel === model ? s.entries : null;
  const rows = await prisma.embedding.findMany({
    where: { model },
    select: { id: true, kind: true, targetId: true, updatedAt: true },
  });
  const loaded = new Map<string, CachedEntry>(); // key = Embedding.id
  const missing: string[] = [];
  for (const r of rows) {
    const have = held?.get(key(r.kind, r.targetId));
    if (have && have.updatedAt === r.updatedAt.getTime()) loaded.set(r.id, have);
    else missing.push(r.id);
  }
  for (let i = 0; i < missing.length; i += VECTOR_BATCH) {
    const batch = await prisma.embedding.findMany({
      where: { id: { in: missing.slice(i, i + VECTOR_BATCH) } },
      select: {
        id: true,
        kind: true,
        targetId: true,
        userId: true,
        year: true,
        vector: true,
        updatedAt: true,
      },
    });
    for (const r of batch) {
      loaded.set(r.id, {
        kind: r.kind as EmbeddingKind,
        targetId: r.targetId,
        userId: r.userId,
        year: r.year,
        vector: toFloat32(r.vector),
        updatedAt: r.updatedAt.getTime(),
      });
    }
  }
  const entries = new Map<string, CachedEntry>();
  for (const r of rows) {
    const entry = loaded.get(r.id);
    if (entry) entries.set(key(r.kind, r.targetId), entry);
  }
  for (const [k, entry] of deltas) {
    if (entry) entries.set(k, entry);
    else entries.delete(k);
  }
  s.entries = entries;
  s.loadedVersion = targetVersion;
  s.loadedModel = model;
}

/** View the bytes in place; Float32Array needs a 4-byte-aligned offset. */
function toFloat32(bytes: Uint8Array): Float32Array {
  const b = bytes.byteOffset % 4 === 0 ? bytes : Uint8Array.from(bytes);
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
}

/** All entries for the current model, reloading (single-flight) if stale. */
export async function indexEntries(model: string): Promise<Iterable<IndexEntry>> {
  const s = state();
  if (s.loadedVersion !== s.version || s.loadedModel !== model) {
    if (!s.loading) {
      s.loading = reload(model).finally(() => {
        s.loading = null;
        s.deltas = null;
      });
    }
    await s.loading;
    // A concurrent invalidation can land mid-reload; one more pass settles it.
    if (s.loadedVersion !== s.version || s.loadedModel !== model) {
      return indexEntries(model);
    }
  }
  return s.entries.values();
}

export function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}
