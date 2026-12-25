"use client";

/**
 * The explicit "Connect signing on this device" step (docs/ESIGN_DESIGN.md
 * §9.2). Signing on the production Firestore backend needs a Google popup, and
 * iOS/Safari only lets a popup through when window.open runs inside the click
 * that triggered it — so every e-sign surface establishes the session up front
 * from THIS button instead of letting the popup surface mid-ceremony (where an
 * intervening fetch has already forfeited the gesture and Safari blocks it).
 *
 * The mock backend has no Firebase and the emulator signs in silently, so
 * `hasSigningSession` reports "ready" immediately there and this card never
 * shows — the gate is invisible except on the real backend.
 *
 * COPY CONTRACT — three constraints, each learned the hard way:
 *
 * 1. It is NOT a once-per-device step and must never promise that it is.
 *    SignInCard signs out of Firebase on every numbers login (firebase-client's
 *    "verified posture"); the restored session lives in IndexedDB, which WebKit
 *    evicts after ~7 days unvisited while our own cookie runs 90; and an
 *    installed home-screen app is a separate storage container from the
 *    browser. Three causes, so `Esign.connectBody` says "again from time to
 *    time" and names none of them — a string that picked one would be wrong for
 *    members hitting another.
 * 2. Never call this "verification" or "confirmation". Both are taken:
 *    verify/验证 is signature-chain verification (`Verify.failedTitle` is
 *    literally "Verification failed") and row verification (`Review.verifyAll`);
 *    confirm/确认 is VOUCHING (`NavBar.chipPending` "Waiting for confirmation",
 *    `Vouch.confirmLabel`). On a claim page this card renders directly above
 *    `ChainAlert`, so "Verification needed" there reads as a tamper warning,
 *    and "confirmation" sends members hunting for an officer to scan their QR.
 * 3. The title is a NEED, not a state, so it stays true on every surface and
 *    for both the never-enrolled and lapsed cases — one string, no selector.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  connectSigningSession,
  hasSigningSession,
  preloadSigningSession,
  type EsignEnv,
} from "@/lib/esign/client";
import { useThrownErrorMessage } from "@/lib/use-api-error";

export type SigningPhase = "checking" | "connect" | "ready";

/** Map a connect failure to a member-facing message, or null when it was just
 *  the member dismissing the Google window (not worth showing). Shared by the
 *  standalone gate and the chain-verification hook so the wording stays one. */
export function connectErrorMessage(
  err: unknown,
  t: (key: "connectBlocked" | "connectFailed") => string,
  thrown: (err: unknown, fallback: string) => string
): string | null {
  const code = (err as { code?: string })?.code ?? "";
  if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") {
    return null;
  }
  if (code === "auth/popup-blocked") return t("connectBlocked");
  return thrown(err, t("connectFailed"));
}

/**
 * Track whether this device needs the interactive connect step and drive it.
 * `phase` starts "checking" (popup-free probe of the restored session), then
 * settles to "ready" (session usable — render the real UI) or "connect" (show
 * the card). `connect` must be wired to a real click; it opens the popup.
 */
export function useSigningSession(env: EsignEnv | null) {
  const t = useTranslations("Esign");
  const thrown = useThrownErrorMessage();
  const [phase, setPhase] = useState<SigningPhase>("checking");
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // True only when "ready" was reached by an explicit connect() click, not by a
  // session restored on mount — lets callers auto-advance (e.g. straight into
  // the enroll consent) right after the Google popup without also popping a
  // modal on every later page load. Reset when a new env probe starts.
  const [justConnected, setJustConnected] = useState(false);

  // Callers re-load the env often (each roster change, each admin toggle).
  // Re-probing the same account must keep the phase it already settled on:
  // bouncing through "checking" unmounts the gated UI and re-fires every
  // effect keyed on `phase === "ready"`, which re-loads the env again.
  const probedAccount = useRef<string | null>(null);

  useEffect(() => {
    if (!env) return;
    let cancelled = false;
    const account = `${env.backend}:${env.me.userId}:${env.me.email}`;
    if (probedAccount.current !== account) {
      probedAccount.current = account;
      setPhase("checking");
    }
    setJustConnected(false);
    void (async () => {
      try {
        // Warm the SDK before we decide, so the connect click reaches
        // signInWithPopup with no async gap (the whole point of this gate).
        await preloadSigningSession(env);
        const ready = await hasSigningSession(env);
        if (!cancelled) setPhase(ready ? "ready" : "connect");
      } catch {
        if (!cancelled) setPhase("connect");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [env]);

  const connect = useCallback(async () => {
    if (!env) return;
    setConnecting(true);
    setError(null);
    try {
      await connectSigningSession(env);
      setJustConnected(true);
      setPhase("ready");
    } catch (err) {
      const message = connectErrorMessage(err, t, thrown);
      if (message) setError(message);
      setConnecting(false);
    }
  }, [env, t, thrown]);

  return { phase, connect, connecting, error, justConnected };
}

/** The connect prompt itself — one obvious button, plain words. */
export function SigningConnectCard({
  connect,
  connecting,
  error,
}: {
  connect: () => void;
  connecting: boolean;
  error: string | null;
}) {
  const t = useTranslations("Esign");
  return (
    <div className="space-y-2 rounded-xl border border-indigo-200 bg-indigo-50 p-4" data-testid="connect-signing">
      <p className="text-sm font-semibold text-indigo-900">{t("connectTitle")}</p>
      <p className="text-xs text-indigo-800/70">{t("connectBody")}</p>
      {error && (
        <p className="rounded-lg bg-red-50 p-2 text-sm text-red-700" data-testid="connect-signing-error">
          {error}
        </p>
      )}
      <button
        className="btn-primary"
        onClick={connect}
        disabled={connecting}
        data-testid="connect-signing-button"
      >
        {connecting ? t("connecting") : t("connectButton")}
      </button>
    </div>
  );
}

/**
 * Wrap an e-sign action region: renders the connect card until this device has
 * a signing session, then the children. `onReady` fires once when the session
 * becomes available (e.g. to kick off a data load the children depend on).
 */
export function SigningGate({
  env,
  onReady,
  children,
}: {
  env: EsignEnv | null;
  onReady?: () => void;
  children: React.ReactNode;
}) {
  const { phase, connect, connecting, error } = useSigningSession(env);
  const [announced, setAnnounced] = useState(false);

  useEffect(() => {
    if (phase === "ready" && !announced) {
      setAnnounced(true);
      onReady?.();
    }
  }, [phase, announced, onReady]);

  if (!env || phase === "checking") return null;
  if (phase === "connect") {
    return <SigningConnectCard connect={connect} connecting={connecting} error={error} />;
  }
  return <>{children}</>;
}
