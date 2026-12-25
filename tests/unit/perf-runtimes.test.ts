import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeScreenshot } from "@/lib/feedback/capture";
import { enqueue, flush, pendingCount } from "@/lib/feedback/outbox";
import type { FeedbackPayload } from "@/lib/feedback/types";
import { disablePushOnThisDevice, pingToken } from "@/lib/push-client";

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

const payload = (message: string): FeedbackPayload => ({
  category: "bug",
  message,
  route: "/",
  buildSha: "",
  locale: "en",
  diagnostics: null,
});

beforeEach(() => vi.stubGlobal("localStorage", memoryStorage()));
afterEach(() => vi.unstubAllGlobals());

describe("feedback outbox flush", () => {
  it("sends each report once when flushes overlap", async () => {
    enqueue(payload("a"));
    const send = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 5));
      return true;
    });
    const [first, second] = await Promise.all([flush(send), flush(send)]);
    expect(send).toHaveBeenCalledTimes(1);
    expect([first, second]).toEqual([1, 1]);
    expect(pendingCount()).toBe(0);
  });

  it("keeps a report queued while a flush is in flight, and flushes again after", async () => {
    enqueue(payload("a"));
    await flush(async () => {
      await new Promise((r) => setTimeout(r, 5));
      if (pendingCount() === 1) enqueue(payload("b"));
      return true;
    });
    expect(pendingCount()).toBe(1);
    const sent: string[] = [];
    await flush(async (p) => {
      sent.push(p.message);
      return true;
    });
    expect(sent).toEqual(["b"]);
  });
});

describe("push client", () => {
  const config = { configured: true, mock: true };

  it("shares one request between concurrent pings", async () => {
    localStorage.setItem("numbers_mock_push_token", "mock-token");
    const body = { known: true, live: true, devices: [] };
    const fetchMock = vi.fn(async () => Response.json(body));
    vi.stubGlobal("fetch", fetchMock);
    expect(await Promise.all([pingToken(config), pingToken(config)])).toEqual([body, body]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await pingToken(config);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("returns the device list the delete already carried", async () => {
    const devices = [{ id: "d2", label: "Mac", lastSeenAt: "2026-01-01", current: false }];
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: true, devices })));
    expect(await disablePushOnThisDevice(config)).toBeNull();
    localStorage.setItem("numbers_mock_push_token", "mock-token");
    expect(await disablePushOnThisDevice(config)).toEqual(devices);
  });

  it("falls back to a refetch when the delete fails", async () => {
    localStorage.setItem("numbers_mock_push_token", "mock-token");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    expect(await disablePushOnThisDevice(config)).toBeNull();
  });
});

describe("screenshot encoding", () => {
  const canvas = (supported: string[]) =>
    ({
      toDataURL: (type: string) =>
        `data:${supported.includes(type) ? type : "image/png"};base64,AA==`,
    }) as unknown as HTMLCanvasElement;

  it("prefers WebP and never lets WebKit fall through to PNG", () => {
    expect(encodeScreenshot(canvas(["image/webp", "image/jpeg"]), 0.8)).toMatch(/^data:image\/webp/);
    expect(encodeScreenshot(canvas(["image/jpeg"]), 0.8)).toMatch(/^data:image\/jpeg/);
  });
});
