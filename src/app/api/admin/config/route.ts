import { NextResponse } from "next/server";
import { handleApi, ApiError } from "@/lib/api";
import { requireAdmin } from "@/lib/admin/guard";
import { prisma } from "@/lib/prisma";
import {
  configFilePathPublic,
  readConfigFile,
  writeConfigValues,
} from "@/lib/config-file";
import {
  ADMIN_CONFIG_FIELDS,
  adminConfigField,
  normalizeConfigValue,
} from "@/lib/admin/config-schema";

export const runtime = "nodejs";

/**
 * Allowlisted deployment settings editor (docs/ADMIN.md "Guard-rails"). Only
 * ADMIN_CONFIG_FIELDS keys are readable/writable; secrets are write-only (the
 * client learns whether one is `set`, never its value). Writes merge into
 * <DATA_DIR>/config.json (hot-reloaded). Admin-gated + audited (redacted diff).
 */

export async function GET() {
  return handleApi(async () => {
    await requireAdmin();
    // One snapshot of the file: configValue()/configFileHas() stat it per call.
    const file = readConfigFile();
    const fields = ADMIN_CONFIG_FIELDS.map((f) => {
      const effective = file[f.key] ?? process.env[f.key];
      return {
        key: f.key,
        group: f.group,
        type: f.type,
        secret: !!f.secret,
        options: f.options ?? null,
        onValue: f.onValue ?? null,
        min: f.min ?? null,
        max: f.max ?? null,
        placeholder: f.placeholder ?? null,
        fromFile: file[f.key] !== undefined,
        set: !!effective?.trim(),
        // Secrets are never echoed; booleans report on/off; text/number/select
        // return their current value for editing.
        value: f.secret ? "" : (effective ?? ""),
      };
    });
    return NextResponse.json({ filePath: configFilePathPublic(), fields });
  });
}

export async function PATCH(req: Request) {
  return handleApi(async () => {
    const adminId = await requireAdmin();
    const body = (await req.json().catch(() => ({}))) as {
      values?: Record<string, unknown>;
      clear?: unknown;
    };
    const values = body.values && typeof body.values === "object" ? body.values : {};
    const clear = Array.isArray(body.clear) ? body.clear.filter((k): k is string => typeof k === "string") : [];

    const updates: Record<string, string | null> = {};
    const changed: { key: string; op: "set" | "clear"; secret: boolean }[] = [];

    for (const [key, raw] of Object.entries(values)) {
      const field = adminConfigField(key);
      if (!field) throw new ApiError(400, `${key} is not an editable setting`, "admin.unknownField");
      // Empty secret means "leave the stored value unchanged".
      if (field.secret && typeof raw === "string" && raw.trim() === "") continue;
      const normalized = normalizeConfigValue(field, raw);
      updates[key] = normalized;
      changed.push({ key, op: normalized === null ? "clear" : "set", secret: !!field.secret });
    }
    for (const key of clear) {
      const field = adminConfigField(key);
      if (!field) throw new ApiError(400, `${key} is not an editable setting`, "admin.unknownField");
      updates[key] = null;
      changed.push({ key, op: "clear", secret: !!field.secret });
    }

    if (changed.length === 0) throw new ApiError(400, "Nothing to change", "admin.nothingToChange");

    // Self-lockout guard: an admin whose access comes only from ADMIN_EMAILS
    // must not save a value that drops their own email — the change takes
    // effect immediately and there may be no other admin to undo it.
    if ("ADMIN_EMAILS" in updates) {
      const me = await prisma.user.findUnique({
        where: { id: adminId },
        select: { email: true, role: true },
      });
      const stillListed = (updates.ADMIN_EMAILS ?? "")
        .split(/[\s,]+/)
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)
        .includes(me?.email?.toLowerCase() ?? "");
      if (!stillListed && me?.role !== "admin") {
        throw new ApiError(400, "This change would remove your own admin access", "admin.selfLockout");
      }
    }

    writeConfigValues(updates);
    await prisma.auditEvent.create({
      data: {
        userId: adminId,
        action: "admin-config",
        // Redacted: keys + whether set/cleared, never secret values.
        detail: JSON.stringify({
          changed: changed.map((c) => ({
            key: c.key,
            op: c.op,
            ...(c.secret || c.op === "clear" ? {} : { value: updates[c.key] }),
          })),
        }),
      },
    });
    return NextResponse.json({ ok: true, changed: changed.map((c) => c.key) });
  });
}
