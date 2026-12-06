"use client";

import { ExternalLink } from "lucide-react";
import { motion } from "motion/react";
import { useTranslation } from "react-i18next";
import { TX_HEURISTIC_META, ADDRESS_HEURISTIC_META } from "@/lib/analysis/heuristic-steps";
import { ScoringExplainer } from "./ScoringExplainer";
import { fadeUpVariants, fadeUpTransition } from "./animations";
import type { ScoringResult, TxAnalysisResult } from "@/lib/types";

export function ResultsFooter({
  inputType,
  result,
  txBreakdown,
  durationMs,
  explorerUrl,
  explorerLabel,
  mempoolBaseUrl,
  findingCount,
  checkCount,
}: {
  inputType: "txid" | "address";
  result: ScoringResult;
  txBreakdown: TxAnalysisResult[] | null;
  durationMs?: number | null;
  /** null for local (not broadcast) transactions: no explorer link. */
  explorerUrl: string | null;
  explorerLabel: string;
  mempoolBaseUrl: string;
  /** Findings shown to the user (defaults to every finding). */
  findingCount?: number;
  /** Checks run (defaults to the heuristic registry size). */
  checkCount?: number;
}) {
  const { t } = useTranslation();

  return (
    <motion.div {...fadeUpVariants} transition={fadeUpTransition(0.65)} className="w-full space-y-2 pb-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <ScoringExplainer isAddress={inputType === "address"} />
        {explorerUrl && (
          <a
            href={explorerUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-xs text-bitcoin hover:text-bitcoin-hover transition-colors py-1 -my-1"
          >
            {explorerLabel}
            <ExternalLink size={12} />
          </a>
        )}
      </div>

      {/* An own node's onion host is one 62-character word: let it wrap on phones */}
      <p className="text-xs text-muted/70 leading-relaxed [overflow-wrap:anywhere]">
        {t("results.disclaimerStats", {
          findingCount: findingCount ?? result.findings.length,
          heuristicCount: checkCount ?? (inputType === "txid" ? TX_HEURISTIC_META.length : ADDRESS_HEURISTIC_META.length),
          defaultValue: "{{findingCount}} findings from {{heuristicCount}} heuristics",
        })}
        {txBreakdown ? t("results.disclaimerTxAnalyzed", { count: txBreakdown.length, defaultValue: " + {{count}} transactions analyzed" }) : ""}
        {durationMs ? t("results.disclaimerDuration", { duration: (durationMs / 1000).toFixed(1), defaultValue: " in {{duration}}s" }) : ""}.
        {" "}{t("results.disclaimerBrowser", { defaultValue: "Analysis ran entirely in your browser." })}{" "}
        {t("results.disclaimerApi", {
          hostname: mempoolBaseUrl.startsWith("/")
            ? "local API"
            : mempoolBaseUrl.includes("mempool.space") || mempoolBaseUrl.includes("mempoolhqx4isw62xs7abwphsq7ldayuidyx2v2oethdhhj6mlo2r6ad.onion")
              ? "mempool.space"
              : (() => { try { return new URL(mempoolBaseUrl).hostname; } catch { return "custom API"; } })(),
          defaultValue: "API queries were sent to {{hostname}}.",
        })}{" "}
        {t("results.disclaimerHeuristic", { defaultValue: "Scores are heuristic-based estimates, not definitive privacy assessments." })}
      </p>
    </motion.div>
  );
}
