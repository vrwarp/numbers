"use client";

import { useLocale, useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { LOCALES, LOCALE_COOKIE, LOCALE_LABELS, LOCALE_SHORT_LABELS } from "@/lib/locales";

/** The last language picked on this page load, across every mounted switcher. */
let lastRequested: string | null = null;

/**
 * Language picker. The cookie is the runtime source of truth — written here,
 * read by src/i18n/request.ts on the refresh; when signed in the choice is
 * also persisted to User.locale so it follows the user to their next device
 * (sign-in copies it back into the cookie).
 *
 * Four looks: "full" (sign-in page) is a plain select showing the language's
 * own name; "compact" (NavBar) is a small chip showing a one-glyph badge
 * (EN / 简 / 繁) with an invisible native select stretched over it, so a tap
 * still opens the platform picker with the full language names — the chip
 * stays narrow enough for a phone-width nav with CJK link labels; "row"
 * (account menu) is a full-width menu row — a "Language" label plus that same
 * badge chip — with the invisible select stretched over the WHOLE row, so a
 * tap anywhere on the row opens the picker like the sibling menu links do;
 * "prominent" (empty Receipts screen) is a globe + "Language" caption over a
 * fluid segmented control of equal-width cells, each labelled with its
 * language's own name, sized to catch a brand-new user's eye.
 */
export default function LocaleSwitcher({
  signedIn = false,
  variant = "full",
  className = "",
}: {
  signedIn?: boolean;
  variant?: "full" | "compact" | "prominent" | "row";
  className?: string;
}) {
  const locale = useLocale();
  const router = useRouter();
  const t = useTranslations("Common");

  function change(next: string) {
    document.cookie = `${LOCALE_COOKIE}=${next}; path=/; max-age=${365 * 24 * 60 * 60}; samesite=lax`;
    if (signedIn) {
      fetch("/api/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ locale: next }),
      }).catch(() => {});
    }
    // Tapping the language already on screen records the choice, but there is
    // nothing to re-render — unless a switch away from it is still in flight.
    const settled = next === locale && (lastRequested ?? locale) === locale;
    lastRequested = next;
    if (!settled) router.refresh();
  }

  const options = LOCALES.map((l) => (
    <option key={l} value={l}>
      {LOCALE_LABELS[l]}
    </option>
  ));

  if (variant === "prominent") {
    // A quiet segmented control, not a loud toggle: a neutral stone track with
    // a soft white "selected" pill (indigo *text*, never a saturated fill that
    // would out-shout the page's real CTAs). Everything sits horizontally —
    // the earlier vertical-CJK experiment read as decoration, not options, and
    // clashed with the horizontal English pill. The three native language names
    // share equal-width cells so they weigh evenly despite different lengths;
    // CJK rides a hair larger (15px vs 14px) to optically match the Latin
    // ascenders. A monochrome globe + "Language" caption labels the control at
    // a glance without a color spot. Width is fluid (max-w-xs) so it never
    // overflows the card on a narrow phone, and each cell is a 44px tap target.
    return (
      <div className={`w-full ${className}`} data-testid="locale-switcher-prominent">
        <div className="mb-2.5 flex items-center justify-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-stone-400">
          <svg
            aria-hidden
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.8}
            strokeLinecap="round"
            strokeLinejoin="round"
            className="h-3.5 w-3.5 shrink-0"
          >
            <circle cx="12" cy="12" r="9.5" />
            <path d="M2.5 12h19" />
            <path d="M12 2.5a15 15 0 0 1 0 19 15 15 0 0 1 0-19" />
          </svg>
          <span>{t("language")}</span>
        </div>
        <div
          className="mx-auto flex w-full max-w-xs gap-1 rounded-xl bg-stone-100 p-1"
          role="group"
          aria-label={t("language")}
        >
          {LOCALES.map((l) => {
            const active = l === locale;
            const cjk = l !== "en";
            return (
              <button
                key={l}
                type="button"
                onClick={() => change(l)}
                aria-current={active ? "true" : undefined}
                className={`flex min-h-11 flex-1 items-center justify-center rounded-lg px-1 transition-colors ${
                  cjk ? "text-[15px]" : "text-sm"
                } ${
                  active
                    ? "bg-white font-semibold text-indigo-700 shadow-sm"
                    : "font-normal text-stone-500 hover:text-stone-800"
                }`}
              >
                {LOCALE_LABELS[l]}
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  if (variant === "compact") {
    return (
      <span
        className={`relative inline-flex shrink-0 items-center gap-0.5 rounded-lg px-2 py-1.5 text-sm text-stone-600 hover:bg-stone-100 ${className}`}
      >
        <span aria-hidden>{LOCALE_SHORT_LABELS[locale as keyof typeof LOCALE_SHORT_LABELS] ?? locale}</span>
        <span aria-hidden className="text-[10px] text-stone-400">
          ▾
        </span>
        <select
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          value={locale}
          onChange={(e) => change(e.target.value)}
          aria-label={t("language")}
          data-testid="locale-switcher"
        >
          {options}
        </select>
      </span>
    );
  }

  if (variant === "row") {
    // The select is stretched over the whole row (not just the chip), so a tap
    // anywhere — label included — opens the native picker, matching the plain
    // links above and below it. The chip stays a white ring badge so it reads
    // as the current value against the row's stone-100 hover.
    return (
      <div
        className={`relative flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-sm text-stone-700 hover:bg-stone-100 ${className}`}
      >
        <span aria-hidden>{t("language")}</span>
        <span
          aria-hidden
          className="inline-flex items-center gap-0.5 rounded-md bg-white px-2 py-0.5 text-xs font-medium text-stone-600 ring-1 ring-stone-200"
        >
          {LOCALE_SHORT_LABELS[locale as keyof typeof LOCALE_SHORT_LABELS] ?? locale}
          <span className="text-[10px] text-stone-400">▾</span>
        </span>
        <select
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          value={locale}
          onChange={(e) => change(e.target.value)}
          aria-label={t("language")}
          data-testid="locale-switcher"
        >
          {options}
        </select>
      </div>
    );
  }

  return (
    <select
      className={`rounded-lg border border-transparent bg-transparent px-1.5 py-1.5 text-sm text-stone-500 hover:bg-stone-100 ${className}`}
      value={locale}
      onChange={(e) => change(e.target.value)}
      aria-label={t("language")}
      data-testid="locale-switcher"
    >
      {options}
    </select>
  );
}
