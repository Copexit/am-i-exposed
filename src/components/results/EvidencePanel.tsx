"use client";

import { lazy, Suspense, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ScoringResult } from "@/lib/types";
import type { MempoolTransaction, MempoolAddress, MempoolOutspend } from "@/lib/api/types";
import type { PreSendResult } from "@/lib/analysis/orchestrator";
import type { BoltzmannWorkerResult } from "@/hooks/useBoltzmann";
import type { ResultViewModel } from "@/lib/view/tx-view-model";
import type { RevealState } from "@/components/scan/useRevealTimeline";
import { ChartErrorBoundary } from "@/components/ui/ChartErrorBoundary";
import { AddressSummary } from "@/components/AddressSummary";
import { DestinationAlert } from "@/components/DestinationAlert";
import { useNetwork } from "@/context/NetworkContext";
import { usePayjoinClaim } from "@/hooks/usePayjoinClaim";
import type { PayjoinClaim, PayjoinView } from "@/lib/view/payjoin-claim";
import { usePayjoinSessions } from "@/hooks/usePayjoinSessions";
import { PayjoinCard } from "./PayjoinCard";
const TxStage = lazy(() => import("@/components/stage/TxStage").then((m) => ({ default: m.TxStage })));

interface EvidencePanelProps {
  inputType: "txid" | "address";
  vm: ResultViewModel;
  result: ScoringResult;
  txData: MempoolTransaction | null;
  addressData: MempoolAddress | null;
  preSendResult?: PreSendResult | null;
  usdPrice?: number | null;
  outspends?: MempoolOutspend[] | null;
  boltzmannResult?: BoltzmannWorkerResult | null;
  /** A local Payjoin from this device's dialog: shown with "You", without a hash */
  localClaim?: PayjoinClaim | null;
  onScan: (input: string) => void;
  onFindingClick: (id: string) => void;
  highlightId: string | null;
  reveal: RevealState;
}

/** L1: the transaction (or address) the findings are about. */
export function EvidencePanel({ inputType, vm, result, txData, addressData, preSendResult, usdPrice, outspends, boltzmannResult, localClaim = null, onScan, onFindingClick, highlightId, reveal }: EvidencePanelProps) {
  const { t } = useTranslation();
  const { network } = useNetwork();
  const fromHash = usePayjoinClaim(inputType === "txid" && !localClaim ? (txData?.txid ?? null) : null, txData?.vin.length ?? 0, txData?.vout.length ?? 0);
  const claim = localClaim ?? fromHash.claim;
  const { invalid, hide } = fromHash;
  // The user's own Payjoin: from the dialog, or a link to a tx a session on this device sent
  const { sessions } = usePayjoinSessions();
  const you = localClaim || (claim && txData && sessions.some((s) => s.lock.payjoinTxid === txData.txid)) ? "s" as const : undefined;
  const [view, setView] = useState<PayjoinView>("clear");
  const titleRef = useRef<HTMLHeadingElement>(null);

  return (
    <section id="evidence" aria-labelledby="evidence-title" className="space-y-4">
      <div>
        <p className="eyebrow mb-2">{inputType === "txid" ? t("results.evidenceTxEyebrow", { defaultValue: "Transaction" }) : t("results.evidenceAddrEyebrow", { defaultValue: "Address" })}</p>
        <h2 ref={titleRef} id="evidence-title" tabIndex={-1} className="text-xl font-semibold tracking-tight focus:outline-none">
          {inputType === "txid"
            ? t("results.evidenceTxTitle", { defaultValue: "What moved, and what it reveals" })
            : t("results.evidenceAddrTitle", { defaultValue: "What this address holds and reveals" })}
        </h2>
      </div>

      {txData && claim && (
        <PayjoinCard tx={txData} vm={vm} claim={claim} view={view} onViewChange={setView} network={network} you={you}
          onHide={localClaim ? undefined : () => { hide(); setView("clear"); titleRef.current?.focus({ preventScroll: true }); }} />
      )}
      {invalid && (
        <p className="text-[13px] text-muted print:hidden">{t("results.payjoin.invalid", { defaultValue: "This link's Payjoin details don't match this transaction" })}</p>
      )}

      {txData && (
        <ChartErrorBoundary>
          <Suspense fallback={<div className="h-72 rounded-xl bg-surface-1 animate-pulse" />}>
            <TxStage
              tx={txData}
              vm={vm}
              outspends={outspends}
              usdPrice={usdPrice}
              boltzmannResult={boltzmannResult}
              onAddressClick={onScan}
              onTxClick={onScan}
              onFindingClick={onFindingClick}
              highlightFindingId={highlightId}
              reveal={{ isRevealed: reveal.isRevealed, playing: reveal.playing }}
              payjoin={claim ? { claim, view, onViewChange: setView, you } : null}
            />
          </Suspense>
        </ChartErrorBoundary>
      )}

      {addressData && <AddressSummary address={addressData} findings={result.findings} />}
      {inputType === "address" && preSendResult && <DestinationAlert preSendResult={preSendResult} />}
    </section>
  );
}
