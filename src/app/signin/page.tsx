import { redirect } from "next/navigation";
import { preconnect } from "react-dom";
import { getTranslations } from "next-intl/server";
import { currentUserId } from "@/auth";
import { isAuthTestMode } from "@/lib/config";
import { isCanary } from "@/lib/brand/canary";
import { firebaseWebConfig } from "@/lib/firebase-admin";
import SignInCard from "@/components/SignInCard";
import CanaryBadge from "@/components/CanaryBadge";
import LocaleSwitcher from "@/components/LocaleSwitcher";
import ScopedMessages from "@/i18n/ScopedMessages";

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ return?: string }>;
}) {
  // "?return=<path>" carries a post-login destination (e.g. a vouch QR opened
  // logged-out from a camera app). Same-origin relative paths only.
  const { return: rawReturn } = await searchParams;
  const returnTo =
    rawReturn && rawReturn.startsWith("/") && !rawReturn.startsWith("//") ? rawReturn : null;
  if (await currentUserId()) redirect(returnTo ?? "/");
  const t = await getTranslations("SignIn");
  const firebaseConfig = firebaseWebConfig();
  if (firebaseConfig && !("emulator" in firebaseConfig)) {
    // The Firebase SDK loads Google's iframe API from here before it can open
    // the popup (on mobile, as soon as the page mounts).
    preconnect("https://apis.google.com");
  }

  return (
    <div className="mx-auto mt-16 max-w-md short:mt-4">
      <div className="card p-8 text-center short:p-5">
        {/* Sign-in is a once-per-device screen, so the brand hero compresses
            (not disappears) on a short viewport to pull the controls up. */}
        <div className="keyboard-smooth text-5xl short:text-3xl" aria-hidden>
          ⛪
        </div>
        <h1 className="keyboard-smooth mt-3 text-2xl font-bold text-indigo-700 short:mt-1 short:text-xl">Numbers</h1>
        {isCanary() && (
          <div className="mt-2">
            <CanaryBadge />
          </div>
        )}
        <div className="collapse-short">
          <p className="pt-1 text-sm text-stone-500">{t("tagline")}</p>
        </div>

        <ScopedMessages scope="/signin">
          <SignInCard firebaseConfig={firebaseConfig} testMode={isAuthTestMode()} returnTo={returnTo} />
        </ScopedMessages>
      </div>
      <div className="mt-4 flex items-center justify-center gap-1 text-stone-400">
        <span aria-hidden className="text-sm">
          🌐
        </span>
        <LocaleSwitcher />
      </div>
    </div>
  );
}
