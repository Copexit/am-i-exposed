"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { motion } from "motion/react";
import { AlertTriangle, Loader2, X } from "lucide-react";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { SpendingWarning } from "./SpendingWarning";
import { useNetwork } from "@/context/NetworkContext";
import { createApiClient } from "@/lib/api/client";
import { fmtN } from "@/lib/format";
import { confirmDialog } from "@/lib/platform";
import { effectiveFeeRate, outpointOf, type CoinSelectionPlan } from "@/lib/analysis/coin-selection";
import { usePayjoinSessions } from "@/hooks/usePayjoinSessions";
import { lockedOutpoints, sessionChangeIndexes } from "@/lib/payjoin/plans";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import { isOwnAddress, nextChangeIndex, reserveChange, reservedChange, walletKey } from "@/lib/wallet/psbt-builder";
import { buildWarnings, HIGH_FEE_FACTOR, HIGH_FEE_SHARE, SignStep, type Built } from "./sign/SignStep";
import { buildErrorText, buildFromPlan, KeyOriginFields, useKeyOrigin } from "./sign/build";

export { HIGH_FEE_FACTOR, HIGH_FEE_SHARE };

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
  const origin = useKeyOrigin(key, query);
  /** The rate the fee actually pays: a changeless plan's leftover raises it above the rate asked for */
  const feeRate = effectiveFeeRate(plan);
  const [step, setStep] = useState<"review" | "sign">("review");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [built, setBuilt] = useState<Built | null>(null);
  const [exported, setExported] = useState(false);
  /** Fastest fee estimate: null while it loads, "failed" when the backend gave none */
  const [fastest, setFastest] = useState<number | "failed" | null>(null);
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const sats = t("common.sats", { defaultValue: "sats" });
  const { sessions, receives } = usePayjoinSessions();
  /** A coin of the plan went into a Payjoin payment since the plan was made: never build it */
  const lockedCoin = useMemo(() => { const l = lockedOutpoints(sessions); return plan.selected.some(c => l.has(outpointOf(c))); }, [sessions, plan]);
  /** A coin of the plan is reserved by a Payjoin receive (picked by hand): allowed, with the warning */
  const receiveCoin = useMemo(() => { const l = lockedOutpoints([], receives); return plan.selected.some(c => l.has(outpointOf(c))); }, [receives, plan]);
  /** Change addresses open Payjoin payments pay to: never reused here, after a reload too */
  const sessionReserved = useMemo(() => sessionChangeIndexes(sessions, infos), [sessions, infos]);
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

  const changeIndexPreview = plan.change > 0 ? nextChangeIndex(infos, [...reservedChange(key), ...sessionReserved]) : null;

  const warnings = buildWarnings(t, { fastest, feeRate, fee: plan.fee, vsize: plan.vsize, amount, own: isOwnAddress(infos, recipient), frozen: plan.selected.some(c => c.frozen) });
  // The confirm covers exactly the warnings shown when it was ticked
  const warningsKey = warnings.join("\n");
  const warningsOk = warnings.length === 0 || confirmed === warningsKey;

  async function create() {
    if (lockedCoin) return;
    setBusy(true);
    setError(null);
    try {
      setBuilt(await buildFromPlan({ plan, recipient, amount, key, fingerprint: origin.fingerprint, accountPath: origin.accountPath, infos, config, reserved: sessionReserved }));
      origin.remember();
      setStep("sign");
    } catch (e) {
      setError(buildErrorText(e, t));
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
              <SpendingWarning network={network} />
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

              <KeyOriginFields o={origin} />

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

              {receiveCoin && <p role="note" data-testid="create-tx-receive-coin" className="text-severity-medium">{t("wallet.payjoin.receive.spendEnds", { defaultValue: "Spending this coin ends the Payjoin. The sender's normal payment can still arrive." })}</p>}
              {lockedCoin && <p role="alert" data-testid="create-tx-locked" className="text-severity-critical">{t("wallet.payjoin.lockedPlan", { defaultValue: "A coin in this plan is in a Payjoin payment in progress. Suggest a selection again." })}</p>}
              {error && <p role="alert" className="text-severity-critical">{error}</p>}

              <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-3">
                <button type="button" onClick={() => void close()} className="h-11 px-4 rounded-lg text-muted hover:text-foreground cursor-pointer">{t("common.cancel", { defaultValue: "Cancel" })}</button>
                <button
                  type="button"
                  data-testid="create-tx-build"
                  onClick={() => void create()}
                  disabled={busy || lockedCoin || fastest === null || !origin.ok || !warningsOk}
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
function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted">{label}</dt>
      <dd className="text-foreground min-w-0">{children}</dd>
    </>
  );
}

