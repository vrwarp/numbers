"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import type { PWAInstallElement } from "@khmyznikov/pwa-install";
import { isEmbeddedBrowser, isStandaloneDisplay, whenIdle } from "@/lib/embedded-browser";
import {
  PWA_INSTALL_EVENT,
  setPwaInstallAvailable,
  type OpenPwaInstallDetail,
} from "@/lib/pwa-install";

/**
 * App-wide PWA install runtime (mounted once in layout.tsx, like
 * NotificationsRuntime and FeedbackRuntime).
 *
 * Loads `@khmyznikov/pwa-install` client-side only (LitElement touches
 * HTMLElement at import time, so it must never execute during SSR). Runs in
 * manual mode (`manual-apple` + `manual-chrome`) so it never auto-prompts on
 * page load; surfaces call `openPwaInstall()` to show the dialog on demand.
 */
export default function PwaInstallRuntime({ themeColor }: { themeColor: string }) {
  const t = useTranslations("PwaInstall");
  const ref = useRef<PWAInstallElement | null>(null);
  const [loaded, setLoaded] = useState(false);
  const earlyPrompt = useRef<Event | null>(null);
  const earlyOpen = useRef<OpenPwaInstallDetail | null>(null);
  const stopEarly = useRef<() => void>(() => {});

  useEffect(() => {
    if (isStandaloneDisplay() || isEmbeddedBrowser()) {
      setPwaInstallAvailable(false);
      return;
    }
    let cancelled = false;
    let started = false;
    const load = () => {
      if (started) return;
      started = true;
      import("@khmyznikov/pwa-install")
        .then(() => {
          if (!cancelled) setLoaded(true);
        })
        .catch(() => {
          // Progressive enhancement: ignore load failure silently.
        });
    };
    // The browser fires this once, usually before the library is up — hold it.
    const onPrompt = (e: Event) => {
      e.preventDefault();
      earlyPrompt.current = e;
    };
    // A surface asked for the dialog before the idle load: load now, then open.
    const onEarlyOpen = (e: Event) => {
      earlyOpen.current = (e as CustomEvent<OpenPwaInstallDetail>).detail || {};
      load();
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener(PWA_INSTALL_EVENT, onEarlyOpen);
    stopEarly.current = () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener(PWA_INSTALL_EVENT, onEarlyOpen);
    };
    // The library is ~160 KB of JS nobody needs during first paint.
    const cancelIdle = whenIdle(load);
    return () => {
      cancelled = true;
      cancelIdle();
      stopEarly.current();
    };
  }, []);

  useEffect(() => {
    if (!loaded) return;
    const el = ref.current;
    if (!el) return;

    // Sync availability if the element already finished initializing.
    if (el.isInstallAvailable && !el.isUnderStandaloneMode) {
      setPwaInstallAvailable(true);
    }

    const onAvailable = () => {
      if (!el.isUnderStandaloneMode) setPwaInstallAvailable(true);
    };
    const onSuccess = () => {
      setPwaInstallAvailable(false);
    };
    const show = (detail: OpenPwaInstallDetail) => {
      el.manualHowTo = Boolean(detail.howTo);
      el.showDialog(Boolean(detail.force));
    };
    const onOpen = (e: Event) => {
      show((e as CustomEvent<OpenPwaInstallDetail>).detail || {});
    };

    el.addEventListener("pwa-install-available-event", onAvailable);
    el.addEventListener("pwa-install-success-event", onSuccess);
    window.addEventListener(PWA_INSTALL_EVENT, onOpen);

    stopEarly.current();
    if (earlyPrompt.current) {
      el.externalPromptEvent = earlyPrompt.current as typeof el.externalPromptEvent;
      earlyPrompt.current = null;
    }
    if (earlyOpen.current) {
      const detail = earlyOpen.current;
      earlyOpen.current = null;
      // The element hides its own dialog while initializing (manual mode).
      void el.updateComplete.then(() => show(detail));
    }

    return () => {
      el.removeEventListener("pwa-install-available-event", onAvailable);
      el.removeEventListener("pwa-install-success-event", onSuccess);
      window.removeEventListener(PWA_INSTALL_EVENT, onOpen);
      setPwaInstallAvailable(false);
    };
  }, [loaded]);

  if (!loaded) return null;

  return (
    <pwa-install
      ref={ref}
      manifest-url="/manifest.webmanifest"
      manual-apple="true"
      manual-chrome="true"
      use-local-storage="true"
      install-description={t("description")}
      styles={{ "--tint-color": themeColor }}
    />
  );
}
