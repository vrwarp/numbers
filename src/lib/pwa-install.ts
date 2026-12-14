"use client";

/**
 * Client-side coordination for the app-wide `<pwa-install>` web component
 * (PwaInstallRuntime). Surfaces like AccountMenu and NotificationsCard dispatch
 * `PWA_INSTALL_EVENT` to open the dialog on demand without mounting duplicate
 * web components or auto-prompting users on page load.
 */
export const PWA_INSTALL_EVENT = "numbers:pwa-install";
export const PWA_INSTALL_AVAILABILITY_EVENT = "numbers:pwa-install-availability";

export interface OpenPwaInstallDetail {
  /** Jump straight to step-by-step instructions on Apple devices (hides screenshots). */
  howTo?: boolean;
  /** Force the dialog open even before the component's availability timer finishes. */
  force?: boolean;
}

let available = false;

export function isPwaInstallAvailable(): boolean {
  return available;
}

export function setPwaInstallAvailable(next: boolean): void {
  if (available === next) return;
  available = next;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(PWA_INSTALL_AVAILABILITY_EVENT, { detail: next }));
  }
}

export function subscribePwaInstallAvailability(listener: (isAvailable: boolean) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = () => listener(available);
  window.addEventListener(PWA_INSTALL_AVAILABILITY_EVENT, handler);
  return () => window.removeEventListener(PWA_INSTALL_AVAILABILITY_EVENT, handler);
}

export function openPwaInstall(detail: OpenPwaInstallDetail = {}): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(PWA_INSTALL_EVENT, { detail }));
}
