"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { motion } from "motion/react";
import { QRCodeSVG } from "qrcode.react";
import { AlertTriangle, Check, FileDown, Loader2, Pause, Play, QrCode, Copy, X } from "lucide-react";
import * as btc from "@scure/btc-signer";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { useNetwork } from "@/context/NetworkContext";
import { createApiClient } from "@/lib/api/client";
import { fetchTipHeight } from "@/hooks/useWalletAnalysis";
import { fmtN } from "@/lib/format";
import { saveBlob } from "@/lib/download";
import { confirmDialog, nativeShareFile } from "@/lib/platform";
import { copyToClipboard } from "@/lib/clipboard";
import { effectiveFeeRate, type CoinSelectionPlan } from "@/lib/analysis/coin-selection";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import { parseLocalTx } from "@/lib/input/local-tx";
import { bbqrPsbt, urPsbt } from "@/lib/input/qr-export";
import {
  antiSnipingLockTime, buildPsbt, CHANGE_GAP, changeAddress, freshCoins, isFingerprint, isOwnAddress, matchSigned, nextChangeIndex, parsePath,
  PsbtBuildError, reserveChange, reservedChange, StaleCoinsError, toBase64, walletKey, type Draft, type Mismatch,
} from "@/lib/wallet/psbt-builder";
import { InputExtras } from "@/components/InputExtras";

// Inlined per module, not imported: Turbopack folds the env checks here
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";
const IS_MOBILE_APP = IS_NATIVE && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";

/** Fee rate above this multiple of the backend's fastest estimate needs a confirm. */
export const HIGH_FEE_FACTOR = 3;
/** Fee above this share of the payment needs a confirm. */
export const HIGH_FEE_SHARE = 0.05;
/** Animated QR frame interval */
const FRAME_MS = 300;
const EXPORT_KEY = "ami-psbt-export";

type ExportTab = "ur" | "bbqr" | "file" | "copy";
type Built = { psbt: Uint8Array; draft: Draft; changeIndex: number | null; changeAddr: string | null };
type Checked = { kind: "ok"; payload: string } | { kind: "partial" } | { kind: "mismatch"; diffs: Mismatch[] } | { kind: "error" };

export interface CreateTxProps {
  plan: CoinSelectionPlan;
  recipient: string;
  amount: number;
  /** The wallet as scanned: its input (xpub or descriptor) and script type */
  query: string;
  scriptType: ScriptType;
  infos: readonly WalletAddressInfo[];
  /** Hands the signed PSBT to the normal scan: Before you send, then Broadcast */
  onSigned: (payload: string) => void;
  onClose: () => void;
}

export function CreateTxDialog({ plan, recipient, amount, query, scriptType, infos, onSigned, onClose }: CreateTxProps) {
  const { t } = useTranslation();
  const { network, config } = useNetwork();
  const dialogRef = useRef<HTMLDivElement>(null);
  const key = useMemo(() => walletKey(query, scriptType), [query, scriptType]);
  /** The rate the fee actually pays: a changeless plan's leftover raises it above the rate asked for */
  const feeRate = effectiveFeeRate(plan);
  const [fingerprint, setFingerprint] = useState(key.fingerprint ?? "");
  const [accountPath, setAccountPath] = useState(key.accountPath ?? "");
  const [step, setStep] = useState<"review" | "sign">("review");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [built, setBuilt] = useState<Built | null>(null);
  const [exported, setExported] = useState(false);
  /** Fastest fee estimate: null while it loads, "failed" when the backend gave none */
  const [fastest, setFastest] = useState<number | "failed" | null>(null);
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const sats = t("common.sats", { defaultValue: "sats" });
  // A change index is taken only once its PSBT left the app, so abandoned drafts reserve nothing.
  const reservedFor = useRef<Built | null>(null);
  const markExported = useCallback(() => {
    setExported(true);
    if (built && built.changeIndex !== null && reservedFor.current !== built) { reservedFor.current = built; reserveChange(key, built.changeIndex); }
  }, [built, key]);

  useFocusTrap(dialogRef, true);
  useEffect(() => { dialogRef.current?.focus(); }, []);

  // Once per backend (the config object itself may change identity on any render)
  const configRef = useRef(config);
  useEffect(() => { configRef.current = config; });
  useEffect(() => {
    let live = true;
    createApiClient(configRef.current).getRecommendedFees().then(f => { if (live) setFastest(f.fastestFee > 0 ? f.fastestFee : "failed"); }, () => { if (live) setFastest("failed"); });
    return () => { live = false; };
  }, [config.mempoolBaseUrl]);

  const close = useCallback(async () => {
    if (exported && !(await confirmDialog(
      t("wallet.psbt.closeConfirm", { defaultValue: "The PSBT stays valid. If you sign it later, open the signed file or QR with Scan to check and broadcast it. Close?" }),
      t("wallet.psbt.title", { defaultValue: "Create transaction" }),
    ))) return;
    onClose();
  }, [exported, onClose, t]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) void close(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, close]);

  const byAddress = useMemo(() => new Map(infos.map(i => [i.derived.address, i.derived])), [infos]);
  const changeIndexPreview = plan.change > 0 ? nextChangeIndex(infos, reservedChange(key)) : null;
  const fpOk = isFingerprint(fingerprint);
  const pathOk = (() => { const p = parsePath(accountPath); return p !== null && p.length === key.hdKey.depth; })();
  /** The path field shows when the path was guessed, is missing, or does not fit the key */
  const [askPath] = useState(() => !key.fingerprint || key.accountPathGuessed || !key.accountPath || !pathOk);

  const warnings = [
    fastest === "failed"
      ? t("wallet.psbt.warnFeeUnknown", { defaultValue: "The fee rate could not be compared with a current estimate from the backend." }) : null,
    typeof fastest === "number" && feeRate > HIGH_FEE_FACTOR * fastest
      ? t("wallet.psbt.warnFeeRate", { rate: fmtN(feeRate), factor: (feeRate / fastest).toFixed(1), defaultValue: "The fee rate ({{rate}} sat/vB) is {{factor}}x the fastest estimate." }) : null,
    plan.fee < plan.vsize
      ? t("wallet.psbt.warnFeeLow", { defaultValue: "Below 1 sat/vB: the broadcast may be rejected, and some nodes will not relay it." }) : null,
    plan.fee > HIGH_FEE_SHARE * amount
      ? t("wallet.psbt.warnFeeShare", { percent: ((plan.fee / amount) * 100).toFixed(1), defaultValue: "The fee is {{percent}}% of the amount sent." }) : null,
    isOwnAddress(infos, recipient)
      ? t("wallet.psbt.warnOwn", { defaultValue: "The recipient is an address of this wallet." }) : null,
    plan.selected.some(c => c.frozen)
      ? t("wallet.psbt.warnFrozen", { defaultValue: "A frozen coin is included." }) : null,
  ].filter((w): w is string => w !== null);
  // The confirm covers exactly the warnings shown when it was ticked
  const warningsKey = warnings.join("\n");
  const warningsOk = warnings.length === 0 || confirmed === warningsKey;

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const coins = plan.selected.map(c => {
        const d = byAddress.get(c.address);
        if (!d) throw new PsbtBuildError("address-mismatch", c.address);
        return { txid: c.utxo.txid, vout: c.utxo.vout, value: c.utxo.value, address: c.address, chain: (d.isChange ? 1 : 0) as 0 | 1, index: d.index };
      });
      const fresh = createApiClient(config, undefined, { fresh: true });
      const [withPrev, tip] = await Promise.all([
        freshCoins(fresh, coins, key.scriptType),
        fetchTipHeight(config.mempoolBaseUrl, AbortSignal.timeout(30_000)),
      ]);
      if (tip === null) throw new Error("tip");
      let changeIndex = plan.change > 0 ? nextChangeIndex(infos, reservedChange(key)) : null;
      // Another wallet on the same key may have used the next change address since the scan.
      for (let n = 0; changeIndex !== null && n < CHANGE_GAP; n++, changeIndex++) {
        const a = await fresh.getAddress(changeAddress(key, changeIndex));
        if (a.chain_stats.tx_count + a.mempool_stats.tx_count === 0) break;
      }
      const { psbt, draft } = buildPsbt({
        key, fingerprint, accountPath, coins: withPrev, recipient, amount,
        change: changeIndex === null ? null : { value: plan.change, index: changeIndex },
        fee: plan.fee, lockTime: antiSnipingLockTime(tip),
      });
      setBuilt({ psbt, draft, changeIndex, changeAddr: changeIndex === null ? null : changeAddress(key, changeIndex) });
      setStep("sign");
    } catch (e) {
      setError(
        e instanceof StaleCoinsError ? t("wallet.psbt.errStale", { defaultValue: "A coin in this plan was spent or changed since the scan. Refresh the wallet and try again." })
        : e instanceof PsbtBuildError ? t(`wallet.psbt.err.${e.reason}`, { defaultValue: ERR_EN[e.reason] })
        : t("wallet.psbt.errNetwork", { defaultValue: "The coins could not be checked with the backend. Try again." }),
      );
    } finally {
      setBusy(false);
    }
  }

  return createPortal(
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.15 }}
      className="fixed inset-0 z-50 flex items-stretch sm:items-center justify-center sm:p-4 bg-black/60 backdrop-blur-sm"
      onClick={(e) => { if (e.target === e.currentTarget && !busy) void close(); }}
    >
      <motion.div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-tx-title"
        aria-busy={busy}
        data-testid="create-tx-dialog"
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ type: "spring", stiffness: 300, damping: 30 }}
        className="relative w-full sm:max-w-xl h-full sm:h-auto sm:max-h-[90vh] overflow-y-auto bg-surface-elevated sm:border border-hairline-strong sm:rounded-2xl shadow-2xl outline-none"
      >
        <div className="sticky top-0 z-10 flex items-center justify-between gap-3 px-5 sm:px-7 pt-[max(1rem,env(safe-area-inset-top))] pb-3 bg-surface-elevated border-b border-hairline">
          <div className="min-w-0">
            <h2 id="create-tx-title" className="text-[17px] font-semibold text-foreground">{t("wallet.psbt.title", { defaultValue: "Create transaction" })}</h2>
            <ol className="flex gap-2 text-[12px] text-muted mt-0.5" aria-label={t("wallet.psbt.steps", { defaultValue: "Steps" })}>
              {(["review", "sign", "broadcast"] as const).map((s, i) => (
                <li key={s} aria-current={(step === s) ? "step" : undefined} className={step === s ? "text-foreground font-medium" : ""}>
                  {i > 0 && <span aria-hidden="true" className="mr-2">·</span>}
                  {t(`wallet.psbt.step.${s}`, { defaultValue: STEP_EN[s] })}
                </li>
              ))}
            </ol>
          </div>
          {!busy && (
            <button type="button" onClick={() => void close()} aria-label={t("common.close", { defaultValue: "Close" })} className="p-2 -mr-2 text-muted hover:text-foreground cursor-pointer">
              <X size={18} />
            </button>
          )}
        </div>

        <div className="px-5 sm:px-7 py-5 space-y-5 text-sm pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          {step === "review" ? (
            <>
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2.5">
                <Row label={t("wallet.psbt.to", { defaultValue: "To" })}><span className="font-mono text-[13px] break-all selectable" data-testid="create-tx-recipient">{recipient}</span></Row>
                <Row label={t("wallet.psbt.amount", { defaultValue: "Amount" })}><span className="num">{fmtN(amount)} {sats}</span></Row>
                <Row label={t("wallet.coinSel.fee", { defaultValue: "Fee" })}><span className="num">{fmtN(plan.fee)} {sats} ({fmtN(feeRate)} sat/vB)</span></Row>
                <Row label={t("wallet.coinSel.change", { defaultValue: "Change" })}>
                  {changeIndexPreview === null
                    ? <span>{t("wallet.coinSel.noChange", { defaultValue: "No change" })}</span>
                    : <span className="num">{t("wallet.psbt.changeTo", { amount: fmtN(plan.change), n: changeIndexPreview, defaultValue: "{{amount}} sats to change address #{{n}}" })}</span>}
                </Row>
                <Row label={t("wallet.coinSel.inputs", { defaultValue: "Inputs" })}><span className="num">{fmtN(plan.selected.length)} ({fmtN(plan.inputTotal)} {sats})</span></Row>
              </dl>
              <p className="text-[13px] text-muted">{t("wallet.psbt.rbfNote", { defaultValue: "Replace-by-fee is on, so the fee can be raised later. Inputs and outputs are put in random order." })}</p>

              {(!key.fingerprint || askPath) && (
                <fieldset className="space-y-3 rounded-lg border border-hairline-strong p-4">
                  <legend className="px-1 text-[13px] font-medium text-foreground">{t("wallet.psbt.originTitle", { defaultValue: "Key origin for the signer" })}</legend>
                  <p className="text-[13px] text-muted leading-relaxed">{t("wallet.psbt.originHelp", { defaultValue: "This wallet was imported without its master fingerprint, which the signer needs to recognize its coins. Sparrow shows it under Settings (Master fingerprint); hardware wallets show it on their wallet info screen. Importing a descriptor or a wallet export file avoids this step." })}</p>
                  {!key.fingerprint && (
                    <label className="block space-y-1">
                      <span className="text-[13px] text-muted">{t("wallet.psbt.fingerprint", { defaultValue: "Master fingerprint (8 characters)" })}</span>
                      <input value={fingerprint} onChange={e => setFingerprint(e.target.value.trim())} maxLength={8} spellCheck={false} autoComplete="off" placeholder="a1b2c3d4" data-testid="create-tx-fingerprint"
                        className="w-full h-10 bg-surface-inset border border-card-border rounded-lg px-3 font-mono text-sm text-foreground focus:border-bitcoin/50 focus-visible:outline-none" aria-invalid={fingerprint !== "" && !fpOk} />
                    </label>
                  )}
                  {askPath && (
                    <label className="block space-y-1">
                      <span className="text-[13px] text-muted">{t("wallet.psbt.accountPath", { defaultValue: "Account path" })}</span>
                      <input value={accountPath} onChange={e => setAccountPath(e.target.value.trim())} spellCheck={false} autoComplete="off" placeholder="m/84'/0'/0'" data-testid="create-tx-path"
                        className="w-full h-10 bg-surface-inset border border-card-border rounded-lg px-3 font-mono text-sm text-foreground focus:border-bitcoin/50 focus-visible:outline-none" aria-invalid={!pathOk} />
                      <span className={`block text-[12px] ${pathOk ? "text-muted" : "text-severity-critical"}`}>
                        {pathOk
                          ? t("wallet.psbt.pathGuessed", { defaultValue: "The standard path for this key type. Change it if the signer uses another account path." })
                          : t("wallet.psbt.err.bad-path", { defaultValue: ERR_EN["bad-path"] })}
                      </span>
                    </label>
                  )}
                </fieldset>
              )}

              {warnings.length > 0 && (
                <div className="rounded-lg border border-severity-medium/40 bg-severity-medium/10 px-4 py-3 space-y-2" data-testid="create-tx-warnings">
                  <ul className="space-y-1">
                    {warnings.map(w => (
                      <li key={w} className="flex gap-2 text-foreground"><AlertTriangle size={15} className="shrink-0 mt-0.5 text-severity-medium" aria-hidden="true" />{w}</li>
                    ))}
                  </ul>
                  <label className="flex items-center gap-2 text-foreground cursor-pointer min-h-[44px]">
                    <input type="checkbox" checked={warningsOk} onChange={e => setConfirmed(e.target.checked ? warningsKey : null)} className="accent-bitcoin size-4" data-testid="create-tx-confirm" />
                    {t("wallet.psbt.confirmWarnings", { defaultValue: "I checked this and want to continue" })}
                  </label>
                </div>
              )}

              {error && <p role="alert" className="text-severity-critical">{error}</p>}

              <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-3">
                <button type="button" onClick={() => void close()} className="h-11 px-4 rounded-lg text-muted hover:text-foreground cursor-pointer">{t("common.cancel", { defaultValue: "Cancel" })}</button>
                <button
                  type="button"
                  data-testid="create-tx-build"
                  onClick={() => void create()}
                  disabled={busy || fastest === null || !fpOk || !pathOk || !warningsOk}
                  className="inline-flex items-center justify-center gap-2 h-11 px-5 rounded-lg bg-bitcoin/90 hover:bg-bitcoin text-black font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-default"
                >
                  {busy && <Loader2 size={15} className="animate-spin" aria-hidden="true" />}
                  {busy ? t("wallet.psbt.building", { defaultValue: "Checking coins..." }) : t("wallet.psbt.build", { defaultValue: "Create PSBT" })}
                </button>
              </div>
            </>
          ) : built && (
            <SignStep built={built} amount={amount} network={network} onExported={markExported} onSigned={(payload) => { onSigned(payload); onClose(); }} />
          )}
        </div>
      </motion.div>
    </motion.div>,
    document.body,
  );
}

const STEP_EN = { review: "Review", sign: "Sign", broadcast: "Broadcast" } as const;
const ERR_EN: Record<PsbtBuildError["reason"], string> = {
  "no-fingerprint": "Enter the master fingerprint (8 characters, 0-9 and a-f).",
  "bad-path": "Enter the account path, for example m/84'/0'/0'.",
  "address-mismatch": "A coin's address does not match this wallet's key. Rescan the wallet.",
  "prev-tx": "The backend returned a previous transaction that does not match a coin. Nothing was created.",
  "fee-mismatch": "The amounts do not add up to the reviewed fee. Nothing was created.",
  dust: "An output is below the dust limit and would not be relayed.",
  recipient: "The recipient is not a valid address for this network.",
};

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted">{label}</dt>
      <dd className="text-foreground min-w-0">{children}</dd>
    </>
  );
}

function SignStep({ built, amount, network, onExported, onSigned }: {
  built: Built;
  amount: number;
  network: BitcoinNetwork;
  onExported: () => void;
  onSigned: (payload: string) => void;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<ExportTab>(() => {
    try { const s = localStorage.getItem(EXPORT_KEY); if (s === "ur" || s === "bbqr" || s === "file" || s === "copy") return s; } catch { /* storage unavailable */ }
    return IS_NATIVE && !IS_MOBILE_APP ? "file" : "ur";
  });
  const pick = (k: ExportTab) => { setTab(k); try { localStorage.setItem(EXPORT_KEY, k); } catch { /* storage unavailable */ } };
  const [paste, setPaste] = useState("");
  const [checked, setChecked] = useState<Checked | null>(null);
  const [copied, setCopied] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const b64 = useMemo(() => toBase64(built.psbt), [built.psbt]);
  const filename = useMemo(() => {
    let id = "";
    try { id = btc.Transaction.fromPSBT(built.psbt).id.slice(0, 8); } catch { /* unsigned legacy id */ }
    return `am-i-exposed-${id || "unsigned"}.psbt`;
  }, [built.psbt]);
  const sats = t("common.sats", { defaultValue: "sats" });

  useEffect(() => { if (tab === "ur" || tab === "bbqr") onExported(); }, [tab, onExported]);

  async function saveFile() {
    const blob = new Blob([built.psbt as BlobPart], { type: "application/octet-stream" });
    if (await nativeShareFile(blob, filename) || await saveBlob(filename, blob)) onExported();
  }

  function check(text: string) {
    const payload = text.trim();
    if (!payload) return;
    const diffs = matchSigned(built.draft, payload, network);
    if (diffs.length > 0) { setChecked(diffs[0]!.kind === "not-psbt" ? { kind: "error" } : { kind: "mismatch", diffs }); return; }
    try {
      const local = parseLocalTx(payload, network);
      setChecked(local.status === "signed" ? { kind: "ok", payload } : { kind: "partial" });
    } catch {
      setChecked({ kind: "error" });
    }
  }

  const tabs: { k: ExportTab; label: string }[] = [
    { k: "ur", label: t("wallet.psbt.tabUr", { defaultValue: "QR" }) },
    { k: "bbqr", label: t("wallet.psbt.tabBbqr", { defaultValue: "QR (Coldcard)" }) },
    { k: "file", label: t("wallet.psbt.tabFile", { defaultValue: "File" }) },
    { k: "copy", label: t("wallet.psbt.tabCopy", { defaultValue: "Copy" }) },
  ];

  return (
    <>
      <div role="tablist" aria-label={t("wallet.psbt.exportAs", { defaultValue: "Send to the signer as" })} className="flex flex-wrap gap-1 rounded-lg bg-surface-inset p-1">
        {tabs.map(({ k, label }) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} data-testid={`psbt-tab-${k}`} onClick={() => pick(k)}
            className={`flex-1 h-9 px-3 rounded-md text-[13px] whitespace-nowrap cursor-pointer ${tab === k ? "bg-surface-2 text-foreground shadow-(--shadow-card)" : "text-muted hover:text-foreground"}`}>
            {label}
          </button>
        ))}
      </div>

      <div role="tabpanel" className="flex flex-col items-center gap-3">
        {(tab === "ur" || tab === "bbqr") && <AnimatedQr key={tab} psbt={built.psbt} format={tab} />}
        {tab === "file" && (
          <div className="w-full space-y-2 text-center py-2">
            <button type="button" data-testid="psbt-save" onClick={() => void saveFile()} className="inline-flex items-center gap-2 h-11 px-5 rounded-lg border border-hairline-strong text-foreground hover:border-bitcoin/50 cursor-pointer">
              <FileDown size={16} aria-hidden="true" />
              {IS_MOBILE_APP ? t("wallet.psbt.share", { defaultValue: "Share PSBT file" }) : t("wallet.psbt.save", { defaultValue: "Save PSBT file" })}
            </button>
            <p className="text-[13px] text-muted">{t("wallet.psbt.fileHelp", { name: filename, defaultValue: "{{name}}: copy it to the signer's SD card (Coldcard) or open it in the signing app." })}</p>
          </div>
        )}
        {tab === "copy" && (
          <div className="w-full space-y-2">
            <textarea readOnly value={b64} rows={4} className="w-full rounded-lg bg-surface-inset border border-card-border p-3 font-mono text-[12px] text-foreground break-all selectable" aria-label={t("wallet.psbt.base64", { defaultValue: "PSBT (base64)" })} />
            <button type="button" data-testid="psbt-copy" onClick={() => void copyToClipboard(b64).then(ok => { if (ok) { setCopied(true); onExported(); } })}
              className="inline-flex items-center gap-2 h-10 px-4 rounded-lg border border-hairline-strong text-foreground hover:border-bitcoin/50 cursor-pointer">
              {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
              {copied ? t("common.copied", { defaultValue: "Copied" }) : t("wallet.psbt.copy", { defaultValue: "Copy PSBT" })}
            </button>
          </div>
        )}
      </div>

      <div className="rounded-lg bg-surface-inset px-4 py-3 text-[13px] leading-relaxed space-y-1">
        <p className="text-foreground font-medium">{t("wallet.psbt.verifyTitle", { defaultValue: "Check on the signer before you sign" })}</p>
        <p className="text-muted">
          {t("wallet.psbt.verifyPay", { amount: fmtN(amount), defaultValue: "Pays {{amount}} sats to" })}{" "}
          <span className="font-mono text-foreground break-all">{built.draft.outputs.find(o => o.changeIndex === undefined)!.address}</span>
        </p>
        <p className="text-muted num">{t("wallet.psbt.verifyFee", { fee: fmtN(built.draft.fee), defaultValue: "Fee {{fee}} sats" })}</p>
        {built.changeAddr && (
          <p className="text-muted">
            {t("wallet.psbt.verifyChange", { amount: fmtN(built.draft.outputs.find(o => o.changeIndex !== undefined)!.value), defaultValue: "Change {{amount}} sats, shown as yours (change) to" })}{" "}
            <span className="font-mono text-foreground break-all">{built.changeAddr}</span>
          </p>
        )}
      </div>

      <section className="space-y-3 border-t border-hairline pt-4" aria-labelledby="signed-title">
        <h3 id="signed-title" className="text-[15px] font-medium text-foreground">{t("wallet.psbt.signedTitle", { defaultValue: "Signed it? Bring it back" })}</h3>
        <div className="flex items-center gap-2">
          <InputExtras onPayload={(p) => { setPaste(p); check(p); }} onError={setFileError} />
          <span className="text-[13px] text-muted">{t("wallet.psbt.signedHelp", { defaultValue: "Scan the signed QR, open the signed file, or paste it below." })}</span>
        </div>
        {fileError && <p role="alert" className="text-severity-critical text-[13px]">{fileError}</p>}
        <textarea value={paste} onChange={e => { setPaste(e.target.value); setChecked(null); }} rows={3} spellCheck={false} data-testid="psbt-signed-input"
          placeholder={t("wallet.psbt.pastePlaceholder", { defaultValue: "Signed PSBT (base64 or hex) or signed transaction hex" })}
          className="w-full rounded-lg bg-surface-inset border border-card-border p-3 font-mono text-[12px] text-foreground focus:border-bitcoin/50 focus-visible:outline-none" />
        <button type="button" data-testid="psbt-check" onClick={() => check(paste)} disabled={!paste.trim()}
          className="h-10 px-4 rounded-lg border border-hairline-strong text-foreground hover:border-bitcoin/50 cursor-pointer disabled:opacity-50 disabled:cursor-default">
          {t("wallet.psbt.check", { defaultValue: "Check signed transaction" })}
        </button>

        {checked?.kind === "ok" && (
          <div role="status" data-testid="psbt-match" className="rounded-lg border border-severity-good/40 bg-severity-good/10 px-4 py-3 space-y-3">
            <p className="flex gap-2 text-foreground"><Check size={16} className="shrink-0 mt-0.5 text-severity-good" aria-hidden="true" />{t("wallet.psbt.matches", { defaultValue: "Signed, and identical to the transaction reviewed here: same coins, outputs and fee." })}</p>
            <button type="button" data-testid="psbt-continue" onClick={() => onSigned(checked.payload)} className="h-11 px-5 rounded-lg bg-bitcoin/90 hover:bg-bitcoin text-black font-semibold cursor-pointer">
              {t("wallet.psbt.continue", { defaultValue: "Analyze and broadcast" })}
            </button>
          </div>
        )}
        {checked?.kind === "partial" && <p role="alert" className="text-severity-medium">{t("wallet.psbt.partial", { defaultValue: "This transaction is not fully signed yet. Sign every input on the signer, then bring it back." })}</p>}
        {checked?.kind === "error" && <p role="alert" className="text-severity-critical">{t("wallet.psbt.unreadable", { defaultValue: "This is not a PSBT or transaction that can be read." })}</p>}
        {checked?.kind === "mismatch" && (
          <div role="alert" data-testid="psbt-mismatch" className="rounded-lg border border-severity-critical/40 bg-severity-critical/10 px-4 py-3 space-y-1.5">
            <p className="font-medium text-foreground">{t("wallet.psbt.mismatch", { defaultValue: "This is not the transaction reviewed here. Do not broadcast it." })}</p>
            <ul className="text-[13px] text-foreground space-y-1">
              {checked.diffs.map((d, i) => <li key={i} className="break-all">{describe(d, t, sats)}</li>)}
            </ul>
          </div>
        )}
      </section>
    </>
  );
}

function describe(d: Mismatch, t: ReturnType<typeof useTranslation>["t"], sats: string): string {
  switch (d.kind) {
    case "output": return t("wallet.psbt.diffOutput", { n: d.index + 1, got: `${fmtN(d.got.value)} ${sats} ${d.got.address}`, expected: `${fmtN(d.expected.value)} ${sats} ${d.expected.address}`, defaultValue: "Output {{n}}: {{got}} instead of {{expected}}" });
    case "output-count": return t("wallet.psbt.diffOutputs", { got: d.got, expected: d.expected, defaultValue: "{{got}} outputs instead of {{expected}}" });
    case "inputs": return t("wallet.psbt.diffInputs", { defaultValue: "The coins spent are different." });
    case "locktime": return t("wallet.psbt.diffLocktime", { got: d.got, expected: d.expected, defaultValue: "Locktime {{got}} instead of {{expected}}" });
    case "sequence": return t("wallet.psbt.diffSequence", { defaultValue: "Replace-by-fee or sequence settings changed." });
    case "version": return t("wallet.psbt.diffVersion", { defaultValue: "The transaction version changed." });
    default: return "";
  }
}

/** UR or BBQr frames on a loop; tap to pause. Dark modules on white in both themes, for cameras. */
function AnimatedQr({ psbt, format }: { psbt: Uint8Array; format: "ur" | "bbqr" }) {
  const { t } = useTranslation();
  const frames = useMemo(() => {
    if (format === "bbqr") { const parts = bbqrPsbt(psbt); return { count: parts.length, at: (i: number) => parts[i % parts.length]! }; }
    const ur = urPsbt(psbt);
    // Plain fragments first, then fountain mixes: a missed frame is covered by later ones.
    return { count: ur.seqLen, at: (i: number) => ur.part(i + 1) };
  }, [psbt, format]);
  const [i, setI] = useState(0);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (paused || frames.count <= 1) return;
    const id = setInterval(() => setI(n => n + 1), FRAME_MS);
    return () => clearInterval(id);
  }, [paused, frames]);
  const shown = format === "bbqr" ? i % frames.count : i;
  return (
    <div className="flex flex-col items-center gap-2">
      <button type="button" onClick={() => setPaused(p => !p)} data-testid="psbt-qr" aria-label={paused ? t("wallet.psbt.qrPlay", { defaultValue: "Resume the QR animation" }) : t("wallet.psbt.qrPause", { defaultValue: "Pause the QR animation" })}
        className="rounded-xl bg-white p-3 cursor-pointer">
        <QRCodeSVG value={frames.at(shown)} size={280} level="L" marginSize={2} bgColor="#ffffff" fgColor="#000000" className="w-[min(280px,70vw)] h-auto" />
      </button>
      <p className="flex items-center gap-2 text-[13px] text-muted num" aria-live="off">
        {frames.count > 1 && (paused ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />)}
        <QrCode size={13} aria-hidden="true" />
        {frames.count > 1
          ? t("wallet.psbt.qrFrames", { n: (shown % frames.count) + 1, of: frames.count, defaultValue: "Frame {{n}} of {{of}}, tap to pause" })
          : t("wallet.psbt.qrSingle", { defaultValue: "One QR code" })}
      </p>
    </div>
  );
}
