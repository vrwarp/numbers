"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useOpenParam } from "@/lib/use-open-param";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import ReceiptImageEditor from "@/components/ReceiptImageEditor";
import ConfirmDialog from "@/components/ConfirmDialog";
import { loadPendingPhotos, removePendingPhoto, stashPendingPhoto } from "@/lib/pending-photos";
import LocaleSwitcher from "./LocaleSwitcher";
import ReceiptViewer from "./ReceiptViewer";
import PdfReceiptPreview from "@/components/PdfReceiptPreview";
import ReceiptGrid, { reconcileReceipts, type ReceiptSummary as Receipt } from "./ReceiptGrid";
import { prepareImageUpload, renderTransformedImage, type ClientTransform } from "@/lib/image-client";
import { readNdjsonStream } from "@/lib/ndjson";
import type { ClaimStreamMessage } from "@/lib/claim-stream";
import { useApiErrorMessage } from "@/lib/use-api-error";

/** A picked image waiting in the prepare step — nothing is uploaded yet.
 *  `edited` holds the client-side rotate/crop render (at the 1600px upload cap);
 *  the upload payload is derived from it (or the file) at Save/Skip time. */
interface LocalPending {
  kind: "local";
  key: number;
  file: File;
  edited: Blob | null;
  previewUrl: string;
  /** IndexedDB crash-safety row (src/lib/pending-photos) — removed once the
   *  upload lands; null when the stash failed (private mode). */
  storeId: string | null;
  /** True when this photo was recovered from a previous, interrupted visit. */
  restored?: boolean;
}

/** A PDF that was uploaded the moment it was picked: browsers can't thumbnail
 *  a local PDF, so it goes up first and the dialog previews the server-side
 *  raster. Dismissing its dialog only saves the optional note. */
interface UploadedPending {
  kind: "uploaded";
  key: number;
  receipt: Receipt;
}

type PendingItem = LocalPending | UploadedPending;

// Stable stand-in for "not loaded yet", so memos keyed on the list hold.
const NO_RECEIPTS: Receipt[] = [];

export default function Shoebox({
  searchEnabled,
  esignOffered,
  nudgeSlot,
}: {
  searchEnabled?: boolean;
  /** Page-computed (A5/A8 predicate, docs/ESIGN_SETUP_DISCOVERABILITY.md §3.5):
   *  branches the first-run guide's finish step. Outcome-neutral wording only —
   *  users outside the switch/allowlist must never read the word "e-sign". */
  esignOffered?: boolean;
  /** The home nudge card (server-decided), rendered below the header. */
  nudgeSlot?: ReactNode;
}) {
  const t = useTranslations("Shoebox");
  const tCommon = useTranslations("Common");
  const tErrors = useTranslations("Errors");
  const apiError = useApiErrorMessage();
  const router = useRouter();
  const fileInput = useRef<HTMLInputElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  const [receipts, setReceipts] = useState<Receipt[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Picked files awaiting the prepare step (describe + optional rotate/crop),
  // front = current. Images upload as their dialog is dismissed, so the
  // full-resolution original never leaves the device — the rotate/crop runs
  // client-side on it and only the downscaled result is sent. PDFs are already
  // uploaded (their dialog shows the server preview and just collects a note).
  const [pending, setPending] = useState<PendingItem[]>([]);
  const pendingKey = useRef(0);
  const [uploadNote, setUploadNote] = useState("");
  const [uploading, setUploading] = useState(false);
  // Live rotate/crop for the photo currently in the prepare step. The editor is
  // embedded in the dialog (no separate modal); the transform is applied when
  // the item uploads on Save. Identity means "upload as shot". A ref: nothing
  // renders from it, and the editor reports on every pointer move of a crop drag.
  const editTransform = useRef<ClientTransform>({ rotate: 0 });
  const onEditTransform = useCallback((next: ClientTransform) => {
    editTransform.current = next;
  }, []);
  // Bumped after a rotate/crop so <img> cache-busts past the file route's max-age.
  const [fileVersions, setFileVersions] = useState<Record<string, number>>({});

  const fileUrl = useCallback(
    (id: string) => `/api/receipts/${id}/file${fileVersions[id] ? `?v=${fileVersions[id]}` : ""}`,
    [fileVersions]
  );
  const thumbUrl = useCallback(
    (id: string) => {
      const url = fileUrl(id);
      return `${url}${url.includes("?") ? "&" : "?"}thumb=1`;
    },
    [fileUrl]
  );
  const [generating, setGenerating] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  // Aborts the in-flight extraction stream when the user bails to manual entry;
  // the ref flag tells the stream's catch that the abort was intentional.
  const generateAbort = useRef<AbortController | null>(null);
  const bailingToManual = useRef(false);
  const [waitCooldownMs, setWaitCooldownMs] = useState(0);
  // Bumped on each quota wait so the countdown ring remounts and restarts.
  const [waitKey, setWaitKey] = useState(0);
  // Shown briefly when the New Claim button is clicked with nothing selected.
  const [showSelectHint, setShowSelectHint] = useState(false);
  const selectHintTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Active chip in the filter row: "all" | "unassigned" | "processed" | "pdf"
  // | "merchant:<name>". Purely client-side — the chips slice the one loaded
  // list, they never refetch.
  const [filter, setFilter] = useState<string>("all");
  const [viewing, setViewing] = useState<Receipt | null>(null);
  // Receipt id awaiting delete confirmation (the ConfirmDialog is open).
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  // Whole-page drag target: true while a file is dragged over the Shoebox.
  const [dragging, setDragging] = useState(false);
  // Depth counter so nested dragenter/dragleave don't flicker the overlay.
  const dragDepth = useRef(0);
  // Flips after mount — the e2e hydration gate (see the dropzone attribute).
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);

  // Counts local list edits (upload, delete) so a refetch that was already in
  // flight can't overwrite them with the older list — it goes again instead.
  const localEdits = useRef(0);
  const load = useCallback(async () => {
    for (;;) {
      const startedAt = localEdits.current;
      const res = await fetch("/api/receipts");
      if (!res.ok) return;
      const { receipts: next } = (await res.json()) as { receipts: Receipt[] };
      if (startedAt !== localEdits.current) continue;
      setReceipts((prev) => reconcileReceipts(prev, next));
      return;
    }
  }, []);

  /** Show freshly uploaded receipts from the upload response itself — the
   *  prepare dialog's Save stays disabled until this settles, and refetching
   *  the entire wall per photo made a long queue crawl. The values are what
   *  the list GET returns for a new row (newest first, not read yet). */
  async function addUploaded(created: Receipt[]) {
    // The wall never loaded: fetch it rather than showing only the new rows.
    if (receipts === null) return load();
    localEdits.current += 1;
    const rows = created
      .map((r) => ({ ...r, claims: [], annotation: "pending" as const }))
      .reverse();
    setReceipts((rs) => {
      // A poll that landed between the upload and its response may have them.
      const known = new Set((rs ?? []).map((r) => r.id));
      return [...rows.filter((r) => !known.has(r.id)), ...(rs ?? [])];
    });
  }

  useEffect(() => {
    return () => {
      if (selectHintTimeout.current) clearTimeout(selectHintTimeout.current);
    };
  }, []);

  useEffect(() => {
    if (selected.size > 0) setShowSelectHint(false);
  }, [selected]);

  useEffect(() => {
    load();
  }, [load]);

  // Cards flip "waiting to be read" → "✓ merchant · amount" as the background
  // worker gets to them (one receipt a minute) — refresh at a gentle cadence
  // while any card still waits, so the chips move without a manual reload.
  const hasPendingAnnotation = useMemo(
    () => (receipts ?? NO_RECEIPTS).some((r) => r.annotation === "pending"),
    [receipts]
  );
  useEffect(() => {
    if (!hasPendingAnnotation) return;
    // On a slow connection the list can take longer than the interval — never
    // stack a second poll on one still in flight.
    let polling = false;
    const timer = setInterval(() => {
      if (polling || document.visibilityState !== "visible") return;
      polling = true;
      void load().finally(() => {
        polling = false;
      });
    }, 15_000);
    return () => clearInterval(timer);
  }, [hasPendingAnnotation, load]);

  // Recover photos stranded by an interrupted visit (app switch, tab
  // reclaim): re-queue them through the same prepare dialog, flagged so it
  // can say where they came from.
  useEffect(() => {
    let cancelled = false;
    void loadPendingPhotos().then((rows) => {
      if (cancelled || rows.length === 0) return;
      setPending((q) => [
        ...q,
        ...rows
          .filter((r) => !q.some((i) => i.kind === "local" && i.storeId === r.id))
          .map((r) => ({
            kind: "local" as const,
            key: pendingKey.current++,
            file: r.file,
            edited: null,
            previewUrl: URL.createObjectURL(r.file),
            storeId: r.id,
            restored: true,
          })),
      ]);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Leaving with photos still queued: release their previews, or each visit
  // pins another set of full-resolution blobs for the life of the tab.
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  useEffect(() => {
    return () => {
      for (const item of pendingRef.current) {
        if (item.kind === "local") URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);

  function onFilesPicked(files: FileList | null) {
    if (!files || files.length === 0) return;
    // Images are NOT uploaded yet: their prepare dialog comes first so any
    // rotate/crop happens client-side on the full-resolution original, and
    // Save/Skip uploads the (downscaled) result. PDFs upload immediately —
    // browsers can't thumbnail a local PDF, so the server-rendered preview
    // needs the file up first (function over purity).
    setError(null);
    setUploadNote("");
    const picked = Array.from(files);
    const images = picked.filter((f) => f.type !== "application/pdf");
    const pdfs = picked.filter((f) => f.type === "application/pdf");
    if (images.length > 0) {
      const items = images.map((file) => {
        // Stash the photo before anything else: iOS never fires beforeunload
        // and reclaims background tabs, so IndexedDB is the only thing that
        // saves a picked-but-unsaved photo from silent loss.
        const storeId = crypto.randomUUID();
        void stashPendingPhoto(storeId, file);
        return {
          kind: "local" as const,
          key: pendingKey.current++,
          file,
          edited: null,
          previewUrl: URL.createObjectURL(file),
          storeId,
        };
      });
      setPending((q) => [...q, ...items]);
    }
    if (pdfs.length > 0) void uploadPdfsNow(pdfs);
    if (fileInput.current) fileInput.current.value = "";
  }

  /** Upload picked PDFs right away and queue them for the note-only dialog. */
  async function uploadPdfsNow(files: File[]) {
    setUploading(true);
    setError(null);
    try {
      const form = new FormData();
      for (const f of files) form.append("files", f);
      const res = await fetch("/api/receipts", { method: "POST", body: form });
      if (!res.ok) throw new Error(apiError(await res.json().catch(() => null), t("uploadFailed")));
      const { receipts: created } = (await res.json()) as { receipts: Receipt[] };
      setPending((q) => [
        ...q,
        ...created.map((receipt) => ({
          kind: "uploaded" as const,
          key: pendingKey.current++,
          receipt,
        })),
      ]);
      await addUploaded(created);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("uploadFailed"));
    } finally {
      setUploading(false);
    }
  }

  // Picked photos exist only in this tab until their dialog is dismissed —
  // warn before a navigation throws them away. (Uploaded PDFs are safe.)
  // Known gap: iOS Safari never fires beforeunload (WebKit policy), so iPhone
  // users get no warning — the modal prepare dialog being open is the only
  // guard there. Don't move real work into this handler.
  const hasLocalPending = pending.some((i) => i.kind === "local");
  useEffect(() => {
    if (!hasLocalPending) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasLocalPending]);

  /** Upload pending images (front item or, for skip-all, all remaining),
   *  downscaled to the server's 1600px cap client-side. Returns whether the
   *  upload succeeded (failures keep the queue so the user can retry). */
  async function uploadPending(items: LocalPending[], note?: string): Promise<boolean> {
    setUploading(true);
    setError(null);
    try {
      const form = new FormData();
      for (const item of items) {
        form.append("files", await prepareImageUpload(item.file, item.edited));
      }
      if (note) form.append("note", note);
      const res = await fetch("/api/receipts", { method: "POST", body: form });
      if (!res.ok) throw new Error(apiError(await res.json().catch(() => null), t("uploadFailed")));
      // The photos are stored once the POST succeeds: a body lost on the way
      // back must not keep them queued, or a retry would upload duplicates.
      const created = await res.json().then(
        (body: { receipts: Receipt[] }) => body.receipts,
        () => null
      );
      const done = new Set(items.map((i) => i.key));
      for (const item of items) {
        URL.revokeObjectURL(item.previewUrl);
        if (item.storeId) void removePendingPhoto(item.storeId);
      }
      setPending((q) => q.filter((i) => !done.has(i.key)));
      setUploadNote("");
      await (created ? addUploaded(created) : load());
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : t("uploadFailed"));
      return false;
    } finally {
      setUploading(false);
    }
  }

  // Only treat drags that carry files as an upload (ignore text/element drags).
  const dragHasFiles = (e: React.DragEvent) =>
    Array.from(e.dataTransfer.types).includes("Files");

  function onDragEnter(e: React.DragEvent) {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  }

  function onDragOver(e: React.DragEvent) {
    if (!dragHasFiles(e)) return;
    // Required so the drop event fires; also marks this a copy operation.
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }

  function onDragLeave(e: React.DragEvent) {
    if (!dragHasFiles(e)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  }

  function onDrop(e: React.DragEvent) {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    onFilesPicked(e.dataTransfer.files);
  }

  const preparing: PendingItem | null = pending[0] ?? null;

  // Each item gets a fresh crop/rotate; clear the staged transform as the front
  // of the queue advances (the embedded editor remounts and resets alongside).
  useEffect(() => {
    editTransform.current = { rotate: 0 };
  }, [preparing?.key]);

  // Skip-all is the batch escape hatch: dump every queued item as-is (no notes,
  // no crop) so a big pile of receipts doesn't have to be saved one at a time.
  async function skipAllPrepare() {
    if (!preparing) return;
    // Already-uploaded PDFs just leave the queue (their note is skipped) …
    const done = new Set(pending.filter((i) => i.kind === "uploaded").map((i) => i.key));
    if (done.size > 0) {
      setUploadNote("");
      setPending((q) => q.filter((i) => !done.has(i.key)));
    }
    // … while local images upload now, unedited.
    const locals = pending.filter((i): i is LocalPending => i.kind === "local");
    if (locals.length > 0) await uploadPending(locals);
  }

  async function savePrepare() {
    if (!preparing) return;
    const note = uploadNote.trim() || undefined;
    if (preparing.kind === "uploaded") {
      if (note) await saveNote(preparing.receipt.id, note);
      setUploadNote("");
      setPending((q) => q.slice(1));
      return;
    }
    // Local image: bake in any rotate/crop at the 1600px upload cap
    // before the (downscaled) upload — the full-res original stays on device.
    let item: LocalPending = preparing;
    const transform = editTransform.current;
    if (transform.rotate !== 0 || transform.crop) {
      setUploading(true);
      setError(null);
      try {
        item = { ...preparing, edited: await renderTransformedImage(preparing.file, transform) };
      } catch (e) {
        setError(e instanceof Error ? e.message : t("uploadFailed"));
        setUploading(false);
        return;
      }
    }
    await uploadPending([item], note);
  }

  // Stable identity (like the other grid callbacks below): every tile of the
  // wall is memoized on its props, so handler churn would re-render all of
  // them on any state change — the wall was measurably janky before this.
  const toggle = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  /** One tap for the common "file everything I've collected" case. Only the
   *  unassigned receipts currently in view — re-claiming processed receipts
   *  stays deliberate, and an active filter chip scopes the sweep with it. */
  function selectAllUnassigned() {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const r of visibleUnassigned) next.add(r.id);
      return next;
    });
  }

  const saveNote = useCallback(
    async (id: string, note: string) => {
      // Optimistic: reflect the note locally; a one-field save must not reload
      // (and briefly flicker) the entire grid.
      setReceipts((rs) => (rs ?? []).map((r) => (r.id === id ? { ...r, note } : r)));
      const res = await fetch(`/api/receipts/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note }),
      });
      if (!res.ok) {
        setError(apiError(await res.json().catch(() => null), t("noteSaveFailed")));
        // The optimistic value is wrong now — resync rather than guessing.
        await load();
      }
    },
    [apiError, t, load]
  );

  // Deletion confirms through ConfirmDialog, never window.confirm(): iOS
  // suppresses native dialogs in home-screen (standalone) web apps, which made
  // the delete button silently do nothing on installed iPhones.
  const deleteReceipt = useCallback((id: string) => {
    setDeletingId(id);
  }, []);

  async function confirmDeleteReceipt() {
    if (!deletingId) return;
    const id = deletingId;
    setDeleteBusy(true);
    const res = await fetch(`/api/receipts/${id}`, { method: "DELETE" });
    if (!res.ok) {
      setError(apiError(await res.json().catch(() => null), t("deleteFailed")));
      // The refusal may carry state we can't see (e.g. joined a claim) —
      // resync rather than guessing.
      await load();
    } else {
      // Drop the card locally; no need to refetch the whole grid.
      localEdits.current += 1;
      setReceipts((rs) => (rs ?? []).filter((r) => r.id !== id));
    }
    setSelected((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    setDeleteBusy(false);
    setDeletingId(null);
  }

  // Skip AI extraction and go straight to a claim of blank rows the user fills
  // in — the escape hatch when the provider is rate-limited. Aborts the running
  // extraction stream first so it stops waiting out the cooldown.
  async function generateManualClaim() {
    bailingToManual.current = true;
    generateAbort.current?.abort();
    setWaiting(false);
    setStatus(t("manualSetup"));
    try {
      const res = await fetch("/api/reimbursements", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ receiptIds: Array.from(selected), manual: true }),
      });
      if (!res.ok) throw new Error(apiError(await res.json().catch(() => null), t("manualStartFailed")));
      const { reimbursement } = await res.json();
      router.push(`/claims/${reimbursement.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("manualStartFailed"));
      setGenerating(false);
      setStatus(null);
    }
  }

  function handleGenerateClaimClick() {
    if (selected.size === 0) {
      setShowSelectHint(true);
      if (selectHintTimeout.current) clearTimeout(selectHintTimeout.current);
      // Long enough for the ✓ nudge rings (3 × 1s) to finish.
      selectHintTimeout.current = setTimeout(() => setShowSelectHint(false), 3000);
      return;
    }
    generateClaim();
  }

  async function generateClaim() {
    setGenerating(true);
    setWaiting(false);
    setError(null);
    setStatus(t("readingInitial"));
    bailingToManual.current = false;
    const abort = new AbortController();
    generateAbort.current = abort;
    try {
      const res = await fetch("/api/reimbursements", {
        method: "POST",
        // Ask for streamed progress so quota waits show up live.
        headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" },
        body: JSON.stringify({ receiptIds: Array.from(selected) }),
        signal: abort.signal,
      });
      // A pre-stream failure (auth/validation) comes back as plain JSON.
      if (!res.ok || !res.body) {
        const json = await res.json().catch(() => ({}));
        throw new Error(apiError(json, t("generateFailed")));
      }

      let claimId: string | null = null;

      const handle = (ev: ClaimStreamMessage) => {
        switch (ev.type) {
          case "status":
            setStatus(t("readingCount", { total: ev.total }));
            break;
          case "receipt-done":
            setWaiting(false);
            setStatus(t("readProgress", { completed: ev.completed, total: ev.total }));
            break;
          case "quota-wait":
            setWaiting(true);
            setWaitCooldownMs(ev.cooldownMs);
            setWaitKey((k) => k + 1);
            setStatus(
              tErrors("quotaWait", {
                seconds: Math.round(ev.cooldownMs / 1000),
                attempt: ev.attempt,
                maxRetries: ev.maxRetries,
              })
            );
            break;
          case "done":
            claimId = ev.reimbursementId;
            break;
          case "error":
            throw new Error(apiError(ev, t("generateFailed")));
        }
      };

      await readNdjsonStream<ClaimStreamMessage>(res.body, handle);

      if (!claimId) throw new Error(t("generateEnded"));
      router.push(`/claims/${claimId}`);
    } catch (e) {
      // The user bailed to manual entry — generateManualClaim now owns the UI.
      if (bailingToManual.current) return;
      setError(e instanceof Error ? e.message : t("generateFailed"));
      setGenerating(false);
      setWaiting(false);
      setStatus(null);
    }
  }

  const all = receipts ?? NO_RECEIPTS;
  const hasClaimBar = receipts !== null && all.length > 0;
  const barEmpty = selected.size === 0;

  // The Google-Images-style chip row over the receipt wall. Every chip is
  // guaranteed ≥1 match (each is gated on its own count), and a chip is only
  // offered when it would actually narrow the wall; a lone "All" renders no
  // row. Merchant chips surface the AI-transcribed merchant names — data, so
  // never translated.
  const { unassignedCount, processedCount, pdfCount, merchants } = useMemo(() => {
    let unassigned = 0;
    let pdfs = 0;
    const merchantCounts = new Map<string, number>();
    for (const r of all) {
      if (r.status === "unassigned") unassigned += 1;
      if (r.mimeType === "application/pdf") pdfs += 1;
      if (r.merchant) merchantCounts.set(r.merchant, (merchantCounts.get(r.merchant) ?? 0) + 1);
    }
    return {
      unassignedCount: unassigned,
      processedCount: all.length - unassigned,
      pdfCount: pdfs,
      merchants: [...merchantCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 8)
        .map(([name]) => name),
    };
  }, [all]);
  const chips: { key: string; label: string; testId: string }[] = [
    { key: "all", label: t("filterAll", { count: all.length }), testId: "all" },
  ];
  if (processedCount > 0 && unassignedCount > 0) {
    chips.push({
      key: "unassigned",
      label: t("filterUnassigned", { count: unassignedCount }),
      testId: "unassigned",
    });
  }
  if (processedCount > 0) {
    chips.push({
      key: "processed",
      label: t("processedSummary", { count: processedCount }),
      testId: "processed",
    });
  }
  if (pdfCount > 0 && pdfCount < all.length) {
    chips.push({ key: "pdf", label: t("filterPdf", { count: pdfCount }), testId: "pdf" });
  }
  merchants.forEach((name, i) => {
    chips.push({ key: `merchant:${name}`, label: name, testId: `merchant-${i}` });
  });
  // If the active chip's receipts left (deleted, reverted, re-listed), fall
  // back to All instead of stranding the user on an empty wall.
  const validFilter = chips.some((c) => c.key === filter) ? filter : "all";
  // Memoized for identity as much as for the filtering: the wall is skipped
  // entirely while this array is unchanged.
  const visible = useMemo(() => {
    if (validFilter === "all") return all;
    return all.filter((r) => {
      switch (validFilter) {
        case "unassigned":
          return r.status === "unassigned";
        case "processed":
          return r.status !== "unassigned";
        case "pdf":
          return r.mimeType === "application/pdf";
        default:
          return `merchant:${r.merchant}` === validFilter;
      }
    });
  }, [all, validFilter]);
  const visibleUnassigned = useMemo(
    () => visible.filter((r) => r.status === "unassigned"),
    [visible]
  );
  const canSelectAll = visibleUnassigned.some((r) => !selected.has(r.id));

  // ?open=<id> deep-link landing (search results → "Find in Receipts"):
  // scroll + pulse, toast on a miss. The wall always mounts on the "All" chip,
  // so the target card is present without any section to expand. Shared
  // contract in src/lib/use-open-param.ts.
  const [openGone, setOpenGone] = useState(false);
  useOpenParam({
    ready: receipts !== null,
    exists: (id) => all.some((r) => r.id === id),
    onGone: () => setOpenGone(true),
  });

  return (
    <div
      // pb clears the fixed bottom dock (the claim bar) on phones.
      className={`relative space-y-6 ${hasClaimBar ? "pb-24 sm:pb-0" : ""}`}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      // A change event fired into the file input BEFORE React hydrates does
      // nothing — no handler is attached yet, so the prepare dialog never
      // opens. This attribute flips on after mount so tests (helpers.ts
      // uploadReceipts) can wait for interactivity instead of racing it; it
      // went intermittent once the page grew (masonry wall + nudge slot).
      data-hydrated={hydrated ? "" : undefined}
      data-testid="shoebox-dropzone"
    >
      {dragging && (
        <div
          className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-indigo-900/20 p-4"
          data-testid="shoebox-drop-overlay"
        >
          <div className="card flex flex-col items-center gap-2 border-2 border-dashed border-indigo-400 bg-white/95 px-10 py-8 text-center shadow-lg">
            <div className="text-4xl">📥</div>
            <p className="font-semibold text-indigo-900">{t("dropTitle")}</p>
            <p className="text-sm text-stone-500">{t("dropBody")}</p>
          </div>
        </div>
      )}
      <div>
        {/* flex-wrap + ml-auto (not justify-between): title, camera, and
            Upload can't all fit a phone's width, and the buttons must not
            shrink — so the group wraps to its own right-aligned line instead
            of stretching the document sideways and cropping Upload. */}
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="keyboard-smooth text-3xl font-bold short:text-xl">{t("title")}</h1>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <input
              ref={fileInput}
              type="file"
              accept="image/*,application/pdf"
              multiple
              className="hidden"
              data-testid="file-input"
              onChange={(e) => onFilesPicked(e.target.files)}
            />
            {/* Dedicated camera path for the "snap it the moment you buy"
                journey — `capture` skips the file-chooser detour straight into
                the camera. Phone-width only; the plain picker (with its own
                camera option) stays for library uploads and desktop. */}
            <input
              ref={cameraInput}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              data-testid="camera-input"
              onChange={(e) => onFilesPicked(e.target.files)}
            />
            {/* The responsive hiding lives on a plain wrapper: .btn-secondary is
                unlayered CSS, so a same-element `sm:hidden` (layered utility)
                loses the cascade and the button would show on desktop too. */}
            <div className="sm:hidden">
              <button
                className="btn-secondary"
                onClick={() => cameraInput.current?.click()}
                disabled={uploading}
                data-testid="camera-button"
              >
                {t("takePhoto")}
              </button>
            </div>
            <button
              className="btn-primary"
              onClick={() => fileInput.current?.click()}
              disabled={uploading}
              data-testid="upload-button"
            >
              {uploading ? t("uploading") : t("upload")}
            </button>
          </div>
        </div>
        <div className="collapse-short">
          <p className="pt-1.5 text-sm text-stone-500">{t("intro")}</p>
        </div>
      </div>

      {/* The home nudge slot (docs/ESIGN_SETUP_DISCOVERABILITY.md §3.5) sits
          BELOW the page's own identity — a dismissible invitation must never
          outrank the H1. The page decides WHAT renders here (P1 arbitration);
          this component only owns the placement. */}
      {nudgeSlot}

      {error && (
        <div className="card border-red-200 bg-red-50 p-3 text-sm text-red-800" role="alert">
          {error}
        </div>
      )}

      {openGone && (
        <div className="card border-amber-200 bg-amber-50 p-3 text-sm text-amber-800" role="status" data-testid="open-gone-toast">
          {t("openGoneToast")}
        </div>
      )}

      {/* Search pill and claim bar share one sticky row from `sm` up (search
          keeps a fixed width, the claim bar owns the rest) — pinned at
          top-[4.5rem] rather than the nav's top-16 so the bar gets a little
          breathing room below the nav instead of butting against it. Below
          `sm` the claim bar is the SAME element repositioned into a fixed
          dock at the bottom of the screen — one element so
          data-testid="generate-claim" stays unique — and the search pill has
          the row to itself. */}
      {(searchEnabled || hasClaimBar) && (
        <div className="z-30 flex items-start gap-3 sm:sticky sm:top-[4.5rem] sm:items-stretch">
          {searchEnabled && (
            <Link
              href="/search?type=receipt"
              data-testid="shoebox-search-pill"
              className="card pressable flex min-w-0 flex-1 items-center gap-2 bg-white/90 px-4 py-2.5 text-sm text-stone-500 backdrop-blur sm:w-56 sm:flex-none md:w-72"
            >
              <span aria-hidden>🔍</span> {t("searchPill")}
            </Link>
          )}
          {hasClaimBar && (
            <div
              className={`min-w-0 flex-none sm:flex-1 ${
                barEmpty && !generating ? "sm:flex sm:items-stretch sm:justify-end" : ""
              }`}
            >
              <div
                className={`fixed inset-x-0 bottom-0 z-30 flex flex-col justify-center gap-2 border-t bg-white pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pl-[calc(1rem+env(safe-area-inset-left))] pr-[calc(1rem+env(safe-area-inset-right))] transition-all duration-200 sm:static sm:inset-x-auto sm:min-h-11 sm:rounded-xl sm:border sm:p-2 sm:pl-3.5 ${
                  showSelectHint
                    ? "border-indigo-400 shadow-[0_-8px_24px_rgba(79,70,229,0.18)] sm:shadow-none sm:ring-4 sm:ring-indigo-600/15"
                    : "border-stone-200 shadow-[0_-8px_24px_rgba(0,0,0,0.12)] sm:shadow-sm"
                } ${
                  barEmpty && !generating
                    ? `sm:w-max sm:max-w-full sm:bg-indigo-50/80 sm:backdrop-blur-sm ${showSelectHint ? "" : "sm:border-indigo-200"}`
                    : "sm:w-auto"
                }`}
              >
                <div className="flex items-center gap-3">
                  <span
                    aria-live="polite"
                    className={`min-w-0 text-sm transition-colors duration-200 ${
                      barEmpty
                        ? `text-[13px] font-semibold ${showSelectHint ? "text-indigo-700" : "text-indigo-900"}`
                        : "font-semibold text-stone-900"
                    }`}
                    data-testid={showSelectHint ? "select-receipt-hint" : undefined}
                  >
                    {barEmpty ? (
                      showSelectHint ? (
                        <>
                          <span className="sm:hidden">{t("selectHintShort")}</span>
                          <span className="hidden sm:inline">{t("selectHint")}</span>
                        </>
                      ) : (
                        <>
                          <span className="md:hidden">{t("selectPromptShort")}</span>
                          <span className="hidden md:inline">{t("selectPrompt")}</span>
                        </>
                      )
                    ) : (
                      <>
                        <span className="md:hidden">{t("selectedCountShort", { count: selected.size })}</span>
                        <span className="hidden md:inline">{t("selectedCount", { count: selected.size })}</span>
                      </>
                    )}
                  </span>
                  {!generating && canSelectAll && (
                    <button
                      className="whitespace-nowrap text-[13px] font-medium text-indigo-600 underline underline-offset-2 hover:text-indigo-800"
                      onClick={selectAllUnassigned}
                      data-testid="select-all-receipts"
                    >
                      {t("selectAll")}
                    </button>
                  )}
                  {!barEmpty && !generating && (
                    <button
                      className="text-[13px] text-stone-500 underline underline-offset-2 hover:text-stone-700"
                      onClick={() => setSelected(new Set())}
                      data-testid="clear-selection"
                    >
                      {t("clearSelection")}
                    </button>
                  )}
                  <span className="flex-1" />
                  <button
                    className={`whitespace-nowrap ${
                      barEmpty && !generating
                        ? "inline-flex items-center justify-center gap-2 rounded-lg border border-indigo-200 bg-white px-3.5 py-[7px] text-sm font-semibold text-indigo-600 transition duration-150 ease-out hover:border-indigo-300 hover:text-indigo-700 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2"
                        : "btn-primary"
                    } ${showSelectHint ? "shake-x" : ""}`}
                    onClick={handleGenerateClaimClick}
                    disabled={generating}
                    aria-disabled={selected.size === 0}
                    data-testid="generate-claim"
                  >
                    {generating
                      ? waiting
                        ? t("waitingRateLimit")
                        : t("readingShort")
                      : t("newClaim")}
                  </button>
                </div>
                {generating && status && (
                  <div
                    className="flex items-center gap-2"
                    role="status"
                    aria-live="polite"
                    data-testid="generate-status"
                  >
                    {waiting && waitCooldownMs > 0 && (
                      <QuotaWaitRing key={waitKey} durationMs={waitCooldownMs} />
                    )}
                    <span className={`text-xs ${waiting ? "font-medium text-amber-700" : "text-indigo-700"}`}>
                      {status}
                    </span>
                    {waiting && (
                      <button
                        className="ml-1 rounded px-2 py-1 text-xs font-semibold text-amber-800 underline underline-offset-2 hover:bg-amber-100"
                        onClick={generateManualClaim}
                        data-testid="generate-claim-manual"
                      >
                        {t("manualInstead")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {receipts === null ? (
        <p className="text-sm text-stone-500">{tCommon("loading")}</p>
      ) : all.length === 0 ? (
        <div className="card p-10 text-center text-stone-500">
          <div className="text-4xl">🧾</div>
          <p className="mt-2 font-medium">{t("emptyTitle")}</p>
          <p className="text-sm">{t("emptyBody")}</p>
          <div className="mt-6 flex justify-center">
            <LocaleSwitcher signedIn variant="prominent" />
          </div>
          <ol className="mx-auto mt-8 grid max-w-3xl gap-3 text-left text-sm text-stone-600 sm:grid-cols-4">
            {(["step1", "step2", "step3", esignOffered ? "step4Esign" : "step4"] as const).map(
              (step) => (
                <li key={step}>
                  {t.rich(step, {
                    step: (chunks) => <span className="font-semibold text-indigo-700">{chunks}</span>,
                  })}
                </li>
              )
            )}
          </ol>
        </div>
      ) : (
        <div className="space-y-3">
          {chips.length > 1 && (
            <div
              role="group"
              aria-label={t("filterGroupAria")}
              data-testid="receipt-filters"
              className="scrollbar-none -mx-1 flex gap-2 overflow-x-auto px-1 py-0.5"
            >
              {chips.map((c) => {
                const active = validFilter === c.key;
                return (
                  <button
                    key={c.key}
                    type="button"
                    aria-pressed={active}
                    // Re-tapping the active chip clears it (back to All),
                    // Google-style.
                    onClick={() => setFilter(active ? "all" : c.key)}
                    data-testid={`receipt-filter-${c.testId}`}
                    className={`shrink-0 whitespace-nowrap rounded-full border px-3.5 py-1.5 text-[13px] font-medium transition duration-150 ease-out ${
                      active
                        ? "border-stone-900 bg-stone-900 text-white"
                        : "border-stone-300 bg-white text-stone-600 hover:border-stone-400 hover:bg-stone-50 hover:text-stone-900"
                    }`}
                  >
                    {c.label}
                  </button>
                );
              })}
            </div>
          )}
          {validFilter === "processed" && (
            <p className="text-xs text-stone-400">{t("processedNote")}</p>
          )}
          <ReceiptGrid
            receipts={visible}
            selectable
            selected={selected}
            onToggle={toggle}
            onDelete={deleteReceipt}
            onSaveNote={saveNote}
            fileUrl={thumbUrl}
            onView={setViewing}
            nudgeSelect={showSelectHint}
          />
        </div>
      )}

      {preparing && (
        // Bottom sheet on phones, centred card on desktop. Three bands: a fixed
        // header carrying the title + the note field the dialog is named after
        // (task-first — reachable without scrolling past the photo), a
        // scrollable middle for the rotate/crop tool, and a footer pinned to the
        // sheet's bottom edge so Save stays above the keyboard on a short
        // viewport. dvh (not vh) so the cap tracks the keyboard-shrunk viewport.
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-4"
          role="dialog"
          aria-modal
        >
          <div className="card flex max-h-[92dvh] w-full max-w-md flex-col overflow-hidden rounded-b-none rounded-t-2xl p-0 pb-[env(safe-area-inset-bottom)] sm:rounded-2xl sm:pb-0">
            <div className="shrink-0 border-b border-stone-100 px-6 pt-6 pb-4">
              <h2 className="font-bold">
                {t("prepareTitle")}
                {pending.length > 1 && (
                  <span className="ml-1 font-normal text-stone-400">{t("prepareLeft", { count: pending.length })}</span>
                )}
              </h2>
              <p className="mt-1 truncate text-sm text-stone-500">
                {preparing.kind === "local" ? preparing.file.name : preparing.receipt.originalName}
              </p>
              {preparing.kind === "local" && preparing.restored && (
                <p
                  className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900"
                  data-testid="restored-photo-note"
                >
                  {t("restoredPhoto")}
                </p>
              )}
              <label className="mt-3 block text-sm font-medium">
                {t("noteLabel")}
                <input
                  key={preparing.key}
                  className="input mt-1"
                  placeholder={t("notePlaceholder")}
                  value={uploadNote}
                  onChange={(e) => setUploadNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") savePrepare();
                  }}
                  maxLength={300}
                  autoFocus
                  data-testid="upload-note"
                />
              </label>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
              {preparing.kind === "uploaded" ? (
                <div
                  className="flex max-h-72 items-center justify-center overflow-hidden rounded-lg bg-stone-100"
                  data-testid="upload-preview"
                >
                  <div className="max-h-72 w-full overflow-y-auto">
                    <PdfReceiptPreview
                      receiptId={preparing.receipt.id}
                      fileHref={fileUrl(preparing.receipt.id)}
                    />
                  </div>
                </div>
              ) : (
                // The rotate/crop tool IS the preview — straighten/trim in place.
                <div data-testid="upload-preview">
                  <ReceiptImageEditor
                    key={preparing.key}
                    embedded
                    src={preparing.previewUrl}
                    onChange={onEditTransform}
                    maxStageHeight={300}
                  />
                </div>
              )}
              <p className="mt-2 text-xs text-stone-400">
                {preparing.kind === "local" ? t("prepareHintLocal") : t("prepareHintUploaded")}
              </p>
            </div>
            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-stone-100 px-6 py-4">
              {pending.length > 1 && (
                <button
                  className="mr-auto rounded px-2 py-1 text-xs text-stone-500 hover:bg-stone-100"
                  onClick={skipAllPrepare}
                  disabled={uploading}
                  data-testid="upload-note-skip-all"
                >
                  {t("skipAll")}
                </button>
              )}
              <button
                className="btn-primary"
                onClick={savePrepare}
                disabled={uploading}
                data-testid="upload-note-confirm"
              >
                {uploading ? t("uploading") : tCommon("save")}
              </button>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={deletingId !== null}
        message={t("deleteConfirm", {
          name: receipts?.find((r) => r.id === deletingId)?.originalName ?? "",
        })}
        confirmLabel={t("deleteConfirmButton")}
        busy={deleteBusy}
        onConfirm={confirmDeleteReceipt}
        onCancel={() => setDeletingId(null)}
        testId="delete-receipt-confirm"
      />

      {viewing && (
        <ReceiptViewer
          receipt={viewing}
          onClose={() => setViewing(null)}
          onEdited={() => {
            // Bump the version so card thumbnails cache-bust past the file
            // route's max-age (the viewer busts its own image internally).
            setFileVersions((prev) => ({ ...prev, [viewing.id]: (prev[viewing.id] ?? 0) + 1 }));
            load();
          }}
        />
      )}
    </div>
  );
}

/**
 * A ring that fills from empty to full over `durationMs` (the quota cooldown)
 * with a live seconds countdown in the middle, so a rate-limit wait shows
 * visible progress instead of a frozen spinner. Remount (via a changing key)
 * to restart it for a new wait.
 */
function QuotaWaitRing({ durationMs }: { durationMs: number }) {
  const t = useTranslations("Shoebox");
  const R = 14;
  const C = 2 * Math.PI * R;
  const [offset, setOffset] = useState(C); // start empty
  const [remaining, setRemaining] = useState(Math.ceil(durationMs / 1000));

  useEffect(() => {
    const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
    // Let the empty ring paint, then flip to full so the transition animates.
    const rafs: number[] = [];
    rafs.push(
      requestAnimationFrame(() => rafs.push(requestAnimationFrame(() => setOffset(0))))
    );
    const start = now();
    const timer = setInterval(() => {
      const left = Math.max(0, Math.ceil((durationMs - (now() - start)) / 1000));
      setRemaining(left);
      if (left <= 0) clearInterval(timer);
    }, 250);
    return () => {
      rafs.forEach(cancelAnimationFrame);
      clearInterval(timer);
    };
  }, [durationMs]);

  return (
    <svg
      width="34"
      height="34"
      viewBox="0 0 36 36"
      className="shrink-0"
      role="img"
      aria-label={t("quotaRingAria", { seconds: remaining })}
    >
      <circle cx="18" cy="18" r={R} fill="none" strokeWidth="3" className="stroke-amber-200" />
      <circle
        cx="18"
        cy="18"
        r={R}
        fill="none"
        strokeWidth="3"
        strokeLinecap="round"
        className="stroke-amber-500"
        transform="rotate(-90 18 18)"
        style={{
          strokeDasharray: C,
          strokeDashoffset: offset,
          transition: `stroke-dashoffset ${durationMs}ms linear`,
        }}
      />
      <text
        x="18"
        y="18"
        textAnchor="middle"
        dominantBaseline="central"
        className="fill-amber-700 text-[10px] font-semibold tabular-nums"
      >
        {remaining}
      </text>
    </svg>
  );
}
