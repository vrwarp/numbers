import { beforeEach, expect, it, vi } from "vitest";
import { gunzipSync } from "node:zlib";
import { NextResponse } from "next/server";

const incoming = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => incoming.headers }));
vi.mock("@/auth", () => ({ currentUserId: async () => "u1" }));

import { handleApi } from "@/lib/api";

const big = { rows: Array.from({ length: 200 }, (_, i) => ({ id: i, name: "收據 receipt" })) };
const call = async (make: () => Response) => (await handleApi(async () => make())) as Response;

beforeEach(() => {
  incoming.headers = new Headers({ "accept-encoding": "gzip, deflate, br", "x-request-id": "abc" });
});

it("gzips a large JSON response and keeps its headers", async () => {
  const res = await call(() => NextResponse.json(big, { headers: { "x-extra": "1" } }));
  expect(res.headers.get("content-encoding")).toBe("gzip");
  expect(res.headers.get("vary")).toBe("accept-encoding");
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("x-request-id")).toBe("abc");
  expect(res.headers.get("x-extra")).toBe("1");
  expect(res.headers.get("content-length")).toBeNull();
  expect(JSON.parse(gunzipSync(Buffer.from(await res.arrayBuffer())).toString())).toEqual(big);
});

it("leaves small JSON, other types, encoded bodies and errors alone", async () => {
  const small = await call(() => NextResponse.json({ ok: true }));
  expect(small.headers.get("content-encoding")).toBeNull();
  expect(await small.json()).toEqual({ ok: true });

  const text = JSON.stringify(big);
  const stream = await call(
    () => new NextResponse(text, { headers: { "content-type": "application/x-ndjson" } })
  );
  expect(stream.headers.get("content-encoding")).toBeNull();
  const encoded = await call(
    () =>
      new NextResponse(text, {
        headers: { "content-type": "application/json", "content-encoding": "br" },
      })
  );
  expect(encoded.headers.get("content-encoding")).toBe("br");
  const failed = await call(() => NextResponse.json(big, { status: 409 }));
  expect(failed.headers.get("content-encoding")).toBeNull();
  expect(failed.status).toBe(409);
});

it("sends plain JSON to a client that does not take gzip", async () => {
  for (const accept of ["", "br", "gzip;q=0, identity"]) {
    incoming.headers = new Headers({ "accept-encoding": accept });
    const res = await call(() => NextResponse.json(big));
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(await res.json()).toEqual(big);
  }
});
