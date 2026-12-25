"use client";

import { useMemo } from "react";
import {
  NextIntlClientProvider,
  useLocale,
  useMessages,
  type AbstractIntlMessages,
} from "next-intl";

/** A nested provider replaces its parent's messages; this one adds to them. */
export default function MergeMessages({
  messages,
  children,
}: {
  messages: { [key: string]: unknown };
  children: React.ReactNode;
}) {
  const locale = useLocale();
  const inherited = useMessages();
  const merged = useMemo(
    () => ({ ...inherited, ...messages }) as AbstractIntlMessages,
    [inherited, messages]
  );
  return (
    <NextIntlClientProvider locale={locale} messages={merged}>
      {children}
    </NextIntlClientProvider>
  );
}
