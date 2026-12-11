"use client";

import { lazy, memo, Suspense, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react";
import type { WalletAuditResult, WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { UtxoTraceResult } from "@/hooks/useWalletAnalysis";
import { CoinSelector, type SpendWallet } from "@/components/wallet/CoinSelector";
import type { CoinSelectionPlan } from "@/lib/analysis/coin-selection";
import type { PaymentRequest } from "@/lib/payjoin/bip21";
import { WalletUtxoList } from "@/components/wallet/WalletUtxoList";
import { fmtN } from "@/lib/format";
import { buildCoinInputs, outpointOf } from "@/lib/analysis/coin-selection";
import { registerPayjoinWallet } from "@/hooks/usePayjoinSessions";
import { setCoinFrozen, withLabels } from "@/lib/wallet/labels";
import type { Bip329Record } from "@/lib/wallet/bip329";
import { useWalletLabels } from "@/components/wallet/WalletLabels";
import { WalletLabelsPanel } from "@/components/wallet/WalletLabelsPanel";
import { useCoinControl } from "@/components/wallet/useCoinControl";

// Memoized: coin control state lives here, so every keystroke in the advisor's form and every Suggest
// re-renders this workspace. Without memo the graph (whose graph object is new each render) re-rendered too.
const WalletAddressTable = lazy(() => import("@/components/wallet/WalletAddressTable").then(m => ({ default: memo(m.WalletAddressTable) })));
const WalletTxList = lazy(() => import("@/components/wallet/WalletTxList").then(m => ({ default: memo(m.WalletTxList) })));
const WalletGraphExplorerPanel = lazy(() => import("@/components/wallet/WalletGraphExplorerPanel").then(m => ({ default: memo(m.WalletGraphExplorerPanel) })));
const PayjoinDialog = lazy(() => import("@/components/wallet/payjoin/PayjoinDialog").then(m => ({ default: m.PayjoinDialog })));

/** Analyst workspace: wallet graph, address table, tx history, coin selection. */
export function WalletWorkspace({ result, addressInfos, utxoTraces, onScan, addressesOpen, onAddressesOpenChange, accountPath, xpub, labelRecords, onLabelsChange, spend, open }: {
  result: WalletAuditResult;
  /** Account derivation path when known, for the UTXO list's path tooltips */
  accountPath?: string;
  addressInfos: WalletAddressInfo[];
  utxoTraces: Map<string, UtxoTraceResult> | null;
  onScan: (input: string) => void;
  addressesOpen: boolean;
  onAddressesOpenChange: (open: boolean) => void;
  xpub: string;
  /** BIP329 labels as imported (memory only) */
  labelRecords: Bip329Record[];
  onLabelsChange: (records: Bip329Record[]) => void;
  /** The wallet as scanned, for "Create transaction" */
  spend?: SpendWallet;
  /** The wallet bar's Send / Labels: opens that panel and scrolls to it, once per seq */
  open?: { panel: "advisor" | "labels"; seq: number };
}) {
  const { t } = useTranslation();
  const [txsOpen, setTxsOpen] = useState(false);
  const [labelsOpen, setLabelsOpen] = useState(false);
  const labels = useWalletLabels();
  const allUtxos = useMemo(() => withLabels(buildCoinInputs(addressInfos), labels), [addressInfos, labels]);
  const coinControl = useCoinControl(xpub, allUtxos);
  // Coins selected in the URL: the list opens on them.
  const [utxosOpen, setUtxosOpen] = useState(coinControl.selected.size > 0);
  const [coinsOpen, setCoinsOpen] = useState(false);
  /** The Payjoin dialog: a new payment from a plan, or an open session */
  const [payjoin, setPayjoin] = useState<{ plan: CoinSelectionPlan; request: PaymentRequest; feeRate: number } | { sessionId: string } | null>(null);
  /** Opened from the wallet bar's Send: the advisor shows the payment-link hint */
  const [sendHint, setSendHint] = useState(false);
  const hasTxs = result.totalTxs > 0;
  // Each press is a new seq: open the panel while rendering, scroll once it is in the DOM
  const [handledSeq, setHandledSeq] = useState<number>();
  if (open && open.seq !== handledSeq) {
    setHandledSeq(open.seq);
    if (open.panel === "advisor") { setCoinsOpen(true); setSendHint(true); } else setLabelsOpen(true);
  }
  const openSeq = open?.seq;
  const openPanel = open?.panel;
  useEffect(() => {
    if (openSeq !== undefined && openPanel) requestAnimationFrame(() => document.getElementById(`wallet-${openPanel}`)?.scrollIntoView({ block: "start", behavior: "smooth" }));
  }, [openSeq, openPanel]);
  // The header pill opens a session spending these coins here, with the wallet (Check and Sign 2 need it)
  useEffect(() => {
    if (!spend) return;
    return registerPayjoinWallet({ outpoints: new Set(allUtxos.map(outpointOf)), open: (sessionId) => setPayjoin({ sessionId }) });
  }, [spend, allUtxos]);

  if (!hasTxs && result.activeAddresses === 0 && allUtxos.length === 0) return null;

  return (
    <section aria-labelledby="wallet-workspace" className="space-y-4">
      <div className="flex items-baseline gap-3">
        <h2 id="wallet-workspace" className="text-[20px] font-semibold tracking-tight">
          {t("flows.analystWorkspace", { defaultValue: "Analyst workspace" })}
        </h2>
        <span className="text-[13px] text-muted hidden sm:inline">
          {t("flows.analystWorkspaceHint", { defaultValue: "Graph, addresses, history and coin selection for this wallet." })}
        </span>
      </div>

      <div className="rounded-xl border border-hairline bg-surface-1 shadow-(--shadow-card) divide-y divide-hairline">
        {hasTxs && (
          <div className="p-3 sm:p-5 space-y-3 min-w-0">
            <span className="eyebrow block px-1">{t("wallet.txGraph", { defaultValue: "Transaction Graph" })}</span>
            <Suspense fallback={<Loading />}>
              <WalletGraphExplorerPanel addressInfos={addressInfos} utxoTraces={utxoTraces} onTxClick={onScan} />
            </Suspense>
          </div>
        )}

        {result.activeAddresses > 0 && (
          <Panel
            id="wallet-addresses"
            title={t("flows.addresses", { defaultValue: "Addresses" })}
            count={result.activeAddresses}
            open={addressesOpen}
            onToggle={() => onAddressesOpenChange(!addressesOpen)}
          >
            <Suspense fallback={<Loading />}>
              <WalletAddressTable addressInfos={addressInfos} onScan={onScan} />
            </Suspense>
          </Panel>
        )}

        {hasTxs && (
          <Panel
            title={t("flows.transactions", { defaultValue: "Transactions" })}
            count={result.totalTxs}
            open={txsOpen}
            onToggle={() => setTxsOpen(o => !o)}
          >
            <Suspense fallback={<Loading />}>
              <WalletTxList addressInfos={addressInfos} onScan={onScan} />
            </Suspense>
          </Panel>
        )}

        <Panel
          id="wallet-labels"
          title={t("wallet.labels.title", { defaultValue: "Labels (BIP329)" })}
          count={labelRecords.length}
          countLabel={labelRecords.length > 0
            ? t("wallet.labels.loaded", { count: labelRecords.length, n: fmtN(labelRecords.length), defaultValue: "{{n}} loaded" })
            : t("wallet.labels.notLoaded", { defaultValue: "Import or export" })}
          open={labelsOpen}
          onToggle={() => setLabelsOpen(o => !o)}
        >
          <WalletLabelsPanel records={labelRecords} onChange={onLabelsChange} addressInfos={addressInfos} xpub={xpub} />
        </Panel>

        {allUtxos.length > 0 && (
          <Panel
            title={t("wallet.utxos.title", { defaultValue: "Coins (UTXOs)" })}
            count={allUtxos.length}
            open={utxosOpen}
            onToggle={() => setUtxosOpen(o => !o)}
          >
            <WalletUtxoList addressInfos={addressInfos} onScan={onScan} accountPath={accountPath} control={coinControl} onCompare={() => setCoinsOpen(true)} onFreeze={(outpoint, frozen) => onLabelsChange(setCoinFrozen(labelRecords, outpoint, frozen))} onImportLabels={() => {
              setLabelsOpen(true);
              requestAnimationFrame(() => document.getElementById("wallet-labels")?.scrollIntoView({ block: "start", behavior: "smooth" }));
            }} />
          </Panel>
        )}

        {allUtxos.length > 0 && (
          <Panel
            id="wallet-advisor"
            title={t("wallet.coinSelection", { defaultValue: "Coin Selection Advisor" })}
            count={allUtxos.length}
            countLabel={t("flows.utxosAvailable", { count: allUtxos.length, defaultValue: "{{count}} UTXOs" })}
            open={coinsOpen}
            onToggle={() => { setCoinsOpen(o => !o); setSendHint(false); }}
          >
            {sendHint && <p className="text-[13px] text-muted mb-3">{t("wallet.bar.sendHint", { defaultValue: "Paste a payment link; BIP77 links pay by Payjoin" })}</p>}
            <CoinSelector utxos={allUtxos} control={coinControl} history={addressInfos} spend={spend}
              onPayjoin={spend ? (plan, request, feeRate) => setPayjoin({ plan, request, feeRate }) : undefined}
              onOpenSession={(sessionId) => setPayjoin({ sessionId })} />
          </Panel>
        )}
      </div>
      {payjoin && (
        <Suspense fallback={null}>
          <PayjoinDialog {...payjoin} query={spend?.query} scriptType={spend?.scriptType} infos={spend ? addressInfos : undefined}
            onSigned={(payload, opts) => spend?.onSigned(payload, opts)} onClose={() => setPayjoin(null)} />
        </Suspense>
      )}
    </section>
  );
}

function Panel({ id, title, count, countLabel, open, onToggle, children }: {
  id?: string;
  title: string;
  count: number;
  countLabel?: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const bodyId = useId();
  return (
    <div id={id} className="min-w-0">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        className="group w-full flex items-center gap-3 px-4 sm:px-6 min-h-[56px] text-left hover:bg-surface-2 transition-colors cursor-pointer"
      >
        <span className="text-[15px] font-medium text-foreground">{title}</span>
        <span className="num text-sm text-muted">{countLabel ?? fmtN(count)}</span>
        <span className="flex-1" />
        <ChevronDown
          size={16}
          aria-hidden="true"
          className={`text-faint group-hover:text-foreground transition-transform duration-200 ${open ? "rotate-180" : ""}`}
        />
      </button>
      {/* Heavy bodies mount only when open. */}
      {open && <div id={bodyId} className="px-4 sm:px-6 pt-1 pb-5 min-w-0">{children}</div>}
    </div>
  );
}

function Loading() {
  const { t } = useTranslation();
  return <div className="text-sm text-muted text-center py-4">{t("common.loading", { defaultValue: "Loading..." })}</div>;
}
