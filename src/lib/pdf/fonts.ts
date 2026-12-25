import fs from "fs/promises";
import path from "path";
import { EventEmitter } from "events";
import * as fontkit from "fontkit";
import type { PDFDocument, PDFFont } from "pdf-lib";
import { configValue } from "../config-file";

/**
 * CJK-capable font support for the generated claim packet.
 *
 * The form template's own text stays Helvetica (Standard-14, WinAnsi-only),
 * but user data — descriptions, ministry names, requester names, receipt
 * notes — can be Chinese. Those values are drawn with the bundled pan-CJK
 * Noto face below, embedded as a subset (a filled form grows by the glyphs it
 * uses, tens of KB, not the 16 MB font file).
 *
 * pdf-lib's companion @pdf-lib/fontkit mangles CJK-scale fonts when
 * subsetting (glyphs silently drop — both its CFF and TTF paths). Upstream
 * fontkit 2.x subsets them correctly but renamed Subset.encodeStream() to
 * encode(); `pdfLibFontkit` bridges that one call so pdf-lib can use modern
 * fontkit unchanged.
 */

const CJK_FONT_FILE = path.join("assets", "fonts", "NotoSansCJKtc-Regular.otf");

// One parsed face per byte array: opening the 16 MB file and expanding its
// ~45k-entry character set costs far more than drawing the handful of glyphs a
// claim uses. Keyed on the bytes, so it can only ever mirror cachedFontBytes.
const parsedFonts = new WeakMap<Uint8Array, any>();

function parsedFont(bytes: Uint8Array): any {
  let font = parsedFonts.get(bytes);
  if (!font) {
    font = fontkit.create(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    // fontkit memoizes these on whichever object they are first read from;
    // touch them here so every document's view (below) inherits them.
    void font.characterSet;
    void font.bbox;
    parsedFonts.set(bytes, font);
  }
  return font;
}

const pdfLibFontkit = {
  create(bytes: Uint8Array) {
    // Bridging two libraries' private font interfaces — typed as any on purpose.
    // The document gets its own view of the shared parse: decoded tables are
    // inherited, but glyph objects (which remember the first code point they
    // were looked up by, and feed the PDF's ToUnicode map) never cross documents.
    const font = Object.create(parsedFont(bytes)) as any;
    font._glyphs = {};
    const createSubset = font.createSubset.bind(font);
    font.createSubset = () => {
      const subset = createSubset();
      subset.encodeStream = () => {
        const stream = new EventEmitter();
        queueMicrotask(() => {
          try {
            stream.emit("data", subset.encode());
            stream.emit("end");
          } catch (err) {
            stream.emit("error", err);
          }
        });
        return stream;
      };
      return subset;
    };
    return font;
  },
};

let cachedFontBytes: Uint8Array | null = null;

/** Bundled pan-CJK face (CJK_FONT_PATH overrides, mirroring TEMPLATE_PDF). */
async function cjkFontBytes(): Promise<Uint8Array> {
  if (cachedFontBytes) return cachedFontBytes;
  const configured = configValue("CJK_FONT_PATH");
  if (configured) {
    try {
      cachedFontBytes = new Uint8Array(await fs.readFile(configured));
      return cachedFontBytes;
    } catch {
      console.warn(`CJK_FONT_PATH=${configured} could not be read; using bundled font`);
    }
  }
  cachedFontBytes = new Uint8Array(await fs.readFile(path.join(process.cwd(), CJK_FONT_FILE)));
  return cachedFontBytes;
}

const embedded = new WeakMap<PDFDocument, Promise<PDFFont>>();

/**
 * The CJK face embedded into `doc` as a subset. Memoized per document, so a
 * multi-claim document (batch print) carries one subset rather than one per
 * cover and stamp.
 */
export function embedCjkFont(doc: PDFDocument): Promise<PDFFont> {
  let font = embedded.get(doc);
  if (!font) {
    font = (async () => {
      doc.registerFontkit(pdfLibFontkit as unknown as Parameters<PDFDocument["registerFontkit"]>[0]);
      return doc.embedFont(await cjkFontBytes(), { subset: true });
    })();
    embedded.set(doc, font);
    font.catch(() => embedded.delete(doc));
  }
  return font;
}
