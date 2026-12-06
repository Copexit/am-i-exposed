"use client";

import { RotateCcw, Sliders, ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useAnalysisSettings } from "@/hooks/useAnalysisSettings";
import { useNetwork } from "@/context/NetworkContext";
import { backendClass } from "@/lib/api/backend-class";
import { GAP_LIMIT_STEPS, gapLimitToStep, stepToGapLimit } from "@/lib/analysis/settings";

export function AnalysisSettingsPanel() {
  const { t, i18n } = useTranslation();
  const { settings: analysisSettings, update: updateAnalysis, reset: resetAnalysis, DEFAULTS: ANALYSIS_DEFAULTS } = useAnalysisSettings();
  const { isUmbrel, customApiUrl } = useNetwork();
  const hosted = backendClass({ isUmbrel, customApiUrl }) === "public";
  const [analysisOpen, setAnalysisOpen] = useState(false);

  const isCustomized =
    analysisSettings.maxDepth !== ANALYSIS_DEFAULTS.maxDepth ||
    analysisSettings.minSats !== ANALYSIS_DEFAULTS.minSats ||
    analysisSettings.timeout !== ANALYSIS_DEFAULTS.timeout ||
    analysisSettings.skipLargeClusters !== ANALYSIS_DEFAULTS.skipLargeClusters ||
    analysisSettings.skipCoinJoins !== ANALYSIS_DEFAULTS.skipCoinJoins ||
    analysisSettings.walletGapLimit !== ANALYSIS_DEFAULTS.walletGapLimit ||
    analysisSettings.enableCache !== ANALYSIS_DEFAULTS.enableCache ||
    analysisSettings.boltzmannTimeout !== ANALYSIS_DEFAULTS.boltzmannTimeout;

  return (
    <>
      {/* Analysis settings toggle */}
      <div className="border-t border-card-border pt-1">
        <button
          onClick={() => setAnalysisOpen(!analysisOpen)}
          aria-expanded={analysisOpen}
          className="flex items-center gap-1.5 text-xs text-muted hover:text-foreground transition-colors cursor-pointer w-full py-1"
        >
          <Sliders size={12} />
          {analysisOpen ? <ChevronUp size={10} /> : <ChevronDown size={10} />}
          <span className="font-medium uppercase tracking-wider">{t("settings.analysis", { defaultValue: "Analysis" })}</span>
          {isCustomized && (
            <span className="ml-auto text-xs text-bitcoin">
              {t("settings.customized", { defaultValue: "Customized" })}
            </span>
          )}
        </button>
      </div>

      {analysisOpen && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-foreground uppercase tracking-wider">
              {t("settings.analysisSettings", { defaultValue: "Analysis Settings" })}
            </span>
            <button
              onClick={resetAnalysis}
              className="inline-flex items-center gap-1 text-xs text-muted hover:text-foreground transition-colors cursor-pointer"
            >
              <RotateCcw size={12} />
              {t("settings.resetDefaults", { defaultValue: "Reset" })}
            </button>
          </div>

          {/* Max depth slider */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label htmlFor="analysis-depth" className="text-xs text-muted">
                {t("settings.maxDepth", { defaultValue: "Chain depth (hops)" })}
              </label>
              <span className="text-xs font-mono text-foreground tabular-nums">{analysisSettings.maxDepth}</span>
            </div>
            <input
              id="analysis-depth"
              type="range"
              min={1}
              max={50}
              step={1}
              value={analysisSettings.maxDepth}
              onChange={(e) => updateAnalysis({ maxDepth: Number(e.target.value) })}
              className="w-full h-1.5 bg-surface-inset rounded-full appearance-none cursor-pointer accent-bitcoin"
            />
            <div className="flex justify-between text-[10px] text-muted/60 mt-0.5">
              <span>1</span>
              <span>25</span>
              <span>50</span>
            </div>
          </div>

          {/* Min sats threshold */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label htmlFor="analysis-minsats" className="text-xs text-muted">
                {t("settings.minSats", { defaultValue: "Min sats to trace" })}
              </label>
              <span className="text-xs font-mono text-foreground tabular-nums">{analysisSettings.minSats.toLocaleString(i18n.language)}</span>
            </div>
            <input
              id="analysis-minsats"
              type="range"
              min={100}
              max={100000}
              step={100}
              value={analysisSettings.minSats}
              onChange={(e) => updateAnalysis({ minSats: Number(e.target.value) })}
              className="w-full h-1.5 bg-surface-inset rounded-full appearance-none cursor-pointer accent-bitcoin"
            />
            <div className="flex justify-between text-[10px] text-muted/60 mt-0.5">
              <span>100</span>
              <span>1,000</span>
              <span>100,000</span>
            </div>
          </div>

          {/* Timeout slider */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label htmlFor="analysis-timeout" className="text-xs text-muted">
                {t("settings.analysisTimeout", { defaultValue: "Timeout (seconds)" })}
              </label>
              <span className="text-xs font-mono text-foreground tabular-nums">{analysisSettings.timeout}s</span>
            </div>
            <input
              id="analysis-timeout"
              type="range"
              min={1}
              max={600}
              step={1}
              value={analysisSettings.timeout}
              onChange={(e) => updateAnalysis({ timeout: Number(e.target.value) })}
              className="w-full h-1.5 bg-surface-inset rounded-full appearance-none cursor-pointer accent-bitcoin"
            />
            <div className="flex justify-between text-[10px] text-muted/60 mt-0.5">
              <span>1s</span>
              <span>300s</span>
              <span>600s</span>
            </div>
          </div>

          {/* Wallet gap limit */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label htmlFor="analysis-gaplimit" className="text-xs text-muted">
                {t("settings.walletGapLimit", { defaultValue: "Wallet scan gap limit" })}
              </label>
              <span className="text-xs font-mono text-foreground tabular-nums">{analysisSettings.walletGapLimit}</span>
            </div>
            <input
              id="analysis-gaplimit"
              type="range"
              min={0}
              max={GAP_LIMIT_STEPS.length - 1}
              step={1}
              value={gapLimitToStep(analysisSettings.walletGapLimit)}
              onChange={(e) => updateAnalysis({ walletGapLimit: stepToGapLimit(Number(e.target.value)) })}
              className="w-full h-1.5 bg-surface-inset rounded-full appearance-none cursor-pointer accent-bitcoin"
            />
            <div className="flex justify-between text-[10px] text-muted/60 mt-0.5">
              <span>1</span>
              <span>20</span>
              <span>100</span>
              <span>1000</span>
            </div>
            {hosted && analysisSettings.walletGapLimit >= 100 && (
              <p className="text-[11px] text-muted mt-1">
                {t("settings.walletGapLimitHostedNote", { defaultValue: "Large gap limits scan many addresses. On the public API (about 1 address every 9 s after the first few) this can take hours; a self-hosted node is much faster." })}
              </p>
            )}
          </div>

          {/* Boltzmann timeout slider */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label htmlFor="analysis-boltzmann-timeout" className="text-xs text-muted">
                {t("settings.boltzmannTimeout", { defaultValue: "Boltzmann timeout (seconds)" })}
              </label>
              <span className="text-xs font-mono text-foreground tabular-nums">{analysisSettings.boltzmannTimeout}s</span>
            </div>
            <input
              id="analysis-boltzmann-timeout"
              type="range"
              min={10}
              max={600}
              step={10}
              value={analysisSettings.boltzmannTimeout}
              onChange={(e) => updateAnalysis({ boltzmannTimeout: Number(e.target.value) })}
              className="w-full h-1.5 bg-surface-inset rounded-full appearance-none cursor-pointer accent-bitcoin"
            />
            <div className="flex justify-between text-[10px] text-muted/60 mt-0.5">
              <span>10s</span>
              <span>5m</span>
              <span>10m</span>
            </div>
          </div>

          {/* Toggle: Skip large clusters */}
          <label className="flex items-center justify-between gap-2 cursor-pointer group">
            <span className="text-xs text-muted group-hover:text-foreground transition-colors">
              {t("settings.skipLargeClusters", { defaultValue: "Skip large clusters" })}
            </span>
            <button
              role="switch"
              aria-checked={analysisSettings.skipLargeClusters}
              onClick={() => updateAnalysis({ skipLargeClusters: !analysisSettings.skipLargeClusters })}
              className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors after:absolute after:-inset-1 after:content-[''] ${
                analysisSettings.skipLargeClusters ? "bg-bitcoin" : "bg-surface-inset"
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-4 w-4 rounded-full bg-foreground shadow-sm transition-transform ${
                  analysisSettings.skipLargeClusters ? "translate-x-4" : "translate-x-0"
                }`}
              />
            </button>
          </label>

          {/* Toggle: Skip CoinJoins/batching */}
          <label className="flex items-center justify-between gap-2 cursor-pointer group">
            <span className="text-xs text-muted group-hover:text-foreground transition-colors">
              {t("settings.skipCoinJoins", { defaultValue: "Skip CoinJoins in chain tracing" })}
            </span>
            <button
              role="switch"
              aria-checked={analysisSettings.skipCoinJoins}
              onClick={() => updateAnalysis({ skipCoinJoins: !analysisSettings.skipCoinJoins })}
              className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors after:absolute after:-inset-1 after:content-[''] ${
                analysisSettings.skipCoinJoins ? "bg-bitcoin" : "bg-surface-inset"
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-4 w-4 rounded-full bg-foreground shadow-sm transition-transform ${
                  analysisSettings.skipCoinJoins ? "translate-x-4" : "translate-x-0"
                }`}
              />
            </button>
          </label>

          <p className="text-[10px] text-muted/60">
            {t("settings.analysisNote", { defaultValue: "Settings apply to the next analysis. Changes are saved automatically." })}
          </p>
        </div>
      )}
    </>
  );
}
