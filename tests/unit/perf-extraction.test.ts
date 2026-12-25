import { afterEach, describe, expect, it, vi } from "vitest";
import { extractReceipt } from "@/lib/ai/extract";
import { callProvider } from "@/lib/ai/providers";
import { resetRateLimiterForTests } from "@/lib/ai/throttle";
import { truncateToBytes } from "@/lib/church-context";
import { readStoredFile } from "@/lib/storage";

vi.mock("@/lib/storage", () => ({
  readStoredFile: vi.fn(async () => Buffer.from("fake-receipt-bytes")),
}));

const reply = { choices: [{ message: { content: "ok" } }] };

function stubFetch(body: unknown = reply) {
  const mock = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
  vi.stubGlobal("fetch", mock);
  return () => {
    const [, init] = mock.mock.calls[0] as unknown as [string, RequestInit];
    return init.body as string;
  };
}

const oldEnv = { ...process.env };
afterEach(() => {
  process.env = { ...oldEnv };
  vi.unstubAllGlobals();
  vi.mocked(readStoredFile).mockClear();
  resetRateLimiterForTests();
});

describe("spliced request bodies are byte-identical to JSON.stringify", () => {
  const prompt = 'say "hi"\n\\ 收据';
  const base64 = Buffer.from(Array.from({ length: 999 }, (_, i) => i % 256)).toString("base64");

  it("OpenRouter image", async () => {
    const sent = stubFetch();
    await callProvider("openrouter", "k", "m", prompt, {
      mimeType: "image/webp",
      originalName: "a.webp",
      base64,
    });
    expect(sent()).toBe(
      JSON.stringify({
        model: "m",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: `data:image/webp;base64,${base64}` } },
            ],
          },
        ],
        temperature: 0.1,
      })
    );
  });

  it("OpenRouter PDF", async () => {
    const sent = stubFetch();
    const originalName = 'odd "name" $& 收据.pdf';
    await callProvider("openrouter", "k", "m", prompt, {
      mimeType: "application/pdf",
      originalName,
      base64,
    });
    expect(JSON.parse(sent()).messages[0].content[1]).toEqual({
      type: "file",
      file: { filename: originalName, file_data: `data:application/pdf;base64,${base64}` },
    });
  });

  it("Google document, and a text-only call", async () => {
    const google = { candidates: [{ content: { parts: [{ text: "ok" }] } }] };
    let sent = stubFetch(google);
    await callProvider("google", "k", "m", prompt, {
      mimeType: "application/pdf",
      originalName: "a.pdf",
      base64,
    });
    expect(sent()).toBe(
      JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              { text: prompt },
              { inline_data: { mime_type: "application/pdf", data: base64 } },
            ],
          },
        ],
        generationConfig: { temperature: 0.1 },
      })
    );
    sent = stubFetch(google);
    await callProvider("google", "k", "m", prompt);
    expect(JSON.parse(sent()).contents[0].parts).toEqual([{ text: prompt }]);
  });
});

describe("documents are read only once a rate slot is granted", () => {
  const receipt = {
    id: "r1",
    filePath: "x/r1.jpg",
    mimeType: "image/jpeg",
    originalName: "costco.jpg",
  };

  it("holds no file while queued behind the RPM budget", async () => {
    process.env.AI_MOCK = "0";
    process.env.AI_PROVIDER = "openrouter";
    process.env.OPENROUTER_API_KEY = "k";
    process.env.AI_RPM_TARGET = "1";
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          const content =
            '{"merchant":"M","purchaseDate":null,"totalAmount":1,"refundAmount":0,"summary":"s"}';
          return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
        })
      );
      const first = extractReceipt(receipt);
      const second = extractReceipt({ ...receipt, id: "r2" });
      await first;
      expect(readStoredFile).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await second).result.receiptId).toBe("r2");
      expect(readStoredFile).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports an unreadable file with the same message as before", async () => {
    process.env.AI_MOCK = "0";
    process.env.AI_PROVIDER = "openrouter";
    process.env.OPENROUTER_API_KEY = "k";
    vi.mocked(readStoredFile).mockRejectedValueOnce(new Error("ENOENT"));
    await expect(extractReceipt(receipt)).rejects.toThrow("Could not read receipt file: ENOENT");
  });
});

describe("truncateToBytes", () => {
  it("matches a code-point walk at every cut position", () => {
    const text = "aé收😀 z\u{1F468}\u200D\u{1F469}字";
    const walk = (max: number) => {
      let bytes = 0;
      let out = "";
      for (const ch of text) {
        const n = Buffer.byteLength(ch, "utf8");
        if (bytes + n > max) break;
        bytes += n;
        out += ch;
      }
      return out;
    };
    for (let max = 0; max <= Buffer.byteLength(text) + 1; max++) {
      expect(truncateToBytes(text, max)).toBe(walk(max));
    }
  });
});
