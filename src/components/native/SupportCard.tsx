"use client";

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Heart, X } from "lucide-react";

export const OPEN_SUPPORT_EVENT = "ami:open-support";
/** Opens the app settings (the connect sheet's "Turn on app lock") */
export const OPEN_SETTINGS_EVENT = "ami:open-settings";

const LAUNCHES_KEY = "ami-launches";
const NEXT_KEY = "ami-support-card-next";
/** First shown at the 5th launch; "Not now" or "Support" puts it off for 30 more launches. */
const FIRST_AT = 5;
const SNOOZE = 30;

const readInt = (key: string, fallback: number): number => {
  const n = Number.parseInt(localStorage.getItem(key) ?? "", 10);
  return Number.isFinite(n) ? n : fallback;
};

// Counted once per app start (module scope), not per visit to the Scan screen
let launches: number | null = null;
function countLaunch(): number {
  if (launches === null) {
    launches = readInt(LAUNCHES_KEY, 0) + 1;
    localStorage.setItem(LAUNCHES_KEY, String(launches));
  }
  return launches;
}

/**
 * Apps, Scan screen: a quiet, dismissable request for support, shown now and
 * then (5th launch, then every 30 launches after it is closed). Local count only.
 */
export function SupportCard() {
  const { t } = useTranslation();
  const [shown, setShown] = useState(() => {
    if (typeof window === "undefined") return false;
    return countLaunch() >= readInt(NEXT_KEY, FIRST_AT);
  });
  if (!shown) return null;

  const snooze = () => {
    localStorage.setItem(NEXT_KEY, String(countLaunch() + SNOOZE));
    setShown(false);
  };

  return (
    <aside className="relative rounded-xl border border-hairline bg-surface-1/60 p-4 pr-11" aria-labelledby="support-card-title" data-testid="support-card">
      <button
        type="button"
        onClick={snooze}
        aria-label={t("native.supportCard.notNow", { defaultValue: "Not now" })}
        className="absolute top-1.5 right-1.5 grid place-items-center size-11 rounded-lg text-muted hover:text-foreground hover:bg-surface-inset cursor-pointer"
      >
        <X size={16} aria-hidden="true" />
      </button>
      <div className="flex gap-3">
        <Heart size={18} className="mt-0.5 shrink-0 text-bitcoin" aria-hidden="true" />
        <div className="space-y-3">
          <div className="space-y-1">
            <h2 id="support-card-title" className="text-sm font-medium text-foreground">
              {t("native.supportCard.title", { defaultValue: "Free, open source, no ads, no tracking" })}
            </h2>
            <p className="text-sm text-muted leading-relaxed">
              {t("native.supportCard.body", { defaultValue: "am-i.exposed is kept going by tips. If it helped, a few sats keep it maintained." })}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => {
                snooze();
                window.dispatchEvent(new Event(OPEN_SUPPORT_EVENT));
              }}
              className="min-h-[44px] px-4 rounded-lg bg-bitcoin text-black text-sm font-semibold cursor-pointer"
            >
              {t("native.supportCard.support", { defaultValue: "Support" })}
            </button>
            <button
              type="button"
              onClick={snooze}
              className="min-h-[44px] px-4 rounded-lg border border-card-border text-sm text-foreground hover:bg-surface-inset cursor-pointer"
            >
              {t("native.supportCard.notNow", { defaultValue: "Not now" })}
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
}
