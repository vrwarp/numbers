import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as getManifest } from "@/app/manifest.webmanifest/route";
import {
  PWA_INSTALL_EVENT,
  isPwaInstallAvailable,
  openPwaInstall,
  setPwaInstallAvailable,
  subscribePwaInstallAvailability,
  type OpenPwaInstallDetail,
} from "@/lib/pwa-install";

describe("manifest.webmanifest", () => {
  afterEach(() => {
    delete process.env.CANARY;
  });

  it("declares a stable manifest id for Chromium Web Install API", async () => {
    const res = getManifest();
    expect(res.headers.get("content-type")).toBe("application/manifest+json");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.id).toBe("/");
    expect(body.start_url).toBe("/");
    expect(body.display).toBe("standalone");
  });
});

describe("pwa-install event bus", () => {
  afterEach(() => {
    setPwaInstallAvailable(false);
    vi.unstubAllGlobals();
  });

  it("tracks availability and notifies subscribers on changes", () => {
    const target = new EventTarget();
    vi.stubGlobal("window", target);

    const seen: boolean[] = [];
    const unsubscribe = subscribePwaInstallAvailability((val) => seen.push(val));

    expect(isPwaInstallAvailable()).toBe(false);
    setPwaInstallAvailable(true);
    expect(isPwaInstallAvailable()).toBe(true);
    // Repeated identical values do not fire duplicate notifications.
    setPwaInstallAvailable(true);
    setPwaInstallAvailable(false);
    expect(isPwaInstallAvailable()).toBe(false);
    expect(seen).toEqual([true, false]);

    unsubscribe();
    setPwaInstallAvailable(true);
    expect(seen).toEqual([true, false]);
  });

  it("dispatches openPwaInstall with detail payload", () => {
    const target = new EventTarget();
    vi.stubGlobal("window", target);

    const received: OpenPwaInstallDetail[] = [];
    target.addEventListener(PWA_INSTALL_EVENT, (e) => {
      received.push((e as CustomEvent<OpenPwaInstallDetail>).detail);
    });

    openPwaInstall();
    openPwaInstall({ howTo: true, force: true });

    expect(received).toEqual([{}, { howTo: true, force: true }]);
  });
});
