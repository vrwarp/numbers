import { prisma } from "@/lib/prisma";
import { configValue } from "@/lib/config-file";
import { isEmbeddingMock, embeddingAllowedInThisEnv } from "./settings-shared";
import { MOCK_DIM } from "./mock";
import type { ModelConfig } from "./types";

/**
 * The single accessor for the embedding backend config
 * (docs/SEARCH_DESIGN.md §3.2): DB row → seeded on first read from
 * EMBEDDING_* config values (config.json → env). After the seed, the DB row
 * is authoritative; the admin card is the way to change it.
 */

export type EmbeddingSettingsRow = {
  id: string;
  enabled: boolean;
  endpoint: string;
  apiKey: string;
  model: string;
  dim: number;
  queryPrefix: string;
  minScoreMilli: number;
};

const DEFAULT_QUERY_PREFIX =
  "Instruct: Retrieve the receipt matching the query. Query: ";

async function seedFromEnv(): Promise<EmbeddingSettingsRow | null> {
  if (isEmbeddingMock()) {
    return prisma.embeddingSettings.create({
      data: {
        enabled: true,
        endpoint: "mock://",
        apiKey: "",
        model: configValue("EMBEDDING_MODEL") || "mock-model-a",
        dim: MOCK_DIM,
        queryPrefix: "",
        minScoreMilli: 100, // mock cosines are lower than the real model's
      },
    });
  }
  const endpoint = configValue("EMBEDDING_ENDPOINT");
  if (!endpoint || !embeddingAllowedInThisEnv()) return null;
  return prisma.embeddingSettings.create({
    data: {
      enabled: true,
      endpoint,
      apiKey: configValue("EMBEDDING_API_KEY") || "",
      model: configValue("EMBEDDING_MODEL") || "qwen3-vl-embedding-2b",
      dim: Number(configValue("EMBEDDING_DIM") ?? 0),
      queryPrefix: configValue("EMBEDDING_QUERY_PREFIX") ?? DEFAULT_QUERY_PREFIX,
      minScoreMilli: Math.round(Number(configValue("EMBEDDING_MIN_SCORE") ?? 0.25) * 1000),
    },
  });
}

/** Current settings row, seeding from env on first read. Null = unconfigured
 *  (feature off: no entry points, routes 404, worker idle). */
// Single-row config read on the hottest path in the app (the layout gates
// every page render on it). The admin PUT is the only writer and invalidates
// in-process, so the TTL merely bounds staleness after an out-of-band DB edit.
// An unconfigured (null) result is re-read quickly: config.json can start
// supplying the seed at any time. State lives on globalThis because Next
// bundles instrumentation (the worker) and routes as separate module
// instances — an invalidation must reach both.
type SettingsState = {
  cached: { row: EmbeddingSettingsRow | null; at: number } | null;
  loading: Promise<EmbeddingSettingsRow | null> | null;
};
const g = globalThis as unknown as { __embedSettings?: SettingsState };
const settingsState: SettingsState = (g.__embedSettings ??= { cached: null, loading: null });
const SETTINGS_TTL_MS = 60_000;
const UNCONFIGURED_TTL_MS = 5_000;

export function invalidateEmbeddingSettingsCache() {
  settingsState.cached = null;
  settingsState.loading = null; // a read begun before the write must not be cached
}

export async function embeddingSettings(): Promise<EmbeddingSettingsRow | null> {
  const { cached, loading } = settingsState;
  if (cached) {
    const ttl = cached.row ? SETTINGS_TTL_MS : UNCONFIGURED_TTL_MS;
    if (Date.now() - cached.at < ttl) return cached.row;
  }
  if (loading) return loading;
  const load: Promise<EmbeddingSettingsRow | null> = embeddingSettingsUncached()
    .then((row) => {
      if (settingsState.loading === load) settingsState.cached = { row, at: Date.now() };
      return row;
    })
    .finally(() => {
      if (settingsState.loading === load) settingsState.loading = null;
    });
  settingsState.loading = load;
  return load;
}

async function embeddingSettingsUncached(): Promise<EmbeddingSettingsRow | null> {
  const row = await prisma.embeddingSettings.findFirst();
  if (row) return row;
  try {
    return await seedFromEnv();
  } catch (err) {
    // Racing seed (two requests on a fresh DB) — the unique-less table may get
    // two rows only via this race; findFirst keeps one authoritative.
    console.error("embedding settings seed failed:", err);
    return prisma.embeddingSettings.findFirst();
  }
}

/** Feature availability for UI/route gating. */
export async function embeddingEnabled(): Promise<boolean> {
  const s = await embeddingSettings();
  return !!s && s.enabled && (!!s.endpoint || isEmbeddingMock());
}

export function modelConfigOf(s: EmbeddingSettingsRow): ModelConfig {
  return { endpoint: s.endpoint, apiKey: s.apiKey, model: s.model, dim: s.dim };
}

export { DEFAULT_QUERY_PREFIX };
