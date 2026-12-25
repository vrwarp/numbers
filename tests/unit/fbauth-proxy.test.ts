import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { SESSION_COOKIE } from "@/lib/session";
import { LOCALE_COOKIE } from "@/lib/locales";

vi.mock("@/lib/config", async (original) => ({
  ...(await original<typeof import("@/lib/config")>()),
  firebaseAuthUpstreamHost: () => "demo.firebaseapp.com",
}));

afterEach(() => vi.unstubAllGlobals());

async function upstreamCookie(cookie: string): Promise<string | null> {
  const { GET } = await import("@/app/fbauth/[...path]/route");
  const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => new Response("ok"));
  vi.stubGlobal("fetch", fetchMock);
  const req = new NextRequest("https://numbers.example/fbauth/auth/handler", {
    headers: { cookie },
  });
  await GET(req, { params: Promise.resolve({ path: ["auth", "handler"] }) });
  return new Headers(fetchMock.mock.calls[0][1].headers).get("cookie");
}

describe("Firebase auth proxy", () => {
  it("keeps our own cookies here and returns the helper's to it", async () => {
    expect(
      await upstreamCookie(`${SESSION_COOKIE}=secret; helper=a=b; ${LOCALE_COOKIE}=en`)
    ).toBe("helper=a=b");
  });

  it("sends no cookie header when only ours exist", async () => {
    expect(await upstreamCookie(`${SESSION_COOKIE}=secret`)).toBeNull();
  });
});
