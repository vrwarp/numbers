import { afterAll, describe, expect, it, vi } from "vitest";
import { freshTestDb, removeTestDb } from "./db";

/** The startup pragmas are fire-and-forget, so a broken one is silent. */

const { dir } = freshTestDb("perf-core");

afterAll(() => removeTestDb(dir));

describe("prisma startup pragmas", () => {
  it("all reach the shared connection", async () => {
    const { prisma } = await import("@/lib/prisma");
    const read = async (name: string) => {
      const [row] = await prisma.$queryRawUnsafe<Record<string, unknown>[]>(`PRAGMA ${name}`);
      return Object.values(row)[0];
    };
    await vi.waitFor(async () => expect(Number(await read("cache_size"))).toBe(-16000));
    expect(await read("journal_mode")).toBe("wal");
    expect(Number(await read("busy_timeout"))).toBe(5000);
    expect(Number(await read("synchronous"))).toBe(2);
    await prisma.$disconnect();
  });
});
