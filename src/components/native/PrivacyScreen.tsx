"use client";

import { useEffect, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { EyeOff } from "lucide-react";
import { createLocalStorageStore } from "@/hooks/createLocalStorageStore";
import { setPrivacyScreen } from "@/lib/platform";
import { appLockStore } from "./AppLock";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_MOBILE_APP = process.env.NEXT_PUBLIC_DESKTOP === "1" && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";

const privacyScreenStore = createLocalStorageStore<boolean>("ami-privacy-screen", false, (raw) => raw === "1", (v) => (v ? "1" : ""));

/**
 * Applies the privacy screen at start and whenever it changes (phone app only).
 * Always on while the app lock is on: the recent apps thumbnail is taken before the lock screen can paint.
 */
export function usePrivacyScreen(): void {
  useEffect(() => {
    if (!IS_MOBILE_APP) return;
    const apply = () => void setPrivacyScreen(privacyScreenStore.getSnapshot() || appLockStore.getSnapshot());
    apply();
    // Both stores notify through the same storage event
    return privacyScreenStore.subscribe(apply);
  }, []);
}

/** Settings row: off by default, since it also blocks the user's own screenshots. */
export function PrivacyScreenSetting() {
  const { t } = useTranslation();
  const chosen = useSyncExternalStore(privacyScreenStore.subscribe, privacyScreenStore.getSnapshot, () => false);
  const locked = useSyncExternalStore(appLockStore.subscribe, appLockStore.getSnapshot, () => false);
  // The app lock forces it on (see usePrivacyScreen): show that instead of a switch that says off
  const on = chosen || locked;
  if (!IS_MOBILE_APP) return null;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      disabled={locked}
      onClick={() => privacyScreenStore.set(!chosen)}
      className="disabled:cursor-default disabled:opacity-70 w-full flex items-center gap-3 rounded-xl border border-card-border bg-surface-inset/60 px-4 py-3 min-h-[56px] text-left cursor-pointer"
    >
      <EyeOff size={18} className="shrink-0 text-muted" aria-hidden="true" />
      <span className="flex-1 min-w-0">
        <span className="block text-sm text-foreground">{t("native.privacyScreen.title", { defaultValue: "Privacy screen" })}</span>
        <span className="block text-xs text-muted">
          {t("native.privacyScreen.desc", { defaultValue: "Hides the app in recent apps and blocks screenshots and screen recording." })}
          {locked && ` ${t("native.privacyScreen.lockedOn", { defaultValue: "Always on while the app lock is on." })}`}
        </span>
      </span>
      <span className={`shrink-0 inline-flex h-6 w-11 items-center rounded-full p-0.5 transition-colors ${on ? "bg-bitcoin" : "bg-muted/40"}`} aria-hidden="true">
        <span className={`size-5 rounded-full bg-white transition-transform ${on ? "translate-x-5" : ""}`} />
      </span>
    </button>
  );
}
