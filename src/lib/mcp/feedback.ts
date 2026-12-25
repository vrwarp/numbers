import { prisma } from "@/lib/prisma";
import { ApiError } from "@/lib/api";
import { isAppAdmin } from "@/lib/config";
import {
  getAdminFeedback,
  setFeedbackStatus,
  feedbackScreenshotPath,
  FEEDBACK_STATUSES,
} from "@/lib/feedback/server";
import { loadFeedbackScreenshot } from "@/lib/feedback/storage";
import { shortRef } from "@/lib/feedback/types";

export interface McpScreenshot {
  mimeType: string;
  /** base64-encoded image bytes, for an MCP image content block. */
  base64: string;
}

/**
 * Feedback triage for the MCP backend (docs/MCP_DESIGN.md). SERVER ONLY.
 *
 * Feedback reports carry free-text PII, so viewing them is the same §6.3-style
 * admin read grant the admin triage UI uses (invariant 13) — every tool here
 * requires the caller to be an app-admin (verified role OR ADMIN_EMAILS,
 * honoring the A10 admin pause), on top of the token's `feedback:*` scope. The
 * list stays lean (no diagnostics); the single-report view carries the redacted
 * diagnostics the admin UI shows. Screenshot BYTES are never returned — only a
 * `hasScreenshot` flag (the image is served by its own admin route).
 */

async function requireFeedbackAdmin(userId: string): Promise<void> {
  const u = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, role: true, adminPaused: true },
  });
  if (!u || !isAppAdmin(u)) {
    throw new ApiError(
      403,
      "Viewing feedback reports requires an admin role, which this account does not have.",
      "feedbackRoleRequired"
    );
  }
}

type SummarySource = {
  id: string;
  category: string;
  situation: string;
  status: string;
  message: string;
  route: string;
  reporter: string;
  hasScreenshot: boolean;
  createdAt: string;
};

/** Triage summary — everything the queue needs, no diagnostics bundle. */
function summary(r: SummarySource) {
  return {
    id: r.id,
    ref: shortRef(r.id),
    category: r.category,
    situation: r.situation || null,
    status: r.status,
    message: r.message,
    route: r.route || null,
    reporter: r.reporter,
    hasScreenshot: r.hasScreenshot,
    createdAt: r.createdAt,
  };
}

/** `total` counts at most this many of the newest reports. */
const TOTAL_CAP = 100;

function clampLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit)) return 25;
  return Math.max(1, Math.min(100, Math.floor(limit)));
}

export async function mcpListFeedback(
  userId: string,
  opts: { status?: string; limit?: number } = {}
) {
  await requireFeedbackAdmin(userId);
  const where =
    opts.status && (FEEDBACK_STATUSES as readonly string[]).includes(opts.status)
      ? { status: opts.status }
      : {};
  const limit = clampLimit(opts.limit);
  // Deliberately without diagnosticsJson: up to 24 KB a row the list never shows.
  const rows = await prisma.feedbackReport.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: limit,
    select: {
      id: true,
      category: true,
      situation: true,
      status: true,
      message: true,
      route: true,
      screenshotPath: true,
      createdAt: true,
      user: { select: { email: true, fullName: true } },
    },
  });
  const total =
    rows.length < limit ? rows.length : Math.min(TOTAL_CAP, await prisma.feedbackReport.count({ where }));
  const reports = rows.map((r) =>
    summary({
      ...r,
      reporter: r.user.fullName || r.user.email,
      hasScreenshot: !!r.screenshotPath,
      createdAt: r.createdAt.toISOString(),
    })
  );
  return { reports, total };
}

export async function mcpGetFeedback(
  userId: string,
  id: string
): Promise<{ report: Record<string, unknown>; screenshot: McpScreenshot | null }> {
  await requireFeedbackAdmin(userId);
  const r = await getAdminFeedback(id);
  if (!r) throw new ApiError(404, "Feedback report not found.", "feedbackNotFound");
  // Full detail: summary + the redacted diagnostics + build/agent context.
  const report = {
    ...summary(r),
    buildSha: r.buildSha || null,
    locale: r.locale,
    userAgent: r.userAgent || null,
    diagnostics: r.diagnostics,
  };
  // The opt-in screenshot, when the reporter attached one — the same bytes the
  // admin triage UI serves. Returned as image bytes (never a disk path); the
  // server layer hands it back as an MCP image content block.
  let screenshot: McpScreenshot | null = null;
  if (r.hasScreenshot) {
    const rel = await feedbackScreenshotPath(id);
    const file = rel ? await loadFeedbackScreenshot(rel) : null;
    if (file) screenshot = { mimeType: file.contentType, base64: file.bytes.toString("base64") };
  }
  return { report, screenshot };
}

export async function mcpSetFeedbackStatus(userId: string, id: string, status: string) {
  await requireFeedbackAdmin(userId);
  if (!(FEEDBACK_STATUSES as readonly string[]).includes(status)) {
    throw new ApiError(400, `Status must be one of: ${FEEDBACK_STATUSES.join(", ")}.`, "feedbackInvalid");
  }
  // setFeedbackStatus throws 404 if the report is gone.
  const next = await setFeedbackStatus(id, status);
  return { id, status: next };
}
