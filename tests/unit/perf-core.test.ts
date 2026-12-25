import fs from "fs";
import os from "os";
import path from "path";
import * as React from "react";
import { renderToString } from "react-dom/server";
import { NextIntlClientProvider, useTranslations } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../messages/en.json";
import MergeMessages from "@/i18n/MergeMessages";
import { BASE_MESSAGES, pickMessages } from "@/i18n/client-messages";
import { configValue } from "@/lib/config-file";
import { isValidTimeZone } from "@/lib/timezone";
import { GET as icon } from "@/app/icon-192.png/route";
import { GET as bigIcon } from "@/app/icon-512.png/route";
import { GET as touchIcon } from "@/app/apple-touch-icon.png/route";

const request = (tag?: string) =>
  new Request("http://localhost/x", tag ? { headers: { "if-none-match": tag } } : undefined);

afterEach(() => {
  delete process.env.CANARY;
  vi.unstubAllGlobals();
});

describe("brand icons", () => {
  it.each([
    ["icon-192", icon],
    ["icon-512", bigIcon],
    ["apple-touch-icon", touchIcon],
  ] as const)("%s revalidates with a bodyless 304 until its bytes change", async (_name, get) => {
    const first = await get(request());
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("image/png");
    expect(first.headers.get("cache-control")).toBe("public, max-age=300, must-revalidate");
    expect((await first.arrayBuffer()).byteLength).toBeGreaterThan(0);
    const etag = first.headers.get("etag")!;

    for (const tag of [etag, `W/${etag}`, `"other", ${etag}`]) {
      const again = await get(request(tag));
      expect(again.status).toBe(304);
      expect(again.headers.get("etag")).toBe(etag);
      expect((await again.arrayBuffer()).byteLength).toBe(0);
    }

    process.env.CANARY = "1";
    const repainted = await get(request(etag));
    expect(repainted.status).toBe(200);
    expect(repainted.headers.get("etag")).not.toBe(etag);
  });
});

describe("MergeMessages", () => {
  it("adds a scope's namespaces to the inherited ones", () => {
    // Vitest compiles app .tsx with the classic JSX runtime.
    vi.stubGlobal("React", React);
    const Probe = () =>
      React.createElement(
        "p",
        null,
        `${useTranslations("Common")("save")}|${useTranslations("Positions.builtin")("finance")}`
      );
    const html = renderToString(
      React.createElement(
        NextIntlClientProvider,
        {
          locale: "en",
          timeZone: "UTC",
          messages: pickMessages(en, BASE_MESSAGES) as never,
          children: React.createElement(MergeMessages, {
            messages: pickMessages(en, ["Positions.builtin"]),
            children: React.createElement(Probe),
          }),
        }
      )
    );
    expect(html).toBe(`<p>${en.Common.save}|${en.Positions.builtin.finance}</p>`);
  });
});

describe("config lookups", () => {
  let dir: string;
  const previous = process.env.DATA_DIR;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "numbers-config-"));
    process.env.DATA_DIR = dir;
    process.env.PERF_CORE_KEY = "from-env";
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previous;
    delete process.env.PERF_CORE_KEY;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("follows the file appearing and disappearing without a restart", () => {
    const file = path.join(dir, "config.json");
    expect(configValue("PERF_CORE_KEY")).toBe("from-env");
    fs.writeFileSync(file, JSON.stringify({ PERF_CORE_KEY: "from-file" }));
    expect(configValue("PERF_CORE_KEY")).toBe("from-file");
    fs.rmSync(file);
    expect(configValue("PERF_CORE_KEY")).toBe("from-env");
  });

  it("validates a repeated zone once, and still rejects bad ones", () => {
    const spy = vi.spyOn(Intl, "DateTimeFormat");
    try {
      expect(isValidTimeZone("America/Denver")).toBe(true);
      expect(isValidTimeZone("America/Denver")).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(isValidTimeZone("Not/AZone")).toBe(false);
      expect(isValidTimeZone("Not/AZone")).toBe(false);
      expect(isValidTimeZone("America/Denver")).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
