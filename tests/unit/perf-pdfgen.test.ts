import { describe, expect, it } from "vitest";
import { inflateSync } from "node:zlib";
import { PDFDocument, PDFRawStream, decodePDFRawStream } from "pdf-lib";
import sharp from "sharp";
import { embedCjkFont } from "@/lib/pdf/fonts";
import {
  fieldAnchor,
  generateClaimPdf,
  signatureAnchor,
  templateGeometry,
  toEncodableText,
} from "@/lib/pdf/generate";
import { loadTemplateBytes, loadTemplateForRows } from "@/lib/pdf/loadTemplate";
import { savePrintable } from "@/lib/pdf/save";

/** Every inflatable stream of a saved PDF, as latin1. */
function streams(bytes: Uint8Array): string {
  const buf = Buffer.from(bytes);
  const raw = buf.toString("latin1");
  let out = "";
  const re = /stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length;
    const end = raw.indexOf("endstream", start);
    if (end === -1) continue;
    try {
      out += inflateSync(buf.subarray(start, end)).toString("latin1");
    } catch {
      // not a flate stream
    }
  }
  return out;
}

async function drawn(text: string): Promise<string> {
  const doc = await PDFDocument.create();
  const font = await embedCjkFont(doc);
  doc.addPage([200, 200]).drawText(text, { x: 10, y: 100, size: 12, font });
  return streams(await savePrintable(doc));
}

describe("shared CJK face", () => {
  it("embeds one subset per document, however many callers ask", async () => {
    const doc = await PDFDocument.create();
    const [a, b] = await Promise.all([embedCjkFont(doc), embedCjkFont(doc)]);
    expect(a).toBe(b);
    expect(await embedCjkFont(await PDFDocument.create())).not.toBe(a);
  });

  it("never lets one document's code points reach another's ToUnicode map", async () => {
    // U+2F08 (Kangxi radical) and U+4EBA are the same glyph in the face.
    expect(await drawn("\u2f08")).toContain("<2F08>");
    const second = await drawn("\u4eba");
    expect(second).toContain("<4EBA>");
    expect(second).not.toContain("<2F08>");
  });

  it("still marks characters even the CJK face lacks", async () => {
    const font = await embedCjkFont(await PDFDocument.create());
    expect(toEncodableText("愛宴 😀😀 食材", font)).toBe("愛宴 … 食材");
    expect(toEncodableText("愛宴 😀 食材", font)).toBe("愛宴 … 食材");
  });
});

describe("template reuse", () => {
  it("serves a bundled form as one stable array that filling does not mutate", async () => {
    const before = await loadTemplateForRows(3);
    const copy = new Uint8Array(before.bytes);
    await generateClaimPdf({
      requesterName: "陳恩典",
      requesterAddress: "1 Main St",
      dateString: "07/18/2026",
      items: [{ description: "愛宴", amountCents: 100, ministry: "General" }],
      receipts: [],
      templateBytes: before.bytes,
      rowsPerPage: before.rowsPerPage,
    });
    const after = await loadTemplateForRows(3);
    expect(after.bytes).toBe(before.bytes);
    expect(Buffer.from(after.bytes).equals(Buffer.from(copy))).toBe(true);
  });

  it("measures a form once and reports the fields' own geometry", async () => {
    const bytes = await loadTemplateBytes();
    expect(templateGeometry(bytes)).toBe(templateGeometry(bytes));
    const rect = (await PDFDocument.load(bytes))
      .getForm()
      .getTextField("Approver Name")
      .acroField.getWidgets()[0]
      .getRectangle();
    expect((await signatureAnchor(bytes, "approver")).yRatio).toBe(rect.y / 792);
    expect((await fieldAnchor(bytes, "Approver Name"))?.xRatio).toBe(rect.x / 612);
    expect(await fieldAnchor(bytes, "No such field")).toBeNull();
  });
});

it("keeps receipt pages in claim order when transcoding overlaps", async () => {
  // Distinct widths; the first is by far the slowest to transcode.
  const widths = [2400, 40, 60, 80, 100, 120];
  const receipts = await Promise.all(
    widths.map(async (width) => ({
      data: await sharp({ create: { width, height: 50, channels: 3, background: "#888" } })
        .webp()
        .toBuffer(),
      mimeType: "image/webp",
      originalName: `${width}.webp`,
    }))
  );
  const { bytes, rowsPerPage } = await loadTemplateForRows(1);
  const doc = await PDFDocument.load(
    await generateClaimPdf({
      requesterName: "Grace Chen",
      requesterAddress: "1 Main St",
      dateString: "07/18/2026",
      items: [{ description: "x", amountCents: 100, ministry: "General" }],
      receipts,
      templateBytes: bytes,
      rowsPerPage,
    })
  );
  const labels = doc
    .getPages()
    .slice(1)
    .map((page) => {
      const contents = page.node.normalizedEntries().Contents!.asArray();
      const text = contents
        .map((ref) => doc.context.lookup(ref))
        .filter((s): s is PDFRawStream => s instanceof PDFRawStream)
        .map((s) => Buffer.from(decodePDFRawStream(s).decode()).toString("latin1"))
        .join("");
      const hex = [...text.matchAll(/<([0-9A-F]+)> Tj/g)].map((m) => m[1]).join("");
      return Buffer.from(hex, "hex").toString("latin1");
    });
  expect(labels).toHaveLength(widths.length);
  labels.forEach((label, i) => {
    expect(label).toContain(`Receipt ${i + 1} of ${widths.length}`);
    expect(label).toContain(`${widths[i]}.webp`);
  });
});

it("keeps later anchors when an earlier widget of a custom form is malformed", async () => {
  const { readFileSync } = await import("node:fs");
  const { PDFDocument, PDFName } = await import("pdf-lib");
  const { fieldAnchor } = await import("@/lib/pdf/generate");
  const original = new Uint8Array(readFileSync("assets/cfcc-form-template.pdf"));
  const doc = await PDFDocument.load(original);
  const [widget] = doc.getForm().getTextField("Make check payable to").acroField.getWidgets();
  widget.dict.delete(PDFName.of("Rect"));
  const broken = await doc.save();
  expect(await fieldAnchor(broken, "Make check payable to")).toBeNull();
  for (const name of ["Requestor Name", "Approver Name", "Approval Date"]) {
    expect(await fieldAnchor(broken, name)).toEqual(await fieldAnchor(original, name));
  }
});
