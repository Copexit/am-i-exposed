"use client";

import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight } from "lucide-react";
import type { WalletAuditResult, WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { DescriptorParseResult, ScriptType } from "@/lib/bitcoin/descriptor";
import { RESCAN_GAP_LIMITS, type UtxoTraceResult, type SavedStatus } from "@/hooks/useWalletAnalysis";
import { WalletBar } from "@/components/wallet/WalletBar";
import { WalletWatchPanel } from "@/components/native/WalletWatch";
import { CopyButton } from "@/components/ui/CopyButton";
import { GRADE_COLORS, GRADE_VAR, P2PKH_DUST_LIMIT } from "@/lib/constants";
import { fmtN } from "@/lib/format";
import { useNetwork } from "@/context/NetworkContext";
import { NETWORK_CONFIG } from "@/lib/bitcoin/networks";
import { FlowShell, NewScanLink, Chip } from "./FlowUi";
import { CoinOrigins } from "@/components/wallet/CoinOrigins";
import { FindingGroups } from "./FindingGroups";
import { ServiceCheck } from "@/components/services/ServiceCheck";
import { selectTxids, WALLET_CAP } from "@/lib/services/wabisabi-attribution";
import { isCoinJoinTx } from "@/lib/analysis/heuristics/coinjoin";
import { WalletWorkspace } from "./WalletWorkspace";
import { isPlaceholder } from "@/lib/backup/wallet-vault";
import { resolvePlaceholder, useWalletLock, walletDisplay } from "@/hooks/walletVault";
import { matchesInput, useBookmarks } from "@/hooks/useBookmarks";
import { WalletLabelsContext } from "@/components/wallet/WalletLabels";
import { matchLabels } from "@/lib/wallet/labels";
import type { Bip329Record } from "@/lib/wallet/bip329";
import type { ScanOptions } from "@/lib/analysis/detect-input";
import { parsePath, walletId, walletKey } from "@/lib/wallet/psbt-builder";
import { receiveOpenRequest, registerReceiveWallet, usePayjoinSessions } from "@/hooks/usePayjoinSessions";
import { bookmarkAccountPath, rememberedFingerprint } from "@/hooks/useBookmarks";
import { sessionAccountPath } from "@/lib/wallet/fingerprint-memory";
import { HW_AVAILABLE } from "@/lib/hw";
import { receiveWalletRefresh } from "@/lib/payjoin/receive/wallet-refresh";
import { useMigrationBroadcaster, useMigrationPlan } from "@/hooks/useMigrationBroadcaster";
import type { MigrationCoin } from "@/lib/wallet/migration/plan";
import { lockedOutpoints } from "@/lib/payjoin/plans";

const ReceiveScreen = lazy(() => import("@/components/wallet/receive/ReceiveScreen").then(m => ({ default: m.ReceiveScreen })));
const ReceivePayjoin = lazy(() => import("@/components/wallet/payjoin/receive/ReceivePayjoin").then(m => ({ default: m.ReceivePayjoin })));
/** The script types Payjoin receive contributes a coin for (receive/coins.ts, not imported: Payjoin code loads lazily) */
const PAYJOIN_RECEIVE_TYPES: readonly string[] = ["p2wpkh", "p2tr", "p2sh-p2wpkh"];
const MigrateDialog = lazy(() => import("@/components/wallet/migrate/MigrateDialog").then(m => ({ default: m.MigrateDialog })));
const ReceiveBanners = lazy(() => import("@/components/wallet/payjoin/receive/ReceiveOutcome").then(m => ({ default: m.ReceiveBanners })));

// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

/** Find the worst privacy offender address for the highlight card. */
function findWorstOffender(addressInfos: WalletAddressInfo[]): {
  path: string;
  reuseCount: number;
  dustCount: number;
} | null {
  let worst: { path: string; reuseCount: number; dustCount: number } | null = null;
  let worstScore = 0;

  for (const info of addressInfos) {
    if (!info.addressData) continue;
    const funded = info.addressData.chain_stats.funded_txo_count + info.addressData.mempool_stats.funded_txo_count;
    const dustCount = info.utxos.filter(u => u.value < P2PKH_DUST_LIMIT).length;
    const score = (funded > 1 ? funded * 10 : 0) + dustCount * 5;
    if (score > worstScore) {
      worstScore = score;
      worst = { path: info.derived.path, reuseCount: funded > 1 ? funded : 0, dustCount };
    }
  }

  return worst;
}

interface WalletResultsProps {
  descriptor: DescriptorParseResult;
  result: WalletAuditResult;
  addressInfos: WalletAddressInfo[];
  utxoTraces: Map<string, UtxoTraceResult> | null;
  onBack: () => void;
  /** `opts.payjoin`: a signed payment from the Payjoin dialog (spend.onSigned) */
  onScan: (input: string, opts?: ScanOptions) => void;
  durationMs: number | null;
  /** A bare xpub/tpub whose address type was guessed: offer the other types */
  scriptTypeDetected?: boolean;
  gapLimit?: number | null;
  /** Rescan with the standard gap limit (offered when the scan used a lower one) */
  onRescanGap?: (gapLimit: number) => void;
  /** BIP329 labels, kept with the saved wallet when there is one */
  labelRecords: Bip329Record[];
  onLabelsChange: (records: Bip329Record[]) => void;
  saved?: SavedStatus | null;
  saveError?: { code: "tooLarge" | "quota"; size: number } | null;
  onFullRescan?: () => void;
  onForget?: () => void;
  /** The xpub/descriptor as entered (for an opt-in bookmark) */
  query?: string | null;
  snapshotKey?: string | null;
}

/** Wallet (xpub / descriptor) audit: verdict band, grouped findings, analyst workspace. */
/** Descriptor wrappers to rescan a bare key as a chosen address type. */
const WRAP: Record<ScriptType, (k: string) => string> = {
  "p2wpkh": (k) => `wpkh(${k})`,
  "p2tr": (k) => `tr(${k})`,
  "p2sh-p2wpkh": (k) => `sh(wpkh(${k}))`,
  "p2pkh": (k) => `pkh(${k})`,
};

export function WalletResults({ descriptor, result, addressInfos, utxoTraces, onBack, onScan, durationMs, scriptTypeDetected, gapLimit, onRescanGap, labelRecords, onLabelsChange, saved, saveError, onFullRescan, onForget, query, snapshotKey }: WalletResultsProps) {
  const { t } = useTranslation();
  const { network, config } = useNetwork();
  const [addressesOpen, setAddressesOpen] = useState(false);
  /** The wallet bar's Send / Labels, handed to the workspace (seq: a second press opens again) */
  const [openPanel, setOpenPanel] = useState<{ panel: "advisor" | "labels"; seq: number } | undefined>();
  const { bookmarks } = useBookmarks();
  const { unlocked } = useWalletLock(); // walletDisplay reads the vault: also re-renders on lock and unlock
  // A wallet opened from the vault keeps a placeholder in the query; the key itself is unlocked by then.
  const spend = useMemo(() => ({
    query: (query && isPlaceholder(query) ? resolvePlaceholder(query) : query) ?? descriptor.xpub,
    scriptType: descriptor.scriptType,
    onSigned: onScan,
  }), [query, descriptor.xpub, descriptor.scriptType, onScan]);
  /** Single-sig wallets only (the same check as "Create transaction"): a multisig or unparsable input has no Receive */
  const receiveKey = useMemo(() => { try { return walletKey(spend.query, spend.scriptType); } catch { return null; } }, [spend]);
  /** The Receive screen: a new address, or a receive session's (opened from the Payjoin pill) */
  const [receiving, setReceiving] = useState<false | { address?: string; amount?: number }>(false);
  const receiveId = receiveKey ? walletId(receiveKey) : null;
  const [migrating, setMigrating] = useState(false);
  // A migration plan of this wallet broadcasts while the wallet is open (its network only)
  const migration = useMigrationPlan(receiveId);
  useMigrationBroadcaster(migration?.network === network ? migration : null);
  /** Verify on device (desktop app): the fingerprint and account path as Create transaction finds them (useKeyOrigin); none when either is unknown */
  const receiveOrigin = useMemo(() => {
    if (!HW_AVAILABLE || !receiving || !receiveKey) return undefined;
    const fingerprint = receiveKey.fingerprint ?? rememberedFingerprint(spend.query);
    const corrected = receiveKey.accountPathGuessed || !receiveKey.accountPath ? bookmarkAccountPath(spend.query) ?? sessionAccountPath(spend.query) : null;
    const accountPath = corrected ?? receiveKey.accountPath;
    return fingerprint && accountPath && parsePath(accountPath)?.length === receiveKey.hdKey.depth ? { fingerprint, accountPath } : undefined;
  }, [receiving, receiveKey, spend.query]);
  // Receive sessions of this wallet refresh through the view while it is loaded (fresh coins, key, frozen coins)
  const viewData = useRef({ infos: addressInfos, labels: labelRecords });
  useEffect(() => { viewData.current = { infos: addressInfos, labels: labelRecords }; }, [addressInfos, labelRecords]);
  useEffect(() => {
    if (!receiveKey || !receiveId) return;
    return registerReceiveWallet(receiveId, receiveWalletRefresh({
      query: spend.query, scriptType: spend.scriptType, network, config, gapLimit: gapLimit ?? null, current: () => viewData.current,
      rememberedFingerprint: () => rememberedFingerprint(spend.query),
    }));
  }, [receiveKey, receiveId, spend, network, config, gapLimit]);
  // The pill asks to open a receive session of this wallet: its screen opens here
  const { sessions, receives } = usePayjoinSessions();
  const openRequest = useSyncExternalStore(receiveOpenRequest.subscribe, receiveOpenRequest.get, () => null);
  const requested = openRequest ? receives.find(v => v.lock.id === openRequest && v.lock.walletId === receiveId && v.lock.network === network) : undefined;
  /** The request already acted on (until the signal clears): a render adjusts state once per request */
  const [handled, setHandled] = useState<string | null>(null);
  if (requested && handled !== requested.lock.id) {
    setHandled(requested.lock.id);
    setReceiving({ address: requested.lock.address, amount: requested.lock.amount });
  } else if (!openRequest && handled !== null) {
    setHandled(null);
  }
  useEffect(() => { if (requested) receiveOpenRequest.set(null); }, [requested]);
  /** A label typed on the Receive screen: the address's record, added or relabeled */
  const labelAddress = (ref: string, label: string) => onLabelsChange(labelRecords.some(r => r.type === "addr" && r.ref === ref)
    ? labelRecords.map(r => (r.type === "addr" && r.ref === ref ? { ...r, label } : r))
    : [...labelRecords, { type: "addr", ref, label }]);
  const labels = useMemo(
    () => (labelRecords.length > 0 ? matchLabels(labelRecords, addressInfos, descriptor.xpub) : null),
    [labelRecords, addressInfos, descriptor.xpub],
  );
  /** The coins a migration may move: frozen ones and those in a Payjoin payment are flagged (left out) */
  const migrationCoins = useMemo((): MigrationCoin[] => {
    const payjoin = lockedOutpoints(sessions, receives, []);
    return addressInfos.flatMap(i => i.utxos.map(u => {
      const op = `${u.txid}:${u.vout}`;
      return {
        txid: u.txid, vout: u.vout, value: u.value, address: i.derived.address, chain: (i.derived.isChange ? 1 : 0) as 0 | 1, index: i.derived.index, confirmed: u.status.confirmed,
        ...(labels?.coins.get(op)?.frozen ? { frozen: true } : {}), ...(payjoin.has(op) ? { locked: true } : {}),
      };
    }));
  }, [addressInfos, labels, sessions, receives]);
  const { serviceTxids, serviceTotal, isLocalCoinJoin } = useMemo(() => {
    const txs = addressInfos.flatMap((i) => i.txs);
    const txids = selectTxids(txs, WALLET_CAP);
    const chosen = new Set(txids);
    const cj = new Set(txs.filter((t) => chosen.has(t.txid) && isCoinJoinTx(t)).map((t) => t.txid));
    return { serviceTxids: txids, serviceTotal: new Set(txs.map((t) => t.txid)).size, isLocalCoinJoin: (txid: string) => cj.has(txid) };
  }, [addressInfos]);
  const worst = useMemo(() => findWorstOffender(addressInfos), [addressInfos]);
  const showWorst = !!worst && (worst.reuseCount > 0 || worst.dustCount > 0);
  // The bar's name: the wallet's bookmark (a vault placeholder or the key itself), shown only as walletDisplay allows
  const bookmark = query ? bookmarks.find((b) => b.type === "wallet" && (matchesInput(b, query) || matchesInput(b, spend.query))) : undefined;
  const shown = bookmark ? walletDisplay(bookmark) : null;
  const locked = bookmark?.locked === true;
  /** A locked bookmark while the vault is locked: the bar names nothing about it */
  const hidden = locked && !unlocked;
  const openPanelFor = (panel: "advisor" | "labels") => setOpenPanel((o) => ({ panel, seq: (o?.seq ?? 0) + 1 }));
  const derivedCount = descriptor.receiveAddresses.length + descriptor.changeAddresses.length;
  const gradeColor = GRADE_VAR[result.grade];

  const openAddresses = () => {
    setAddressesOpen(true);
    requestAnimationFrame(() => document.getElementById("wallet-addresses")?.scrollIntoView({ block: "start" }));
  };

  const stats: { label: string; value: string; warn?: boolean }[] = [
    { label: t("wallet.activeAddresses", { defaultValue: "Active addresses" }), value: fmtN(result.activeAddresses) },
    { label: t("wallet.totalTxs", { defaultValue: "Total transactions" }), value: fmtN(result.totalTxs) },
    { label: t("wallet.totalUtxos", { defaultValue: "Total UTXOs" }), value: fmtN(result.totalUtxos) },
    { label: t("wallet.totalBalance", { defaultValue: "Total balance" }), value: `${fmtN(result.totalBalance)} sats` },
    { label: t("wallet.reusedAddresses", { defaultValue: "Reused addresses" }), value: fmtN(result.reusedAddresses), warn: result.reusedAddresses > 0 },
    { label: t("wallet.dustUtxos", { defaultValue: "Dust UTXOs" }), value: fmtN(result.dustUtxos), warn: result.dustUtxos > 0 },
  ];

  return (
    <WalletLabelsContext.Provider value={labels}>
    <FlowShell className="py-6 sm:py-10 space-y-10" testId="wallet-results">
      <div className="mb-3">
        <NewScanLink onBack={onBack} />
      </div>
      {/* Sticky: a direct child of the shell, so it stays up for the whole page */}
      <WalletBar
        name={shown?.name ?? null}
        scriptType={hidden ? null : descriptor.scriptType}
        locked={locked}
        balance={result.totalBalance}
        grade={result.grade}
        saved={saved ?? null}
        saveError={saveError ?? null}
        onFullRescan={onFullRescan}
        onForget={onForget}
        bookmark={query ? { input: query, scriptType: descriptor.scriptType, grade: result.grade, score: result.score, snapshotKey: snapshotKey ?? null } : null}
        onSend={result.totalUtxos > 0 ? () => openPanelFor("advisor") : undefined}
        onCoins={result.activeAddresses > 0 ? openAddresses : undefined}
        // The workspace (advisor, labels) renders only for a wallet with history
        onLabels={result.totalTxs > 0 || result.activeAddresses > 0 || result.totalUtxos > 0 ? () => openPanelFor("labels") : undefined}
        onReceive={receiveKey ? () => setReceiving({}) : undefined}
        onMigrate={receiveKey && (result.totalUtxos > 0 || migration) ? () => setMigrating(true) : undefined}
      />
      {migrating && receiveKey && (
        <Suspense fallback={null}>
          <MigrateDialog sourceKey={receiveKey} sourceQuery={spend.query} coins={migrationCoins} onClose={() => setMigrating(false)} />
        </Suspense>
      )}
      {receiving && receiveKey && receiveId && (
        <Suspense fallback={null}>
          <ReceiveScreen key={receiving.address ?? "new"} walletId={receiveId} network={network} walletKey={receiveKey} infos={addressInfos}
            address={receiving.address} initialAmount={receiving.amount} deviceOrigin={receiveOrigin} onLabel={labelAddress} onClose={() => setReceiving(false)}
            payjoinSlot={PAYJOIN_RECEIVE_TYPES.includes(receiveKey.scriptType) ? ({ address, addressIndex, amount, hidePlain }) => (
              <Suspense fallback={null}>
                <ReceivePayjoin walletId={receiveId} network={network} address={address} addressIndex={addressIndex} amount={amount} hidePlain={hidePlain} />
              </Suspense>
            ) : undefined} />
        </Suspense>
      )}
      {/* One banner per receive session of this wallet (Open shows its Receive screen) */}
      {receiveId && receives.some(r => r.lock.walletId === receiveId) && (
        <Suspense fallback={null}>
          <ReceiveBanners walletId={receiveId} network={network} onOpen={l => setReceiving({ address: l.address, amount: l.amount })} />
        </Suspense>
      )}
      <div className="space-y-3 empty:hidden">
      {IS_NATIVE && saved && snapshotKey && query && (
        <WalletWatchPanel
          id={snapshotKey}
          input={query}
          scriptType={descriptor.scriptType}
          network={network}
          txids={() => [...new Set(addressInfos.flatMap((i) => i.txs.map((tx) => tx.txid)))]}
        />
      )}
      {/* An incomplete scan is not saved, so it cannot be watched: say why instead of hiding the switch */}
      {IS_NATIVE && !saved && query && onFullRescan && result.findings.some((f) => f.id === "wallet-scan-partial") && (
        <p className="text-[13px] text-muted">
          {t("native.watch.needsComplete", { defaultValue: "Some addresses could not be fetched, so this scan was not saved and cannot be watched." })}{" "}
          <button type="button" onClick={onFullRescan} className="underline underline-offset-2 text-foreground hover:text-bitcoin cursor-pointer">
            {t("native.watch.scanAgain", { defaultValue: "Scan again" })}
          </button>
        </p>
      )}
      </div>

      {/* Verdict band */}
      <section
        id="wallet-verdict"
        data-testid="wallet-verdict"
        data-grade={result.grade}
        data-score={result.score}
        className="relative overflow-hidden rounded-xl border border-hairline bg-surface-1 shadow-(--shadow-card)"
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{ background: `radial-gradient(60% 90% at 0% 0%, color-mix(in srgb, ${gradeColor} 10%, transparent), transparent 70%)` }}
        />
        <div className="relative grid lg:grid-cols-[minmax(260px,320px)_1fr]">
          <div className="p-5 sm:p-7 lg:border-r border-b lg:border-b-0 border-hairline flex flex-col gap-4 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="eyebrow">{t("wallet.auditTitle", { defaultValue: "Wallet Privacy Audit" })}</span>
              <Chip>{descriptor.scriptType}</Chip>
            </div>
            {scriptTypeDetected && (
              <p className="text-xs text-muted">
                {t("wallet.scanAs", { defaultValue: "Address type detected from on-chain history. Scan as:" })}{" "}
                {(Object.keys(WRAP) as ScriptType[]).filter((s) => s !== descriptor.scriptType).map((s, i) => (
                  <span key={s}>
                    {i > 0 && " · "}
                    <button type="button" onClick={() => onScan(WRAP[s](descriptor.xpub))} className="underline underline-offset-2 text-foreground hover:text-bitcoin cursor-pointer">{s}</button>
                  </span>
                ))}
              </p>
            )}
            <div className="flex items-end gap-4">
              <span
                className={`text-[80px] sm:text-[96px] leading-[0.85] font-semibold tracking-tight ${GRADE_COLORS[result.grade]}`}
                aria-label={t("flows.gradeAria", { grade: result.grade, defaultValue: "Grade {{grade}}" })}
              >
                {result.grade}
              </span>
              <span className="num text-muted pb-1">
                <span className="text-2xl text-foreground">{result.score}</span>
                <span className="text-sm">/100</span>
              </span>
            </div>
            <div className="flex items-center gap-2 min-w-0">
              <span className="num text-xs text-muted truncate" title={descriptor.xpub}>{descriptor.xpub}</span>
              <CopyButton text={descriptor.xpub} variant="inline" iconSize={14} className="shrink-0 p-2 -m-2" />
            </div>
          </div>

          <div className="p-5 sm:p-7 flex flex-col gap-6 min-w-0">
            <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-6 gap-y-5">
              {stats.map((s) => (
                <div key={s.label} className="min-w-0">
                  <dt className="text-[13px] text-muted">{s.label}</dt>
                  <dd className={`num text-lg sm:text-xl mt-1 break-words ${s.warn ? "text-severity-high" : "text-foreground"}`}>{s.value}</dd>
                </div>
              ))}
            </dl>

            <CoinOrigins origins={result.utxoOrigins} />

            {showWorst && worst && (
              <button
                type="button"
                onClick={openAddresses}
                className="group w-full flex items-center gap-3 rounded-lg border border-severity-high/25 bg-severity-high/5 px-4 py-3 min-h-[44px] text-left hover:border-severity-high/50 transition-colors cursor-pointer"
              >
                <span className="w-1.5 h-1.5 rounded-full bg-severity-high shrink-0" aria-hidden="true" />
                <span className="flex-1 min-w-0 text-sm text-foreground">
                  {t("wallet.worstOffender", { defaultValue: "Worst privacy:" })}{" "}
                  <span className="num text-[13px] break-all">{worst.path}</span>
                  {worst.reuseCount > 0 && (
                    <span className="text-severity-critical">
                      {" "}- {t("wallet.reusedNTimes", { count: worst.reuseCount, defaultValue: "reused {{count}} times" })}
                    </span>
                  )}
                  {worst.dustCount > 0 && (
                    <span className="text-severity-medium">
                      , {t("wallet.nDustUtxos", { count: worst.dustCount, defaultValue: "{{count}} dust UTXOs" })}
                    </span>
                  )}
                </span>
                <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-faint group-hover:text-foreground transition-colors" />
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Findings + scope rail */}
      <div className="grid gap-10 lg:grid-cols-12 lg:gap-8 items-start">
        <div className="lg:col-span-8 min-w-0">
          <FindingGroups findings={result.findings} onTxClick={onScan} />
          {serviceTxids.length > 0 && (
            <div className="mt-8 empty:hidden">
              <ServiceCheck txids={serviceTxids} mode="wallet-like" totalAvailable={serviceTotal} isLocalCoinJoin={isLocalCoinJoin} onScan={onScan} />
            </div>
          )}
        </div>
        <aside className="lg:col-span-4 lg:sticky lg:top-[calc(var(--header-h,64px)+var(--wallet-bar-h,0px)+16px)] rounded-xl border border-hairline p-5 space-y-4">
          <p className="eyebrow">{t("flows.auditScope", { defaultValue: "Audit scope" })}</p>
          <dl className="space-y-2.5 text-sm">
            <ScopeRow label={t("flows.receiveChain", { defaultValue: "Receive chain" })} value={fmtN(descriptor.receiveAddresses.length)} />
            <ScopeRow label={t("flows.changeChain", { defaultValue: "Change chain" })} value={fmtN(descriptor.changeAddresses.length)} />
            <ScopeRow label={t("flows.network", { defaultValue: "Network" })} value={NETWORK_CONFIG[network].label} />
            {gapLimit != null && <ScopeRow label={t("wallet.gapLimit", { defaultValue: "Gap limit" })} value={fmtN(gapLimit)} />}
          </dl>
          {gapLimit != null && gapLimit < Math.max(...RESCAN_GAP_LIMITS) && onRescanGap && (
            <p className="text-[13px] text-muted leading-relaxed">
              {t("wallet.gapLimitNote", {
                gapLimit,
                defaultValue: "The scan stopped after {{gapLimit}} unused addresses in a row, so later addresses and part of the balance may be missing.",
              })}{" "}
              <span data-testid="rescan-gap-row">
                {t("wallet.rescanWith", { defaultValue: "Rescan with:" })}{" "}
                {RESCAN_GAP_LIMITS.filter((n) => n > gapLimit).map((n, i) => (
                  <span key={n}>
                    {i > 0 && " \u00b7 "}
                    <button type="button" onClick={() => onRescanGap(n)} className="underline underline-offset-2 text-foreground hover:text-bitcoin cursor-pointer">
                      {n}
                    </button>
                  </span>
                ))}
              </span>
            </p>
          )}
          <p className="text-[13px] text-muted leading-relaxed border-t border-hairline pt-4">
            {durationMs
              ? t("wallet.auditFooterWithDuration", {
                  duration: (durationMs / 1000).toFixed(1),
                  addressCount: derivedCount,
                  defaultValue: "Wallet audit completed in {{duration}}s. Analyzed {{addressCount}} derived addresses. All analysis ran entirely in the browser.",
                })
              : t("wallet.auditFooter", {
                  addressCount: derivedCount,
                  defaultValue: "Wallet audit completed. Analyzed {{addressCount}} derived addresses. All analysis ran entirely in the browser.",
                })}
          </p>
        </aside>
      </div>

      <WalletWorkspace
        result={result}
        addressInfos={addressInfos}
        utxoTraces={utxoTraces}
        onScan={onScan}
        addressesOpen={addressesOpen}
        onAddressesOpenChange={setAddressesOpen}
        accountPath={descriptor.accountPath}
        xpub={descriptor.xpub}
        labelRecords={labelRecords}
        onLabelsChange={onLabelsChange}
        spend={spend}
        open={openPanel}
      />
    </FlowShell>
    </WalletLabelsContext.Provider>
  );
}

function ScopeRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className="text-muted">{label}</dt>
      <dd className="num text-foreground">{value}</dd>
    </div>
  );
}
