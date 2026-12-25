"use client";

/**
 * Treasurer's budget-category editor (docs/agent/ARCHITECTURE.md). The
 * church-wide chart of accounts that fills the "Ministry / Fund" dropdown:
 * codes, names, descriptions, and archived state. Code + name are separate
 * first-class fields; a pick stores their composed "<code> <name>" — this
 * screen never rewrites what past claims already stored. Reads/writes
 * /api/ministries (editor-gated + audited); the list sorts itself by
 * (group, code) on save, so there is no manual reorder.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { mergeDefaultMinistries } from "@/lib/ministries";
import { useThrownErrorMessage } from "@/lib/use-api-error";
import { usePositionLabel } from "@/lib/use-position-label";
import type { ApproverEligibility } from "@/lib/positions";

interface ApiRow {
  id: string | null;
  code: string;
  name: string;
  group: string;
  description: string;
  active: boolean;
  // Default-approver Position (custom approval role), or null for none.
  defaultPositionId: string | null;
}
interface Row extends ApiRow {
  key: string; // stable client key (id, or a fresh id for a new row)
}

/** A position as this editor needs it: to fill the dropdown and show which
 *  holder a category currently routes to. */
interface PositionOption {
  id: string;
  name: string;
  nameZhHans: string | null;
  nameZhHant: string | null;
  active: boolean;
  holders: { name: string; eligibility: ApproverEligibility }[];
}

const serialize = (r: Row) =>
  JSON.stringify([r.code, r.name, r.group, r.description, r.active, r.defaultPositionId]);

export default function BudgetCategories() {
  const t = useTranslations("Ministries");
  const thrown = useThrownErrorMessage();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [positions, setPositions] = useState<PositionOption[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  // What the last "Load defaults" click staged, for the info banner. Cleared on
  // every (re)load — i.e. after a save or a discard.
  const [defaultsResult, setDefaultsResult] = useState<{ added: number; filled: number } | null>(
    null
  );
  const snapshot = useRef<Map<string, string>>(new Map());
  const newKey = useRef(0);

  const adopt = useCallback((data: { rows: ApiRow[] }) => {
    const mapped = data.rows.map((r, i) => ({ ...r, key: r.id ?? `new-${i}` }));
    snapshot.current = new Map(mapped.map((r) => [r.key, serialize(r)]));
    setRows(mapped);
    setOk(false);
    setDefaultsResult(null);
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/ministries?scope=all");
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        // Attach the payload so useThrownErrorMessage can translate the code.
        throw Object.assign(new Error((body as { error?: string } | null)?.error ?? "request failed"), { payload: body });
      }
      adopt((await res.json()) as { rows: ApiRow[] });
    } catch (err) {
      setError(thrown(err, t("loadFailed")));
    }
  }, [adopt, t, thrown]);

  useEffect(() => {
    void load();
  }, [load]);

  // The Positions catalog fills the per-category default-approver dropdown and
  // the "routes to" preview. Non-fatal: on failure the picker just stays empty.
  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch("/api/positions?members=0");
        if (res.ok) setPositions(((await res.json()) as { positions: PositionOption[] }).positions);
      } catch {
        /* leave positions empty */
      }
    })();
  }, []);
  const positionsById = useMemo(
    () => new Map(positions.map((p) => [p.id, p])),
    [positions]
  );

  const groupOrder = useMemo(() => {
    const seen: string[] = [];
    for (const r of rows ?? []) if (!seen.includes(r.group)) seen.push(r.group);
    return seen;
  }, [rows]);

  // Inline validation mirrors the server: 3-digit non-999 codes, non-empty
  // names, unique codes among active rows. `invalid` blocks save and rings the
  // offending fields.
  const invalid = useMemo(() => {
    const bad = new Set<string>();
    const activeByCode = new Map<string, string>();
    for (const r of rows ?? []) {
      const codeOk = /^\d{3}$/.test(r.code) && r.code !== "999";
      if (!codeOk || !r.name.trim()) bad.add(r.key);
      if (r.active && codeOk) {
        const prev = activeByCode.get(r.code);
        if (prev) {
          bad.add(r.key);
          bad.add(prev);
        } else activeByCode.set(r.code, r.key);
      }
    }
    return bad;
  }, [rows]);

  const changed = (rows ?? []).filter((r) => snapshot.current.get(r.key) !== serialize(r)).length;
  const canSave = changed > 0 && invalid.size === 0 && !busy;

  const patch = useCallback((key: string, next: Partial<ApiRow>) => {
    setRows((rs) => (rs ?? []).map((r) => (r.key === key ? { ...r, ...next } : r)));
    setOk(false);
  }, []);
  const renameGroup = (from: string, to: string) => {
    setRows((rs) => (rs ?? []).map((r) => (r.group === from ? { ...r, group: to } : r)));
    setOk(false);
  };
  const removeUnsaved = useCallback((key: string) => {
    // Only rows that never existed server-side may be removed outright —
    // saved rows retire via the Active toggle (archive-don't-delete).
    setRows((rs) => (rs ?? []).filter((r) => !(r.key === key && r.id === null)));
    setOk(false);
  }, []);
  const addCategory = (group: string) => {
    const key = `add-${newKey.current++}`;
    setRows((rs) => [
      ...(rs ?? []),
      { id: null, key, code: "", name: "", group, description: "", active: true, defaultPositionId: null },
    ]);
    setOk(false);
  };
  const addGroup = () => {
    const base = t("newGroup");
    let name = base;
    let n = 2;
    while (groupOrder.includes(name)) name = `${base} ${n++}`;
    addCategory(name);
  };

  // Stage (never save) the built-in defaults: append categories whose code is
  // missing entirely and fill blank descriptions on matching codes. Existing
  // names, groups, archived state, and non-empty descriptions are untouched —
  // the human reviews the staged changes and saves, like any other edit.
  const loadDefaults = () => {
    if (!rows) return;
    const { rows: merged, missing, filled } = mergeDefaultMinistries(rows);
    const additions: Row[] = missing.map((e) => ({
      id: null,
      key: `add-${newKey.current++}`,
      code: e.code,
      name: e.name,
      group: e.group,
      description: e.description,
      active: true,
      defaultPositionId: null,
    }));
    setRows([...merged, ...additions]);
    setDefaultsResult({ added: additions.length, filled });
    setOk(false);
  };

  async function save() {
    if (!rows) return;
    setBusy(true);
    setError(null);
    setOk(false);
    try {
      const res = await fetch("/api/ministries", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ministries: rows.map((r) => ({
            id: r.id ?? undefined,
            code: r.code,
            name: r.name,
            group: r.group,
            description: r.description,
            active: r.active,
            defaultPositionId: r.defaultPositionId,
          })),
          // Stale-editor guard: only ids we loaded may be archived by our save.
          knownIds: rows.filter((r) => r.id).map((r) => r.id as string),
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        // Attach the payload so useThrownErrorMessage can translate the code.
        throw Object.assign(new Error((body as { error?: string } | null)?.error ?? "request failed"), { payload: body });
      }
      adopt((await res.json()) as { rows: ApiRow[] });
      setOk(true);
    } catch (err) {
      setError(thrown(err, t("saveFailed")));
    } finally {
      setBusy(false);
    }
  }

  if (!rows && !error) return <p className="text-sm text-stone-400">{t("loading")}</p>;

  return (
    <div className="space-y-4" data-testid="budget-categories">
      <div>
        <h1 className="text-2xl font-bold">{t("title")}</h1>
        <p className="mt-0.5 text-sm text-stone-500">{t("subtitle")}</p>
      </div>

      <p className="rounded-lg bg-amber-50 p-2.5 text-xs text-amber-900">⚠ {t("renameWarning")}</p>

      {error && <p className="rounded-lg bg-red-50 p-2 text-sm text-red-700">{error}</p>}
      {ok && (
        <p className="rounded-lg bg-emerald-50 p-2 text-sm text-emerald-800" data-testid="ministries-saved">
          {t("saved")}
        </p>
      )}
      {defaultsResult && (
        <p className="rounded-lg bg-sky-50 p-2 text-sm text-sky-900" data-testid="defaults-loaded">
          {defaultsResult.added + defaultsResult.filled > 0
            ? t("defaultsLoaded", defaultsResult)
            : t("defaultsNoop")}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Link className="btn-secondary" href="/positions" data-testid="nav-manage-positions">
          {t("managePositions")}
        </Link>
        <button
          className="btn-secondary"
          onClick={loadDefaults}
          disabled={busy}
          title={t("loadDefaultsTitle")}
          data-testid="load-defaults"
        >
          {t("loadDefaults")}
        </button>
        <button className="btn-secondary" onClick={addGroup} data-testid="add-group">
          {t("addGroup")}
        </button>
      </div>

      {groupOrder.map((group) => (
        <GroupCard
          key={group}
          group={group}
          rows={(rows ?? []).filter((r) => r.group === group)}
          invalid={invalid}
          positions={positions}
          positionsById={positionsById}
          onRenameGroup={renameGroup}
          onPatch={patch}
          onRemove={removeUnsaved}
          onAddCategory={addCategory}
        />
      ))}

      <div className="sticky bottom-0 -mx-4 -mb-6 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-stone-200 bg-white/90 px-4 py-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] backdrop-blur">
        <button className="btn-primary" disabled={!canSave} onClick={save} data-testid="ministries-save">
          {busy ? t("saving") : changed > 0 ? t("save", { count: changed }) : t("saveNone")}
        </button>
        {changed > 0 && (
          <button className="btn-secondary" onClick={() => void load()} disabled={busy}>
            {t("discard")}
          </button>
        )}
        <span className="ml-auto text-xs text-stone-400">{t("reservedNote")}</span>
      </div>
    </div>
  );
}

function GroupCard({
  group,
  rows,
  invalid,
  positions,
  positionsById,
  onRenameGroup,
  onPatch,
  onRemove,
  onAddCategory,
}: {
  group: string;
  rows: Row[];
  invalid: Set<string>;
  positions: PositionOption[];
  positionsById: Map<string, PositionOption>;
  onRenameGroup: (from: string, to: string) => void;
  onPatch: (key: string, next: Partial<ApiRow>) => void;
  onRemove: (key: string) => void;
  onAddCategory: (group: string) => void;
}) {
  const t = useTranslations("Ministries");
  // Local state so typing the group name doesn't re-bucket rows on every
  // keystroke; the rename commits on blur.
  const [name, setName] = useState(group);
  useEffect(() => setName(group), [group]);
  const activeCount = rows.filter((r) => r.active).length;

  return (
    <div className="card space-y-1 p-4" data-testid="ministry-group">
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <input
          className="input max-w-xs font-semibold"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => name.trim() && name !== group && onRenameGroup(group, name.trim())}
          aria-label={t("groupNameAria")}
        />
        <span className="text-xs text-stone-400">{t("countActive", { active: activeCount, total: rows.length })}</span>
        <button
          className="btn-secondary ml-auto text-xs"
          onClick={() => onAddCategory(group)}
          data-testid="add-category"
        >
          {t("addCategory")}
        </button>
      </div>

      <div className="hidden gap-3 px-1 pb-1 text-[11px] font-medium uppercase tracking-wide text-stone-400 sm:grid sm:grid-cols-[4.5rem_12rem_1fr_auto]">
        <span>{t("code")}</span>
        <span>{t("name")}</span>
        <span>{t("description")}</span>
        <span>{t("active")}</span>
      </div>

      {rows.map((r) => (
        <CategoryRow
          key={r.key}
          row={r}
          bad={invalid.has(r.key)}
          positions={positions}
          positionsById={positionsById}
          onPatch={onPatch}
          onRemove={onRemove}
        />
      ))}
    </div>
  );
}

/** Memoized: the catalog runs to dozens of rows, each with a position picker,
 *  and only the row being typed in changes identity per keystroke. */
const CategoryRow = memo(function CategoryRow({
  row: r,
  bad,
  positions,
  positionsById,
  onPatch,
  onRemove,
}: {
  row: Row;
  bad: boolean;
  positions: PositionOption[];
  positionsById: Map<string, PositionOption>;
  onPatch: (key: string, next: Partial<ApiRow>) => void;
  onRemove: (key: string) => void;
}) {
  const t = useTranslations("Ministries");
  return (
    <div className="border-t border-stone-100">
    <div
      className={`grid grid-cols-[4.5rem_1fr_auto] items-center gap-2 pt-2 sm:grid-cols-[4.5rem_12rem_1fr_auto] ${
        r.active ? "" : "opacity-60"
      }`}
      data-testid="ministry-row"
    >
      <input
        className={`input px-2 text-center font-mono ${bad ? "border-red-400 ring-1 ring-red-300" : ""}`}
        value={r.code}
        inputMode="numeric"
        maxLength={3}
        placeholder="000"
        aria-label={t("codeAria")}
        onChange={(e) => onPatch(r.key, { code: e.target.value.replace(/\D/g, "").slice(0, 3) })}
      />
      <input
        className={`input ${bad && !r.name.trim() ? "border-red-400 ring-1 ring-red-300" : ""} col-span-2 sm:col-span-1`}
        value={r.name}
        aria-label={t("nameAria")}
        onChange={(e) => onPatch(r.key, { name: e.target.value })}
      />
      <input
        className="input col-span-2 text-sm text-stone-600 sm:col-span-1"
        value={r.description}
        placeholder={t("descriptionPlaceholder")}
        aria-label={t("description")}
        data-testid="ministry-description"
        onChange={(e) => onPatch(r.key, { description: e.target.value })}
      />
      {r.id === null && (
        <button
          type="button"
          className="justify-self-end rounded-full px-2 py-1 text-xs font-semibold text-stone-400 hover:bg-red-50 hover:text-red-600"
          onClick={() => onRemove(r.key)}
          aria-label={t("removeUnsavedAria", { name: r.name || r.code || t("newCategoryFallback") })}
          data-testid="ministry-remove-unsaved"
        >
          ✕
        </button>
      )}
      <button
        type="button"
        role="switch"
        aria-checked={r.active}
        onClick={() => onPatch(r.key, { active: !r.active })}
        className={`justify-self-end rounded-full px-2.5 py-1 text-xs font-semibold ${
          r.active ? "bg-emerald-100 text-emerald-800" : "bg-stone-200 text-stone-600"
        }`}
        data-testid="ministry-active-toggle"
      >
        {r.active ? t("active") : t("archived")}
      </button>
    </div>
    <DefaultApproverRow
      row={r}
      positions={positions}
      positionsById={positionsById}
      onPatch={onPatch}
    />
    </div>
  );
});

/** The per-category "Default approver" sub-line: a Position picker plus a live
 *  "routes to" preview of the holder who would be pre-filled (the first
 *  approval-eligible holder). Ineligible holders are hidden from routing, so an
 *  all-ineligible position warns that nothing will pre-fill. */
function DefaultApproverRow({
  row,
  positions,
  positionsById,
  onPatch,
}: {
  row: Row;
  positions: PositionOption[];
  positionsById: Map<string, PositionOption>;
  onPatch: (key: string, next: Partial<ApiRow>) => void;
}) {
  const t = useTranslations("Ministries");
  const positionLabel = usePositionLabel();
  const selected = row.defaultPositionId ? positionsById.get(row.defaultPositionId) : undefined;
  const primary = selected?.holders.find((h) => h.eligibility === "ok");
  // Keep a now-archived (or unknown) selected position visible so its default
  // isn't silently dropped from the dropdown.
  const options = positions.filter((p) => p.active || p.id === row.defaultPositionId);

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2 pl-1 text-xs">
      <span className="text-stone-500">{t("defaultApprover")}</span>
      <select
        className="input h-auto w-auto py-1 text-xs"
        value={row.defaultPositionId ?? ""}
        onChange={(e) => onPatch(row.key, { defaultPositionId: e.target.value || null })}
        data-testid="ministry-default-position"
        aria-label={t("defaultApprover")}
      >
        <option value="">{t("defaultApproverNone")}</option>
        {options.map((p) => (
          <option key={p.id} value={p.id}>
            {p.active
              ? positionLabel(p)
              : t("positionArchivedOption", { name: positionLabel(p) })}
          </option>
        ))}
      </select>
      {selected &&
        (primary ? (
          <span className="text-emerald-700" data-testid="routes-to">
            {t("routesTo", { name: primary.name })}
          </span>
        ) : selected.holders.length ? (
          <span className="text-amber-700">⚠ {t("routesNobody")}</span>
        ) : (
          <span className="text-stone-400">{t("routesNoHolder")}</span>
        ))}
    </div>
  );
}
