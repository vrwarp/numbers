"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import type { PWAInstallElement } from "@khmyznikov/pwa-install";
import { isEmbeddedBrowser, isStandaloneDisplay } from "@/lib/embedded-browser";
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

  useEffect(() => {
    if (isStandaloneDisplay() || isEmbeddedBrowser()) {
      setPwaInstallAvailable(false);
      return;
    }
    let cancelled = false;
    import("@khmyznikov/pwa-install")
      .then(() => {
        if (!cancelled) setLoaded(true);
      })
      .catch(() => {
        // Progressive enhancement: ignore load failure silently.
      });
    return () => {
      cancelled = true;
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
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<OpenPwaInstallDetail>).detail || {};
      el.manualHowTo = Boolean(detail.howTo);
      el.showDialog(Boolean(detail.force));
    };

    el.addEventListener("pwa-install-available-event", onAvailable);
    el.addEventListener("pwa-install-success-event", onSuccess);
    window.addEventListener(PWA_INSTALL_EVENT, onOpen);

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
