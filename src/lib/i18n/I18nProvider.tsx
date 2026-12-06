"use client";

import { useEffect, useRef } from "react";
import { I18nextProvider } from "react-i18next";
import { MotionConfig } from "motion/react";
import i18n, { detectPreferredLanguage, loadLateStrings } from "./config";
import { type ReactNode } from "react";

export function I18nProvider({ children }: { children: ReactNode }) {
  const applied = useRef(false);

  // Apply detected language after hydration to avoid server/client mismatch.
  // The i18n config initializes with "en" so the first render matches the
  // static HTML. This effect switches to the user's preferred language.
  useEffect(() => {
    if (applied.current) return;
    applied.current = true;
    // Finding and remediation strings: needed by result views only, fetched once the page is up
    void loadLateStrings();
    const preferred = detectPreferredLanguage();
    if (preferred !== "en") {
      // Fire-and-forget: i18next logs load failures and keeps the current language.
      void i18n.changeLanguage(preferred);
    }
  }, []);

  return (
    <I18nextProvider i18n={i18n}>
      <MotionConfig reducedMotion="user">{children}</MotionConfig>
    </I18nextProvider>
  );
}
