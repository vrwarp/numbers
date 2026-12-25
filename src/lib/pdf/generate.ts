import {
  ParseSpeeds,
  PDFDocument,
  PDFFont,
  PDFPage,
  PDFTextField,
  rgb,
  StandardFonts,
  type PDFField,
} from "pdf-lib";
import { paginateItems } from "./paginate";
import { applyQrStamp, qrMatrix } from "./qr";
import { embedCjkFont } from "./fonts";
import { savePrintable } from "./save";
import { flattenStencilShading } from "./printsafe";
import { centsToDollarString } from "@/lib/money";
import type { FieldAnchor, SignaturePlacement } from "@/lib/esign/placement";

/**
 * The official CFCC "Invoice Payment / Expense Reimbursement Form" is a
 * fillable AcroForm PDF (bundled at assets/cfcc-form-template.pdf). Its table
 * holds 13 line-item rows per page; larger claims produce multiple filled
 * form pages. We fill the named fields, flatten each page so the values are
 * baked in, then append every receipt as an extra page.
 *
 * Field names on the template (as authored by the church):
 *   "Make check payable to"        requester name
 *   "Mail check to address"        address line 1
 *   "Make check to address 2"      address line 2
 *   "Description QuantityRow{n}"   description, rows 1..13
 *   "Description QuantityRow{n}_2" quantity (left blank — one row per receipt)
 *   "AmountRow{n}"                 amount
 *   "For Ministry  EventRow{n}"    ministry / event  (note the double space)
 *   "TotalAmount"                  grand total cell
 *   "Requestor Name" / "Request Date"   printed name + date (signature stays blank)
 */

const PAGE = { width: 612, height: 792 } as const;

export interface PdfLineItem {
  description: string;
  amountCents: number;
  ministry: string;
}

export interface PdfReceipt {
  data: Buffer | Uint8Array;
  mimeType: string;
  originalName: string;
  /** Optional user-written description, appended to the page label. */
  note?: string;
}

export interface ClaimPdfInput {
  requesterName: string;
  requesterAddress: string;
  /** Pre-formatted date string, e.g. "07/03/2026". */
  dateString: string;
  items: PdfLineItem[];
  receipts: PdfReceipt[];
  /** The blank CFCC AcroForm template. */
  templateBytes: Uint8Array;
  /**
   * Row capacity of `templateBytes` — pass when filling a large-row variant
   * (loadTemplateForRows pairs the two). Defaults to the official form's 13.
   */
  rowsPerPage?: number;
  /**
   * Capability URL of this claim's own packet (/c/<publicToken>). When set,
   * every form page gets a QR stamp beside the (narrowed) note box linking
   * back to the latest generated version; omitted (e.g. PUBLIC_BASE_URL not
   * configured) the pages are unchanged.
   */
  selfLinkUrl?: string;
  /**
   * The requestor's hand-drawn signature, click-placed on the form during the
   * submit ceremony (docs/ESIGN_DESIGN.md — click-to-stamp). Stamped at the
   * chosen coordinates on the first form page, INSIDE the hash-bound bytes the
   * submission freezes. Omitted → blank signature line (generation / classic
   * print-and-wet-sign flow).
   */
  requestorSignature?: { png: Uint8Array; placement: SignaturePlacement };
}

/** Usable text box inside a field widget, after pdf-lib's border+padding inset. */
interface FieldBounds {
  width: number;
  height: number;
}

// pdf-lib refuses to auto-size below 4pt; same floor for our best-effort fallback.
const MIN_FONT_SIZE = 4;

/**
 * Item-row field height on the official 13-row table. The large-row template
 * variants (scripts/make-row-variants.mjs) keep the same field names but
 * stretch each row over 13/N of the table — row values scale their design
 * font size by that same factor so the taller cells aren't left with tiny
 * text adrift in whitespace. The cap keeps the grown text the size of the
 * form's own printed text (its name/date fields are 10pt) rather than blowing
 * short values up out of proportion. On the official template the factor is 1
 * and output is unchanged.
 */
const OFFICIAL_ROW_FIELD_HEIGHT = 17.76;
const VARIANT_ROW_MAX_FONT_SIZE = 10;

/**
 * pdf-lib's default parse yields through a ≥1 ms timer every 100 objects —
 * dead time that dominates loading a 200 KB form. This still yields on large
 * documents, just far less often.
 */
export const PDF_PARSE = { parseSpeed: ParseSpeeds.Fast } as const;

/**
 * Fitting measures the same strings over and over (each candidate size, each
 * growing line, the same ministry on every row), and a CJK measurement is a
 * full OpenType layout. Width is exactly linear in size, so remember it at the
 * 1000-unit em. Weakly keyed: the memo dies with its document's font.
 */
const emWidths = new WeakMap<PDFFont, Map<string, number>>();

function textWidth(font: PDFFont, text: string, size: number): number {
  let widths = emWidths.get(font);
  if (!widths) emWidths.set(font, (widths = new Map()));
  let width = widths.get(text);
  if (width === undefined) widths.set(text, (width = font.widthOfTextAtSize(text, 1000)));
  return width * (size / 1000);
}

/** The font's encodable code points; the CJK face has ~45k, so build it once. */
const charsets = new WeakMap<PDFFont, Set<number>>();

function charsetOf(font: PDFFont): Set<number> {
  let charset = charsets.get(font);
  if (!charset) charsets.set(font, (charset = new Set(font.getCharacterSet())));
  return charset;
}

/**
 * Largest font size ≤ maxSize at which `text` stays inside `bounds`.
 * Mirrors pdf-lib's field appearance layout — multiline fields wrap greedily
 * by measured word width with 1.2 × font height per line; single-line fields
 * clip anything wider than the box — so the size we pick matches what the
 * renderer will actually clip against. A plain character-count cutoff
 * mis-sizes ALL-CAPS text, whose glyphs are far wider per character.
 */
export function fittingFontSize(
  text: string,
  font: PDFFont,
  bounds: FieldBounds,
  maxSize: number,
  multiline = true
): number {
  for (let size = maxSize; size > MIN_FONT_SIZE; size--) {
    if (textFits(text, font, bounds, size, multiline)) return size;
  }
  return MIN_FONT_SIZE;
}

function textFits(
  text: string,
  font: PDFFont,
  bounds: FieldBounds,
  size: number,
  multiline: boolean
): boolean {
  if (!multiline) {
    return (
      textWidth(font, text, size) <= bounds.width &&
      font.heightAtSize(size) <= bounds.height
    );
  }
  let lines = 0;
  for (const paragraph of text.split(/[\n\f\r]/)) {
    lines += 1;
    const words = paragraph.split(" ");
    let remaining = bounds.width;
    for (let i = 0; i < words.length; i++) {
      const word = i < words.length - 1 ? `${words[i]} ` : words[i];
      const wordWidth = textWidth(font, word, size);
      remaining -= wordWidth;
      if (remaining <= 0) {
        lines += 1;
        remaining = bounds.width - wordWidth;
      }
    }
  }
  return font.heightAtSize(size) * 1.2 * lines <= bounds.height;
}

/**
 * pdf-lib renders a field containing characters its appearance font cannot
 * encode as a completely BLANK appearance — the entire value vanishes from
 * the printed form. Values that outgrow Helvetica (WinAnsi) are drawn with
 * the bundled CJK face instead (see fillFormPage); this sanitizer is the last
 * net for characters even that font lacks (e.g. emoji in a receipt note):
 * keep the encodable part and mark each dropped run with a single "…" so the
 * omission stays visible next to the attached receipt.
 */
export function toEncodableText(text: string, font: PDFFont): string {
  const charset = charsetOf(font);
  // Normalize whitespace the appearance font cannot encode BEFORE the charset
  // check: U+2028/U+2029 act as newlines, every other exotic space (tab,
  // NBSP, the ideographic space U+3000 a Chinese IME emits) becomes a plain
  // space. Without this, a value whose only non-WinAnsi character is such
  // whitespace passes as "encodable" and widthOfTextAtSize later throws —
  // blanking the field or 500ing the whole PDF.
  const normalized = text
    .replace(/[\u2028\u2029\u0085]/g, "\n")
    .replace(/[^\S\n\f\r]/g, " ");
  let out = "";
  let inDroppedRun = false;
  for (const ch of normalized) {
    if (/[\n\f\r ]/.test(ch) || charset.has(ch.codePointAt(0)!)) {
      out += ch;
      inDroppedRun = false;
    } else if (!inDroppedRun) {
      out += "…";
      inDroppedRun = true;
    }
  }
  return out === text ? text : out.replace(/[^\S\n\f\r]+/g, " ").trim();
}

/**
 * Text wrapped at measured widths with explicit newlines, so what we size is
 * exactly what pdf-lib renders. Chinese runs carry no spaces, and pdf-lib's
 * multiline layout only breaks at whitespace — an unspaced run longer than
 * the field would overflow it sideways. Whitespace-separated tokens keep
 * word-wrapping; a token wider than the field breaks per character (fine for
 * CJK, where any character is a legal break point).
 */
export function wrapTextMeasured(
  text: string,
  font: PDFFont,
  width: number,
  size: number
): string {
  const fits = (s: string) => textWidth(font, s, size) <= width;
  const lines: string[] = [];
  for (const paragraph of text.split(/[\n\f\r]/)) {
    let line = "";
    for (const token of paragraph.match(/\s+|\S+/g) ?? []) {
      if (fits(line + token.trimEnd())) {
        line += token;
      } else if (/^\s+$/.test(token)) {
        lines.push(line.trimEnd());
        line = "";
      } else if (fits(token)) {
        lines.push(line.trimEnd());
        line = token;
      } else {
        for (const ch of token) {
          if (line && !fits(line.trimEnd() + ch)) {
            lines.push(line.trimEnd());
            line = "";
          }
          line += ch;
        }
      }
    }
    lines.push(line.trimEnd());
  }
  return lines.join("\n");
}

/** fittingFontSize, but for CJK multiline values: wrap at each candidate size. */
function fitWrappedText(
  text: string,
  font: PDFFont,
  bounds: FieldBounds,
  maxSize: number
): { size: number; text: string } {
  for (let size = maxSize; size > MIN_FONT_SIZE; size--) {
    const wrapped = wrapTextMeasured(text, font, bounds.width, size);
    const lines = wrapped.split("\n").length;
    if (font.heightAtSize(size) * 1.2 * lines <= bounds.height) {
      return { size, text: wrapped };
    }
  }
  return {
    size: MIN_FONT_SIZE,
    text: wrapTextMeasured(text, font, bounds.width, MIN_FONT_SIZE),
  };
}

export async function generateClaimPdf(input: ClaimPdfInput): Promise<Uint8Array> {
  if (!input.templateBytes?.length) {
    throw new Error("CFCC form template PDF is missing");
  }
  const doc = await PDFDocument.create();
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  let cjk: PDFFont | null = null;
  const cjkFont = async () => (cjk ??= await embedCjkFont(doc));

  const pages = paginateItems(input.items, input.rowsPerPage);
  const grandTotal = input.items.reduce((s, it) => s + it.amountCents, 0);

  // Same code on every form page — solving its mask is ~10 ms, so do it once.
  const selfLinkQr = input.selfLinkUrl ? qrMatrix(input.selfLinkUrl) : undefined;

  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const filled = await fillFormPage(
      input,
      pages[pageIndex],
      pageIndex,
      pages.length,
      grandTotal,
      selfLinkQr
    );
    const [page] = await doc.copyPages(filled, [0]);
    doc.addPage(page);
  }

  const total = input.receipts.length;
  for (let start = 0; start < total; start += TRANSCODE_BATCH) {
    // Transcoding dominates a photo-heavy packet and runs off the main thread,
    // so overlap it; pages are still appended strictly in receipt order.
    const batch = await Promise.all(
      input.receipts.slice(start, start + TRANSCODE_BATCH).map(embeddableReceipt)
    );
    for (const [i, receipt] of batch.entries()) {
      await appendReceipt(doc, helv, cjkFont, receipt, start + i + 1, total);
    }
  }

  return savePrintable(doc);
}

/** Fill one copy of the template and flatten it so values are permanent. */
async function fillFormPage(
  input: ClaimPdfInput,
  items: PdfLineItem[],
  pageIndex: number,
  pageCount: number,
  grandTotalCents: number,
  selfLinkQr?: boolean[][]
): Promise<PDFDocument> {
  const tpl = await PDFDocument.load(input.templateBytes, PDF_PARSE);
  // Before anything is drawn: the form's shaded bands are Word-exported
  // stencil tiling patterns that make printer RIPs stall on this page (see
  // ./printsafe). Swapping them for the equivalent flat tint changes nothing a
  // reader sees and everything a printer has to do.
  flattenStencilShading(tpl);
  const form = tpl.getForm();
  const helv = await tpl.embedFont(StandardFonts.Helvetica);
  let cjk: PDFFont | null = null;
  // form.getTextField() re-walks and re-wraps the whole field tree per lookup.
  const fields = new Map<string, PDFField>();
  for (const field of form.getFields()) {
    if (!fields.has(field.getName())) fields.set(field.getName(), field);
  }

  // Values that don't fit their field at the design size (wide ALL-CAPS
  // descriptions, long ministry names, long addresses) shrink just enough to
  // stay inside the field rect instead of being clipped by it. Values that
  // outgrow WinAnsi (Chinese merchant names, ministries, requester names)
  // switch to the bundled CJK face — each field's appearance is generated
  // with its own font, which flatten() then bakes in.
  const setText = async (
    fieldName: string,
    rawValue: string,
    maxFontSize: number,
    growWithRowHeight = false
  ) => {
    try {
      let font = helv;
      let value = toEncodableText(rawValue, helv);
      if (value !== rawValue) {
        font = cjk ??= await embedCjkFont(tpl);
        value = toEncodableText(rawValue, font);
      }
      const field = fields.get(fieldName);
      if (!(field instanceof PDFTextField)) throw new Error("no such text field");
      const widget = field.acroField.getWidgets()[0];
      let size = maxFontSize;
      if (widget) {
        const rect = widget.getRectangle();
        const inset = ((widget.getBorderStyle()?.getWidth() ?? 0) + 1) * 2;
        const bounds = { width: rect.width - inset, height: rect.height - inset };
        if (growWithRowHeight && rect.height > OFFICIAL_ROW_FIELD_HEIGHT) {
          maxFontSize = Math.min(
            VARIANT_ROW_MAX_FONT_SIZE,
            Math.round(maxFontSize * (rect.height / OFFICIAL_ROW_FIELD_HEIGHT))
          );
        }
        if (font !== helv && field.isMultiline()) {
          // pdf-lib only wraps at whitespace — pre-wrap unspaced CJK runs at
          // measured widths so the sized text is exactly what gets rendered.
          ({ size, text: value } = fitWrappedText(value, font, bounds, maxFontSize));
        } else {
          size = fittingFontSize(value, font, bounds, maxFontSize, field.isMultiline());
        }
      }
      field.setFontSize(size);
      field.setText(value);
      field.updateAppearances(font);
    } catch {
      // Field missing on a customized template — value is simply omitted.
      console.warn(`PDF template is missing field "${fieldName}"`);
    }
  };

  await setText("Make check payable to", input.requesterName, 10);
  const [addr1, addr2] = splitAddress(input.requesterAddress);
  await setText("Mail check to address", addr1, 10);
  await setText("Make check to address 2", addr2, 10);

  for (const [i, item] of items.entries()) {
    const row = i + 1;
    await setText(`Description QuantityRow${row}`, item.description, 8, true);
    await setText(`AmountRow${row}`, centsToDollarString(item.amountCents), 9, true);
    await setText(`For Ministry  EventRow${row}`, item.ministry, 8, true);
  }

  const isLastPage = pageIndex === pageCount - 1;
  await setText(
    "TotalAmount",
    isLastPage ? centsToDollarString(grandTotalCents) : "(continued)",
    10
  );
  if (pageCount > 1) {
    await setText("For Ministry  EventTotal", `Page ${pageIndex + 1} of ${pageCount}`, 8);
  }

  await setText("Requestor Name", input.requesterName, 10);
  await setText("Request Date", input.dateString, 10);
  // "Approved by" and "For Treasurer use only" stay blank here — the approver's
  // ink is stamped on the certificate delivery copy after approval (the packet
  // bytes are frozen under signature by then; see the certificate route).

  // Untouched fields keep their (empty) template appearances; the fields we
  // set were regenerated above, each with the font that can encode its value.
  form.flatten();

  // Stamped AFTER flattening so the QR (and the narrowed note box that makes
  // room for it) is plain page content like the baked field values; every
  // form page carries it so any sheet of a multi-page claim can be scanned.
  if (input.selfLinkUrl) {
    applyQrStamp(tpl.getPage(0), input.selfLinkUrl, helv, selfLinkQr);
  }
  // The requestor's click-placed signature (page 0 only; multi-page packets
  // sign on the first form page).
  if (input.requestorSignature?.png.length && pageIndex === 0) {
    await stampSignatureAt(tpl, tpl.getPage(0), input.requestorSignature.png, input.requestorSignature.placement);
  }
  return tpl;
}

interface TemplateGeometry {
  pageW: number;
  pageH: number;
  /** First-widget rect + quadding of a named text field; null when absent. */
  field(name: string): TemplateFieldInfo | null;
}

export interface TemplateFieldInfo {
  rect: { x: number; y: number; width: number; height: number };
  quadding: number;
}

/**
 * Parsing the 200 KB form just to read a few rects is most of the cost of
 * placing a stamp. Weakly keyed on the byte array: loadTemplate hands out one
 * stable array per bundled form and a fresh one for a configured TEMPLATE_PDF,
 * so an edited custom form is always re-measured.
 */
const geometries = new WeakMap<Uint8Array, Promise<TemplateGeometry>>();

export function templateGeometry(templateBytes: Uint8Array): Promise<TemplateGeometry> {
  let geometry = geometries.get(templateBytes);
  if (!geometry) {
    geometry = readTemplateGeometry(templateBytes);
    geometries.set(templateBytes, geometry);
    geometry.catch(() => geometries.delete(templateBytes));
  }
  return geometry;
}

async function readTemplateGeometry(templateBytes: Uint8Array): Promise<TemplateGeometry> {
  const tpl = await PDFDocument.load(templateBytes, PDF_PARSE);
  const page = tpl.getPage(0);
  const infos = new Map<string, TemplateFieldInfo>();
  try {
    for (const field of tpl.getForm().getFields()) {
      if (!(field instanceof PDFTextField) || infos.has(field.getName())) continue;
      // Per field: one malformed widget must not hide the anchors after it.
      try {
        const rect = field.acroField.getWidgets()[0]?.getRectangle();
        if (rect) infos.set(field.getName(), { rect, quadding: field.acroField.getQuadding() ?? 0 });
      } catch {
        // unreadable field — callers use their fallbacks
      }
    }
  } catch {
    // customized template with an unreadable form — same fallbacks
  }
  return {
    pageW: page.getWidth(),
    pageH: page.getHeight(),
    field: (name) => infos.get(name) ?? null,
  };
}

/**
 * The CFCC form's "(Signature)" lines have NO AcroForm field — they sit to
 * the LEFT of the "Name (Please print)" field on the same baseline. The
 * default click-to-stamp anchor for a role is derived from that name field's
 * rect: bottom-left on the signature column. Returned as a page-normalized
 * placement (docs/ESIGN_DESIGN.md — click-to-stamp) so the UI can seed the
 * draggable stamp on the right line and the user just confirms.
 */
export async function signatureAnchor(
  templateBytes: Uint8Array,
  role: "requestor" | "approver"
): Promise<SignaturePlacement> {
  const { pageW, pageH, field } = await templateGeometry(templateBytes);
  // A customized template may lack the field — fall back to the 612×792 constants.
  const y =
    field(role === "requestor" ? "Requestor Name" : "Approver Name")?.rect.y ??
    (role === "requestor" ? 182 : 129);
  return { page: 0, xRatio: 96 / pageW, yRatio: y / pageH, widthRatio: 144 / pageW };
}

/**
 * Page-normalized rect of a named text field on the first template page — used
 * by the click-to-stamp preview to show the printed name/date landing where the
 * certificate route bakes them. Returns null for a customized template that
 * dropped the field.
 */
export async function fieldAnchor(
  templateBytes: Uint8Array,
  fieldName: string
): Promise<FieldAnchor | null> {
  const { pageW, pageH, field } = await templateGeometry(templateBytes);
  const rect = field(fieldName)?.rect;
  if (!rect) return null;
  return {
    xRatio: rect.x / pageW,
    yRatio: rect.y / pageH,
    widthRatio: rect.width / pageW,
    heightRatio: rect.height / pageH,
  };
}

/**
 * Draw a hand-drawn signature PNG at a page-normalized placement (bottom-left
 * origin). Width follows widthRatio; height preserves the image's aspect.
 */
export async function stampSignatureAt(
  doc: PDFDocument,
  page: PDFPage,
  png: Uint8Array,
  placement: SignaturePlacement
): Promise<void> {
  const image = await doc.embedPng(png);
  const pageW = page.getWidth();
  const pageH = page.getHeight();
  const w = placement.widthRatio * pageW;
  const h = w * (image.height / image.width);
  page.drawImage(image, {
    x: placement.xRatio * pageW,
    y: placement.yRatio * pageH,
    width: w,
    height: h,
  });
}

/** Split a one-line mailing address across the form's two address lines. */
export function splitAddress(address: string): [string, string] {
  const trimmed = address.trim();
  if (trimmed.length <= 45) return [trimmed, ""];
  // Prefer to break at the comma closest to the middle.
  const commas = [...trimmed.matchAll(/,/g)].map((m) => m.index!);
  if (commas.length > 0) {
    const mid = trimmed.length / 2;
    const best = commas.reduce((a, b) => (Math.abs(a - mid) <= Math.abs(b - mid) ? a : b));
    return [trimmed.slice(0, best + 1).trim(), trimmed.slice(best + 1).trim()];
  }
  const space = trimmed.lastIndexOf(" ", 45);
  if (space === -1) return [trimmed.slice(0, 45), trimmed.slice(45)];
  return [trimmed.slice(0, space), trimmed.slice(space + 1)];
}

/** Decoded photos are tens of MB each, so bound how many are open at once. */
const TRANSCODE_BATCH = 4;

/**
 * pdf-lib embeds only PNG/JPEG; stored receipt images are WebP now — transcode
 * anything else to JPEG first (dynamic import: sharp is server-only native code).
 */
async function embeddableReceipt(receipt: PdfReceipt): Promise<PdfReceipt> {
  if (["application/pdf", "image/png", "image/jpeg"].includes(receipt.mimeType)) return receipt;
  const sharp = (await import("sharp")).default;
  return {
    ...receipt,
    data: await sharp(receipt.data).jpeg({ quality: 85 }).toBuffer(),
    mimeType: "image/jpeg",
  };
}

async function appendReceipt(
  doc: PDFDocument,
  helv: PDFFont,
  cjkFont: () => Promise<PDFFont>,
  receipt: PdfReceipt,
  index: number,
  total: number
): Promise<void> {
  const bytes = receipt.data instanceof Buffer ? new Uint8Array(receipt.data) : receipt.data;

  if (receipt.mimeType === "application/pdf") {
    const src = await PDFDocument.load(bytes, { ignoreEncryption: true, ...PDF_PARSE });
    const copied = await doc.copyPages(src, src.getPageIndices());
    for (const p of copied) doc.addPage(p);
    return;
  }

  const image =
    receipt.mimeType === "image/png" ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
  const page = doc.addPage([PAGE.width, PAGE.height]);
  const margin = 36;
  const maxW = PAGE.width - margin * 2;
  const maxH = PAGE.height - margin * 2 - 20; // leave room for the label
  const scale = Math.min(maxW / image.width, maxH / image.height, 1);
  const w = image.width * scale;
  const h = image.height * scale;
  // drawText has no clipping — a long file name or note would run past the
  // page edge, so shrink a little and then truncate with an ellipsis.
  const rawLabel = `Receipt ${index} of ${total} — ${receipt.originalName}${
    receipt.note ? ` — ${receipt.note}` : ""
  }`;
  const font = toEncodableText(rawLabel, helv) === rawLabel ? helv : await cjkFont();
  let label = toEncodableText(rawLabel, font);
  let labelSize = 9;
  while (labelSize > 7 && font.widthOfTextAtSize(label, labelSize) > maxW) labelSize--;
  if (font.widthOfTextAtSize(label, labelSize) > maxW) {
    while (label.length > 0 && font.widthOfTextAtSize(`${label}…`, labelSize) > maxW) {
      label = label.slice(0, -1);
    }
    label += "…";
  }
  page.drawText(label, {
    x: margin,
    y: PAGE.height - margin + 6,
    size: labelSize,
    font,
    color: rgb(0.3, 0.3, 0.3),
  });
  page.drawImage(image, {
    x: (PAGE.width - w) / 2,
    y: PAGE.height - margin - 14 - h,
    width: w,
    height: h,
  });
}
