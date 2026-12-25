import { PrismaClient } from "@prisma/client";

/**
 * SQLite concurrency posture (docs/SEARCH_DESIGN.md §4): the embedding worker
 * is a persistent second writer beside request handlers, and busy_timeout is
 * per-connection while Prisma pools connections — so serialization is enforced
 * HERE, the one anchor every consumer goes through, not in deployment config:
 * connection_limit=1 (full write serialization; church scale tolerates it —
 * nothing holds a transaction across a network call) plus WAL and a busy
 * timeout as belt-and-suspenders for any second connection that appears.
 */
function datasourceUrl(): string | undefined {
  const url = process.env.DATABASE_URL;
  if (!url || !url.startsWith("file:")) return url;
  if (/[?&]connection_limit=/.test(url)) return url;
  return url + (url.includes("?") ? "&" : "?") + "connection_limit=1";
}

function createClient(): PrismaClient {
  const url = datasourceUrl();
  const client = url ? new PrismaClient({ datasourceUrl: url }) : new PrismaClient();
  // Fire-and-forget: pragma failures (e.g. a non-file datasource) must not
  // block startup; WAL is a database-file property, the rest per-connection.
  // Pragmas that answer with a row must go through $queryRaw: $executeRaw
  // rejects on any returned row, which would end the chain at the first one.
  client
    .$queryRawUnsafe("PRAGMA journal_mode=WAL;")
    .then(() => client.$queryRawUnsafe("PRAGMA busy_timeout=5000;"))
    // 16 MB page cache for the one shared connection. SQLite's 2 MB default is
    // smaller than the database, so index walks kept re-reading evicted pages.
    .then(() => client.$executeRawUnsafe("PRAGMA cache_size=-16000;"))
    .catch(() => {});
  return client;
}

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma = globalForPrisma.prisma ?? createClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
