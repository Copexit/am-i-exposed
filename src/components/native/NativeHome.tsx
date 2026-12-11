"use client";

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AddressInput } from "@/components/AddressInput";
import { ScanHistory } from "@/components/ScanHistory";
import { EXAMPLES, truncateId } from "@/lib/constants";
import { getTxHeuristicSteps } from "@/lib/analysis/heuristic-steps";
import type { HomeProps } from "@/components/home/Home";
import { SupportCard } from "./SupportCard";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_MOBILE_APP = process.env.NEXT_PUBLIC_DESKTOP === "1" && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";

/**
 * Scan screen of the native apps. The website's landing (hero, Analyst Lens,
 * How it works) exists to convince visitors; someone who installed the app
 * already decided, so it opens straight into the input.
 */
export function NativeHome({
  onSubmit, inputRef, scans, bookmarks, onClearScans, onRemoveBookmark, onClearBookmarks, onExportBookmarks, onImportBookmarks,
}: HomeProps) {
  const { t } = useTranslation();
  const checks = getTxHeuristicSteps().length;
  const hasHistory = scans.length > 0 || bookmarks.length > 0;
  // A few examples teach the idea; the full list is one tap away
  const [allExamples, setAllExamples] = useState(false);
  const examples = allExamples ? EXAMPLES : EXAMPLES.slice(0, 5);

  return (
    <div className="w-full max-w-3xl mx-auto px-6 py-8 space-y-6">
      <div className="space-y-1">
        {/* Phones: the app bar already says Scan */}
        <h1 className="hidden sm:block text-xl font-semibold text-foreground">{t("native.home.title", { defaultValue: "Scan" })}</h1>
        <p className="text-sm text-muted">
          {t("native.home.subtitle", {
            n: checks,
            defaultValue: "Paste a Bitcoin address or transaction ID. xpub/zpub, PSBT and raw transactions work too. {{n}} checks run on this device.",
          })}
        </p>
      </div>

      <AddressInput
        onSubmit={onSubmit}
        isLoading={false}
        inputRef={inputRef}
        {...(IS_MOBILE_APP ? { placeholder: t("native.home.placeholderShort", { defaultValue: "Address, txid, xpub" }) } : {})}
      />

      {hasHistory ? (
        <div className="rounded-xl border border-hairline bg-surface-1/60 p-3">
          <ScanHistory
            scans={scans}
            bookmarks={bookmarks}
            examples={EXAMPLES}
            onSelect={onSubmit}
            onClearScans={onClearScans}
            onRemoveBookmark={onRemoveBookmark}
            onClearBookmarks={onClearBookmarks}
            onExportBookmarks={onExportBookmarks}
            onImportBookmarks={onImportBookmarks}
          />
        </div>
      ) : (
        <section className="space-y-2">
          <h2 className="text-xs font-medium uppercase tracking-wider text-muted">
            {t("native.home.examples", { defaultValue: "Try an example" })}
          </h2>
          <ul className="divide-y divide-hairline rounded-xl border border-hairline bg-surface-1/60">
            {examples.map((ex) => (
              <li key={ex.input}>
                <button
                  type="button"
                  onClick={() => onSubmit(ex.input)}
                  className="w-full flex items-center gap-3 px-3 py-2 pointer-coarse:min-h-12 text-left hover:bg-surface-inset transition-colors"
                >
                  <span className="flex-1 min-w-0 text-sm text-foreground truncate">{t(ex.labelKey, { defaultValue: ex.labelDefault })}</span>
                  <span className="hidden sm:inline num text-[11px] text-faint">{truncateId(ex.input)}</span>
                  <span className={`min-w-7 shrink-0 whitespace-nowrap text-right text-sm font-bold ${ex.hintColor}`}>{ex.hintKey ? t(ex.hintKey, { defaultValue: ex.hint }) : ex.hint}</span>
                </button>
              </li>
            ))}
          </ul>
          {!allExamples && EXAMPLES.length > examples.length && (
            <button type="button" onClick={() => setAllExamples(true)} className="w-full min-h-[44px] text-sm text-bitcoin hover:underline">
              {t("native.home.allExamples", { count: EXAMPLES.length, defaultValue: "Show all {{count}} examples" })}
            </button>
          )}
        </section>
      )}

      <SupportCard />
    </div>
  );
}
