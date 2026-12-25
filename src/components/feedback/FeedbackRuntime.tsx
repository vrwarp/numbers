"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useModalDismiss } from "@/lib/use-modal-dismiss";
import {
  buildDiagnostics,
  encodeScreenshot,
  installCapture,
  recordNav,
  takeStashedCrash,
} from "@/lib/feedback/capture";
import { isSensitiveRoute, routeTemplate } from "@/lib/feedback/sensitive";
import { enqueue, flush } from "@/lib/feedback/outbox";
import { FEEDBACK_EVENT, type OpenFeedbackDetail } from "@/lib/feedback/open";
import type { CrashInfo, FeedbackCategory, FeedbackPayload } from "@/lib/feedback/types";
import type ScreenshotAnnotator from "./ScreenshotAnnotator";

/**
 * App-wide feedback runtime (docs/FEEDBACK_DESIGN.md), mounted like
 * NotificationsRuntime. It:
 *  - installs passive capture (breadcrumbs, request-id, error hooks) once,
 *  - flushes the offline outbox on load / reconnect,
 *  - records navigation breadcrumbs,
 *  - opens the report sheet on the `numbers:feedback` event (account menu /
 *    contextual triggers) and auto-opens after a crash-reload with the stashed
 *    crash attached.
 * The V5 sheet: one-tap category chips up front, note/diagnostics behind
 * progressive disclosure, a plain trust line, and a closed-loop confirmation.
 */

const CATEGORIES: { key: FeedbackCategory; emoji: string }[] = [
  { key: "bug", emoji: "🐞" },
  { key: "confused", emoji: "😕" },
  { key: "idea", emoji: "💡" },
];

// Optional finer tag that pre-sorts triage by area. Single-select, tap-again
// to clear — never required (a wordless category report is still a report).
const SITUATIONS = ["upload", "claim", "signing", "amount", "other"] as const;

function postFeedback(payload: FeedbackPayload): Promise<Response> {
  return fetch("/api/feedback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

const trySend = (p: FeedbackPayload) =>
  postFeedback(p)
    .then((r) => r.ok)
    .catch(() => false);

export default function FeedbackRuntime({ buildSha }: { buildSha: string }) {
  const t = useTranslations("Feedback");
  const locale = useLocale();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState<FeedbackCategory>("bug");
  const [situation, setSituation] = useState("");
  const [message, setMessage] = useState("");
  const [showNote, setShowNote] = useState(false);
  const [includeDiag, setIncludeDiag] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ ref: string; queued: boolean } | null>(null);
  const [crash, setCrash] = useState<CrashInfo | null>(null);
  const [screenshot, setScreenshot] = useState<string | null>(null);
  const [shotBusy, setShotBusy] = useState(false);
  const [annotating, setAnnotating] = useState(false);
  // Arrives with the first screenshot — there is nothing to annotate before it.
  const [Annotator, setAnnotator] = useState<typeof ScreenshotAnnotator | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  const resetForm = useCallback(() => {
    setMessage("");
    setSituation("");
    setShowNote(false);
    setIncludeDiag(true);
    setError(null);
    setDone(null);
    setCrash(null);
    setScreenshot(null);
    setAnnotating(false);
    setCategory("bug");
  }, []);

  // Install capture, flush outbox, and recover a crash-reload — once.
  useEffect(() => {
    installCapture();
    // Offline, every send is doomed: it would burn a retry (and re-serialize any
    // queued screenshot) for nothing. The "online" event picks the queue up.
    if (navigator.onLine !== false) void flush(trySend);
    const onOnline = () => void flush(trySend);
    window.addEventListener("online", onOnline);
    const stashed = takeStashedCrash();
    if (stashed) {
      resetForm();
      setCrash(stashed);
      setCategory("crash");
      setOpen(true);
    }
    return () => window.removeEventListener("online", onOnline);
  }, [resetForm]);

  // Navigation breadcrumb.
  useEffect(() => {
    recordNav(pathname || "/");
  }, [pathname]);

  // Open on the app-wide event.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<OpenFeedbackDetail>).detail || {};
      resetForm();
      // The error boundary stashes the crash then dispatches this event.
      const stashed = takeStashedCrash();
      if (stashed) {
        setCrash(stashed);
        setCategory("crash");
      } else if (detail.category) {
        setCategory(detail.category as FeedbackCategory);
      }
      setOpen(true);
    };
    window.addEventListener(FEEDBACK_EVENT, handler);
    return () => window.removeEventListener(FEEDBACK_EVENT, handler);
  }, [resetForm]);

  const close = useCallback(() => {
    if (busy) return;
    setOpen(false);
  }, [busy]);

  useModalDismiss(dialogRef, close, open);

  const sensitive = isSensitiveRoute(pathname || "/");

  // Capture the app screen behind the sheet as a WebP data URL. html-to-image
  // renders via foreignObject, so Tailwind v4's oklch colors and the same-origin
  // receipt <img>s come through. Hardened for iOS/WebKit — the flakiest engine
  // for this, and this app's primary platform (docs/FEEDBACK_DESIGN.md §5):
  //   • capture only the CURRENT viewport (translate the clone up by scroll,
  //     crop to innerWidth×innerHeight) → a small canvas that stays under
  //     WebKit's ~16M-px cap that otherwise blanks tall pages, and it frames
  //     what the user is actually looking at;
  //   • a pixel-area budget that drops pixelRatio on big/hi-dpi viewports;
  //   • a warm-up render on WebKit only (Safari rasterizes before images/fonts
  //     finish on the first call, so the first result is discarded);
  //   • the sheet is excluded via `filter` (no visibility flash).
  // Lazy-imported so the lib only loads on opt-in. Never offered on a sensitive
  // surface (guarded at the call site).
  const captureScreenshot = useCallback(async () => {
    setShotBusy(true);
    setError(null);
    try {
      const [mod, annotator] = await Promise.all([
        import("html-to-image"),
        import("./ScreenshotAnnotator"),
      ]);
      setAnnotator(() => annotator.default);
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const sx = window.scrollX;
      const sy = window.scrollY;
      const AREA_CAP = 12_000_000;
      let ratio = Math.min(2, window.devicePixelRatio || 1);
      while (vw * vh * ratio * ratio > AREA_CAP && ratio > 1) ratio = Math.max(1, ratio - 0.5);
      const opts = {
        // An <img> wholly below the viewport can't be in the crop, but the lib
        // would still download and inline it — every lazy thumbnail in a long
        // list. (Only below: dropping one above could shift visible content.)
        filter: (node: HTMLElement) =>
          node?.dataset?.feedbackSheet !== "1" &&
          !(node instanceof HTMLImageElement && node.getBoundingClientRect().top >= vh),
        backgroundColor: "#f5f5f4",
        pixelRatio: ratio,
        width: vw,
        height: vh,
        style: { transform: `translate(${-sx}px, ${-sy}px)`, transformOrigin: "top left" },
      };
      // Warm up on any WebKit engine — that's ALL iOS browsers (Apple mandates
      // WebKit, so Chrome/CriOS, Firefox/FxiOS, Edge on iOS all need it) plus
      // desktop Safari. Blink/Gecko on desktop skip the extra render.
      const ua = navigator.userAgent;
      const iOS =
        /iP(hone|od|ad)/.test(ua) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
      const desktopSafari = /Safari\//.test(ua) && !/Chrome|Chromium|Edg\//.test(ua);
      if (iOS || desktopSafari) {
        try {
          await mod.toCanvas(document.body, opts);
        } catch {
          // Warm-up failures are expected on Safari; the real capture is next.
        }
      }
      const canvas = await mod.toCanvas(document.body, opts);
      setScreenshot(encodeScreenshot(canvas, 0.82));
    } catch {
      setError(t("screenshotFailed"));
    } finally {
      setShotBusy(false);
    }
  }, [t]);

  const submit = useCallback(async () => {
    setBusy(true);
    setError(null);
    const diagnostics = includeDiag ? buildDiagnostics(pathname || "/", crash) : null;
    const payload: FeedbackPayload = {
      category,
      situation: situation || undefined,
      message: message.trim(),
      route: routeTemplate(pathname || "/"),
      buildSha,
      locale,
      diagnostics,
      // Screenshots are opt-in and never on a sensitive surface — the extra
      // guard here is belt-and-suspenders against a stale state.
      screenshot: sensitive ? undefined : screenshot ?? undefined,
    };
    try {
      const res = await postFeedback(payload);
      if (res.status === 429) {
        setError(t("rateLimited"));
        setBusy(false);
        return;
      }
      if (!res.ok) throw new Error("send failed");
      const data = (await res.json()) as { ref?: string };
      setDone({ ref: data.ref || "----", queued: false });
    } catch {
      // Offline / server down: queue it and still confirm to the user — a lost
      // report is worse than a delayed one. (The screenshot rides along in the
      // queued payload; the outbox flush re-POSTs it.)
      enqueue(payload);
      setDone({ ref: "----", queued: true });
    } finally {
      setBusy(false);
    }
  }, [category, situation, message, pathname, buildSha, locale, includeDiag, crash, screenshot, sensitive, t]);

  if (!open) return null;

  return (
    <>
      {annotating && screenshot && Annotator && (
        <Annotator
          src={screenshot}
          onDone={(url) => {
            setScreenshot(url);
            setAnnotating(false);
          }}
          onCancel={() => setAnnotating(false)}
        />
      )}
      <div
        ref={dialogRef}
        className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={t("title")}
      data-testid="feedback-sheet"
      data-feedback-sheet="1"
    >
      <div className="max-h-[92dvh] w-full max-w-md space-y-4 overflow-y-auto overscroll-contain rounded-t-2xl bg-white p-6 pb-[calc(1.5rem+env(safe-area-inset-bottom))] short:space-y-3 short:p-4 sm:rounded-2xl sm:pb-6">
        {done ? (
          <div className="text-center" data-testid="feedback-done">
            <div
              className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-full bg-emerald-50 text-2xl text-emerald-600 ring-4 ring-emerald-500/10"
              aria-hidden
            >
              ✓
            </div>
            <h3 className="text-lg font-bold">{t("thanksTitle")}</h3>
            <p className="mx-auto mt-1.5 max-w-[30ch] text-sm text-stone-500">
              {done.queued ? t("queuedBody") : t("thanksBody")}
            </p>
            {!done.queued && (
              <div className="mt-3.5 inline-flex items-center gap-2 rounded-full border border-stone-200 bg-stone-50 px-3 py-1.5">
                <span className="font-mono text-sm font-bold text-stone-700">
                  {t("reference", { ref: done.ref })}
                </span>
                <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
                  {t("statusNew")}
                </span>
              </div>
            )}
            <button type="button" className="btn-secondary mt-5 w-full py-3" onClick={close}>
              {t("done")}
            </button>
          </div>
        ) : (
          <>
            <div>
              <h3 className="text-base font-bold tracking-tight">{t("title")}</h3>
              <p className="mt-0.5 text-xs text-stone-500">
                {crash ? t("crashSubtitle") : t("subtitle")}
              </p>
            </div>

            <div className="flex flex-col gap-2" role="radiogroup" aria-label={t("title")}>
              {(crash ? [...CATEGORIES, { key: "crash" as const, emoji: "💥" }] : CATEGORIES).map(
                ({ key, emoji }) => {
                  const selected = category === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => setCategory(key)}
                      data-testid={`feedback-cat-${key}`}
                      className={`flex items-center gap-3 rounded-xl border px-3.5 py-3 text-left text-[15px] font-semibold transition ${
                        selected
                          ? "border-indigo-600 bg-indigo-50 text-indigo-800 ring-1 ring-inset ring-indigo-600"
                          : "border-stone-300 bg-white text-stone-700 hover:bg-stone-50"
                      }`}
                    >
                      <span aria-hidden className="text-lg">
                        {emoji}
                      </span>
                      {t(`category.${key}`)}
                    </button>
                  );
                }
              )}
            </div>

            {/* Optional finer tag — pre-sorts triage by area. Single-select,
                tap again to clear. Never required. */}
            <div>
              <p className="mb-1.5 text-xs text-stone-500">{t("situationPrompt")}</p>
              <div className="flex flex-wrap gap-1.5">
                {SITUATIONS.map((key) => {
                  const selected = situation === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setSituation((cur) => (cur === key ? "" : key))}
                      data-testid={`feedback-situation-${key}`}
                      className={`rounded-full border px-3 py-1.5 text-xs font-medium transition ${
                        selected
                          ? "border-indigo-600 bg-indigo-50 text-indigo-700 ring-1 ring-inset ring-indigo-600"
                          : "border-stone-300 bg-white text-stone-600 hover:bg-stone-50"
                      }`}
                    >
                      {t(`situations.${key}`)}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Progressive disclosure: the deacon never has to type; the power
                reporter opens a note. */}
            {showNote ? (
              <textarea
                className="input min-h-[84px] resize-none"
                placeholder={t("notePlaceholder")}
                value={message}
                maxLength={2000}
                onChange={(e) => setMessage(e.target.value)}
                data-testid="feedback-note"
                autoFocus
              />
            ) : (
              <button
                type="button"
                className="flex w-full items-center justify-between rounded-lg border border-stone-200 px-3 py-2.5 text-sm font-medium text-stone-600 hover:bg-stone-50"
                onClick={() => setShowNote(true)}
                data-testid="feedback-add-note"
              >
                <span>＋ {t("addNote")}</span>
                <span aria-hidden className="text-stone-400">
                  ▸
                </span>
              </button>
            )}

            {/* Diagnostics consent — plain language, community-framed. */}
            <div className="rounded-lg bg-stone-50 px-3 py-2.5 text-[13px] text-stone-600">
              <label className="flex items-start gap-2.5">
                <input
                  type="checkbox"
                  checked={includeDiag}
                  onChange={(e) => setIncludeDiag(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0"
                  data-testid="feedback-include-diagnostics"
                />
                <span>
                  <span className="font-semibold text-stone-700">{t("includeDiagnostics")}</span>
                  <span className="mt-0.5 block leading-snug text-stone-500">
                    {t("diagnosticsNote")}
                    {sensitive ? ` ${t("sensitiveNote")}` : ""}
                  </span>
                </span>
              </label>
            </div>

            {/* Opt-in screenshot: off by default, previewed before send, and
                simply absent on a sensitive surface (others' data). */}
            {sensitive ? (
              <div className="flex items-center gap-2 rounded-lg bg-stone-50 px-3 py-2.5 text-[13px] text-stone-500">
                <span aria-hidden>🔒</span>
                <span>{t("screenshotLocked")}</span>
              </div>
            ) : screenshot ? (
              <div className="rounded-lg border border-stone-200 p-2.5">
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    className="shrink-0 rounded border border-stone-200"
                    onClick={() => setAnnotating(true)}
                    aria-label={t("annotate.open")}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={screenshot} alt={t("screenshotAlt")} className="h-14 w-14 rounded object-cover" />
                  </button>
                  <span className="flex-1 text-[13px] font-medium text-stone-700">
                    {t("screenshotAttached")}
                  </span>
                  <button
                    type="button"
                    className="text-xs font-semibold text-red-600 hover:text-red-700"
                    onClick={() => setScreenshot(null)}
                    data-testid="feedback-screenshot-remove"
                  >
                    {t("screenshotRemove")}
                  </button>
                </div>
                <button
                  type="button"
                  className="mt-2 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-xs font-semibold text-stone-700 hover:bg-stone-50"
                  onClick={() => setAnnotating(true)}
                  data-testid="feedback-annotate"
                >
                  ✏️ {t("annotate.open")}
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="flex w-full items-center justify-between rounded-lg border border-stone-200 px-3 py-2.5 text-sm font-medium text-stone-600 hover:bg-stone-50 disabled:opacity-50"
                onClick={() => void captureScreenshot()}
                disabled={shotBusy}
                data-testid="feedback-screenshot-add"
              >
                <span>📷 {t("screenshotAdd")}</span>
                <span aria-hidden className="text-stone-400">
                  {shotBusy ? "…" : "▸"}
                </span>
              </button>
            )}

            {error && (
              <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700" role="alert">
                {error}
              </p>
            )}

            <div className="flex gap-2">
              <button type="button" className="btn-secondary flex-1 py-3" onClick={close} disabled={busy}>
                {t("cancel")}
              </button>
              <button
                type="button"
                className="btn-primary flex-[2] py-3 text-base"
                onClick={() => void submit()}
                disabled={busy}
                data-testid="feedback-send"
              >
                {busy ? "…" : t("send")}
              </button>
            </div>
          </>
        )}
      </div>
      </div>
    </>
  );
}
