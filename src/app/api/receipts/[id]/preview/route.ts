import path from "path";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireUserId, handleApi, ApiError } from "@/lib/api";
import {
  bufferBody,
  readStoredFile,
  saveReceiptFile,
  storedFileExists,
  deletePreviewCache,
  previewManifestPath,
  previewPagePath,
} from "@/lib/storage";
import { renderPdfPreviewPages } from "@/lib/pdf/preview";
import { hasRoleReadGrant } from "@/lib/roles";
import { canReadReceiptViaTeam } from "@/lib/teams-catalog";

export const runtime = "nodejs";

interface Manifest {
  pages: number;
  omitted: number;
}

interface Render {
  /** Page 1 as soon as it is encoded (the grid thumbnail needs nothing else);
   *  null if the document turned out to have no pages. */
  firstPage: Promise<Buffer | null>;
  /** Settles once every page and the manifest are on disk. */
  done: Promise<Manifest>;
}

/** Renders in progress by receipt id, so the grid thumbnail and the viewer
 *  opening the same fresh PDF share one render. Entries live only while the
 *  render runs, and callers have already passed the per-request access check. */
const rendering = new Map<string, Render>();

/** A 300-DPI page is ~30 MB of raw pixels: a grid full of fresh PDFs must not
 *  rasterize them all at once. */
const MAX_CONCURRENT_RENDERS = 2;
let activeRenders = 0;
const waitingRenders: (() => void)[] = [];

async function withRenderSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeRenders < MAX_CONCURRENT_RENDERS) activeRenders++;
  else await new Promise<void>((resolve) => waitingRenders.push(resolve));
  try {
    return await fn();
  } finally {
    // Hand the slot straight to the next waiter, or give it back.
    const next = waitingRenders.shift();
    if (next) next();
    else activeRenders--;
  }
}

function renderToCache(receipt: { id: string; userId: string; filePath: string }): Render {
  const running = rendering.get(receipt.id);
  if (running) return running;

  let gotFirstPage!: (webp: Buffer) => void;
  const page1 = new Promise<Buffer>((resolve) => (gotFirstPage = resolve));
  const done = withRenderSlot(async () => {
    const pdf = await readStoredFile(receipt.filePath);
    const preview = await renderPdfPreviewPages(pdf, async (webp, page) => {
      if (page === 1) gotFirstPage(webp);
      // Cache lives beside the ORIGINAL (owner's dir) — a role-holder
      // viewer must not fork a cache into their own uploads folder.
      await saveReceiptFile(
        receipt.userId,
        path.basename(previewPagePath(receipt.filePath, page)),
        webp
      );
    });
    const manifest: Manifest = { pages: preview.pages.length, omitted: preview.omitted };
    // Manifest last: its presence marks the cache complete.
    await saveReceiptFile(
      receipt.userId,
      path.basename(previewManifestPath(receipt.filePath)),
      Buffer.from(JSON.stringify(manifest))
    );
    // Deleted mid-render: don't leave pages of a receipt that is gone.
    if (!(await storedFileExists(receipt.filePath))) await deletePreviewCache(receipt.filePath);
    return manifest;
  }).finally(() => rendering.delete(receipt.id));

  // A failed render must reject the page-1 waiters too.
  const firstPage = Promise.race([page1, done.then(() => null)]);
  // Either half may go unawaited (each request needs only one of them).
  firstPage.catch(() => {});
  done.catch(() => {});
  const render = { firstPage, done };
  rendering.set(receipt.id, render);
  return render;
}

function webpResponse(webp: Buffer): NextResponse {
  return new NextResponse(bufferBody(webp), {
    headers: {
      "Content-Type": "image/webp",
      "Cache-Control": "private, max-age=31536000, immutable",
    },
  });
}

/**
 * Raster preview of a PDF receipt for inline display (mobile browsers won't
 * render an embedded PDF). Without ?page: returns the JSON manifest
 * {pages, omitted}. With ?page=N (1-based): returns that page as WebP.
 * Rendered once on first request and cached beside the original; the original
 * PDF is never touched, so the cache never goes stale. Auth: owner only.
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    const userId = await requireUserId();
    const { id } = await ctx.params;
    // Owner, the ratified role-read grant (docs/SEARCH_DESIGN.md §6.3), or the
    // team read grant (§6.3 team amendment) — search results must render
    // foreign PDF thumbnails for anyone whose scope shows them.
    let receipt = await prisma.receipt.findFirst({ where: { id, userId } });
    if (
      !receipt &&
      ((await hasRoleReadGrant(userId)) || (await canReadReceiptViaTeam(userId, id)))
    ) {
      receipt = await prisma.receipt.findUnique({ where: { id } });
    }
    if (!receipt) throw new ApiError(404, "Receipt not found", "receiptNotFound");
    if (receipt.mimeType !== "application/pdf") {
      throw new ApiError(400, "Preview is only available for PDF receipts", "previewPdfOnly");
    }

    const pageParam = req.nextUrl.searchParams.get("page");
    // Ensure the cache: render all pages + manifest on the first request.
    let manifest = await readStoredFile(previewManifestPath(receipt.filePath))
      .then((b) => JSON.parse(b.toString("utf8")) as Manifest)
      .catch(() => null);
    if (!manifest) {
      const render = renderToCache(receipt);
      if (pageParam === "1") {
        const webp = await render.firstPage;
        if (webp) return webpResponse(webp);
      }
      manifest = await render.done;
    }

    if (pageParam === null) {
      return NextResponse.json(manifest, {
        // Derived from the original PDF, which is never edited — the preview
        // cache (manifest included) genuinely cannot go stale.
        headers: { "Cache-Control": "private, max-age=31536000, immutable" },
      });
    }
    const page = Number(pageParam);
    if (!Number.isInteger(page) || page < 1 || page > manifest.pages) {
      throw new ApiError(400, "Invalid preview page", "invalidPreviewPage");
    }
    const webp = await readStoredFile(previewPagePath(receipt.filePath, page));
    return webpResponse(webp);
  });
}
