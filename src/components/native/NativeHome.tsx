"use client";

import { useTranslation } from "react-i18next";
import { AddressInput } from "@/components/AddressInput";
import { ScanHistory } from "@/components/ScanHistory";
import { EXAMPLES, truncateId } from "@/lib/constants";
import { getTxHeuristicSteps } from "@/lib/analysis/heuristic-steps";
import type { HomeProps } from "@/components/home/Home";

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

  return (
    <div className="w-full max-w-3xl mx-auto px-6 py-8 space-y-6">
      <div className="space-y-1">
        <h1 className="text-xl font-semibold text-foreground">{t("native.home.title", { defaultValue: "Scan" })}</h1>
        <p className="text-sm text-muted">
          {t("native.home.subtitle", {
            n: checks,
            defaultValue: "Address, transaction ID, xpub/zpub, PSBT or raw transaction. {{n}} checks run on this device.",
          })}
        </p>
      </div>

      <AddressInput onSubmit={onSubmit} isLoading={false} inputRef={inputRef} />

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
            {EXAMPLES.map((ex) => (
              <li key={ex.input}>
                <button
                  type="button"
                  onClick={() => onSubmit(ex.input)}
                  className="w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-surface-inset transition-colors"
                >
                  <span className="flex-1 min-w-0 text-sm text-foreground truncate">{t(ex.labelKey, { defaultValue: ex.labelDefault })}</span>
                  <span className="num text-[11px] text-faint">{truncateId(ex.input)}</span>
                  <span className={`min-w-7 shrink-0 whitespace-nowrap text-right text-sm font-bold ${ex.hintColor}`}>{ex.hintKey ? t(ex.hintKey, { defaultValue: ex.hint }) : ex.hint}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
