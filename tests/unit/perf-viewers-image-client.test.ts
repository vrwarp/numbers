import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  prepareImageUpload,
  renderTransformedImage,
  UPLOAD_MAX_EDGE,
} from "@/lib/image-client";

// The module is DOM-only; these fakes record the work it asks the browser for.
let decodes = 0;
let encoded: { width: number; height: number; quality: number }[] = [];
let canvases: { width: number; height: number }[] = [];
let natural = { w: 3000, h: 4000 };

class FakeImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  get naturalWidth() {
    return natural.w;
  }
  get naturalHeight() {
    return natural.h;
  }
  set src(_url: string) {
    decodes++;
    queueMicrotask(() => this.onload?.());
  }
}

beforeEach(() => {
  decodes = 0;
  encoded = [];
  canvases = [];
  natural = { w: 3000, h: 4000 };
  vi.stubGlobal("Image", FakeImage);
  vi.stubGlobal("document", {
    createElement: () => {
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({ translate() {}, rotate() {}, scale() {}, drawImage() {} }),
        toBlob(cb: (b: Blob) => void, type: string, quality: number) {
          encoded.push({ width: canvas.width, height: canvas.height, quality });
          queueMicrotask(() => cb(new Blob(["jpeg"], { type })));
        },
      };
      canvases.push(canvas);
      return canvas;
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

const photo = () => new File(["original"], "receipt.jpg", { type: "image/jpeg" });

describe("client image pipeline cost", () => {
  it("renders an edited photo once, already at the upload cap", async () => {
    const file = photo();
    const edited = await renderTransformedImage(file, { rotate: 90 });
    const upload = await prepareImageUpload(file, edited);

    expect(decodes).toBe(1);
    expect(encoded).toEqual([{ width: UPLOAD_MAX_EDGE, height: 1200, quality: 0.9 }]);
    expect(upload.name).toBe("receipt.jpg");
    expect(upload.type).toBe("image/jpeg");
    expect(upload.size).toBe(edited.size);
  });

  it("never upscales a crop smaller than the cap", async () => {
    await renderTransformedImage(photo(), {
      rotate: 0,
      crop: { left: 0.1, top: 0.1, width: 0.2, height: 0.25 },
    });
    expect(encoded[0]).toMatchObject({ width: 600, height: 1000 });
  });

  it("frees every canvas once it is encoded", async () => {
    await prepareImageUpload(photo(), null);
    await renderTransformedImage(photo(), { rotate: 180 });
    expect(canvases).toHaveLength(2);
    for (const c of canvases) expect([c.width, c.height]).toEqual([0, 0]);
  });

  it("still downscales an oversized edit this module did not render", async () => {
    await prepareImageUpload(photo(), new Blob(["other"], { type: "image/jpeg" }));
    expect(encoded).toEqual([{ width: 1200, height: UPLOAD_MAX_EDGE, quality: 0.9 }]);
  });

  it("passes a photo already within the cap through untouched", async () => {
    natural = { w: 1200, h: 1600 };
    const file = photo();
    expect(await prepareImageUpload(file, null)).toBe(file);
    expect(encoded).toHaveLength(0);
  });
});
