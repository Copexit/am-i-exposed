"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { motion, useReducedMotion } from "motion/react";
import { AlertTriangle, ArrowLeftRight, Check, CircleCheck, CircleHelp, Loader2, PenLine, X } from "lucide-react";
import * as btc from "@scure/btc-signer";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { useNetwork } from "@/context/NetworkContext";
import { usePayjoinSessions } from "@/hooks/usePayjoinSessions";
import { createApiClient } from "@/lib/api/client";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import { NETWORK_CONFIG, type BitcoinNetwork } from "@/lib/bitcoin/networks";
import { fmtN } from "@/lib/format";
import { confirmDialog } from "@/lib/platform";
import { isRawTxHex, parseLocalTx } from "@/lib/input/local-tx";
import { effectiveFeeRate, type CoinSelectionPlan } from "@/lib/analysis/coin-selection";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { PaymentRequest } from "@/lib/payjoin/bip21";
import { loadPayjoinEngine, PayjoinEngineError } from "@/lib/payjoin/engine";
import { isOutcome, screenOf, type PjScreen } from "@/lib/payjoin/machine";
import { recipientScriptType, sessionChangeIndexes } from "@/lib/payjoin/plans";
import {
  checkSign2, claimFromSession, feeContribution, finalizedPsbt, originalFeeRate, PJ_MAX_ORIGINAL_BYTES, prevoutsOfPsbt, prevoutsOfTxs,
  rawToFinalizedPsbt, stripForPayjoin, type OwnInput,
} from "@/lib/payjoin/psbt";
import { loadRecord } from "@/lib/payjoin/runner";
import { customRelay, directoryOrigin, pickRelay } from "@/lib/payjoin/relays";
import { payjoinStore, storageIsPersistent, type PayjoinLock, type PayjoinProgress, type PayjoinRecord } from "@/lib/payjoin/store";
import type { PjInfo, SendOptions } from "@/lib/payjoin/types";
import { getSigner } from "@/lib/payjoin/signer";
import { SpendingWarning } from "../SpendingWarning";
import { ExperimentalBadge } from "./PayjoinBanner";
import type { PayjoinClaim } from "@/lib/view/payjoin-claim";
import type { ScanPayjoin } from "@/lib/analysis/detect-input";
import { changeAddress, isOwnAddress, matchSigned, toBase64, walletId, walletKey, type Draft, type WalletKey } from "@/lib/wallet/psbt-builder";
import { buildWarnings, describeMismatch, SignStep, type Built } from "../sign/SignStep";
import { buildErrorText, buildFromPlan, KeyOriginFields, useKeyOrigin } from "../sign/build";
import { useSignerName } from "./SignerQuestion";
import { CheckStep, explainProposal, payScriptHex, savedWalletName, type Explained } from "./CheckStep";
import { bookmarkStore } from "@/hooks/useBookmarks";
import { resolvePlaceholder, useWalletLock } from "@/hooks/walletVault";
import { StopScreen } from "./StopScreen";
import { Outcome } from "./Outcome";
import { clock, GHOST, PRIMARY, SECONDARY, StepHeading, when } from "./ui";

export type PayjoinHandOff = { payjoin: ScanPayjoin };

export interface PayjoinDialogProps {
  /** Resume this session at its screen (from the pill or the wallet banner) */
  sessionId?: string;
  plan?: CoinSelectionPlan;
  request?: PaymentRequest;
  feeRate?: number;
  query?: string;
  scriptType?: ScriptType;
  /** Absent when opened without the wallet: waiting, watching, stop and send-the-original work; Check asks to open the wallet */
  infos?: readonly WalletAddressInfo[];
  /**
   * The finalized PSBT (witnessUtxo on every input, own and recipient) to the normal send path:
   * local result, Before You Send, BroadcastDialog. Without `opts`: a normal payment, no session.
   */
  onSigned: (payload: string, opts?: PayjoinHandOff) => void;
  onClose: () => void;
}

type Local = "review" | "sign1" | "sign2";
type Shown = Local | PjScreen;
type Failure = { kind: "save" | "used" | "size" | "start"; payload: string; detail?: string };

const RAW_OPTS = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true } as const;
const b64ToBytes = (s: string) => Uint8Array.from(atob(s.trim()), c => c.charCodeAt(0));
const psbtBytes = (s: string) => (s.trim().startsWith("cHNidP") ? b64ToBytes(s) : hexToBytes(s.trim()));
const txidOf = (hex: string) => btc.Transaction.fromRaw(hexToBytes(hex), RAW_OPTS).id;
const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };
const DAY_MS = 86_400_000;

const STEPS = ["review", "sign1", "recipient", "check", "sign2", "send"] as const;
const STEP_EN: Record<(typeof STEPS)[number], string> = { review: "Review", sign1: "Sign 1", recipient: "Recipient", check: "Check", sign2: "Sign 2", send: "Send" };
/** Stepper position: the step shown, or (stop, outcomes) how far the payment got */
function stepIndex(s: Shown | "loading"): { at: number; done: number } {
  switch (s) {
    case "review": return { at: 0, done: 0 };
    case "sign1": return { at: 1, done: 1 };
    case "waiting": return { at: 2, done: 2 };
    case "check": return { at: 3, done: 3 };
    case "sign2": return { at: 4, done: 4 };
    case "send": return { at: 5, done: 5 };
    case "paid-payjoin": case "paid-fallback": return { at: -1, done: 6 };
    case "loading": return { at: -1, done: 0 };
    default: return { at: -1, done: 2 };
  }
}

/** The stored record of a session, read again whenever its lock changes. */
function useRecord(id: string | null, updatedAt: number | undefined, fallback: PayjoinRecord | null): PayjoinRecord | null {
  const [rec, setRec] = useState<PayjoinRecord | null>(null);
  useEffect(() => {
    if (!id) return;
    let live = true;
    loadRecord(payjoinStore(), id).then(r => { if (live && r) setRec(r); }, () => {});
    return () => { live = false; };
  }, [id, updatedAt]);
  return rec?.lock.id === id ? rec : fallback?.lock.id === id ? fallback : null;
}

export function PayjoinDialog(p: PayjoinDialogProps) {
  const { t } = useTranslation();
  const { configFor, network: appNetwork, setNetwork } = useNetwork();
  const { sessions, register, act, markSeen } = usePayjoinSessions();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [id, setId] = useState<string | null>(p.sessionId ?? null);
  const [local, setLocal] = useState<Local | null>(p.sessionId ? null : "review");
  const [busy, setBusy] = useState(false);
  const [about, setAbout] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<PayjoinRecord | null>(null);
  const view = sessions.find(s => s.lock.id === id) ?? null;
  const rec = useRecord(id, view?.lock.updatedAt, created);
  const lock = view?.lock ?? rec?.lock ?? null;
  const key = useMemo<WalletKey | null>(() => {
    if (!p.query || !p.scriptType) return null;
    try { return walletKey(p.query, p.scriptType); } catch { return null; }
  }, [p.query, p.scriptType]);
  const origin = useKeyOrigin(key, p.query);
  /** Check -> Sign 2: the rebuilt proposal (memory only, never stored) and its numbers */
  const [rebuilt, setRebuilt] = useState<{ psbt: string; e: Explained } | null>(null);

  const machine: PjScreen = view?.screen ?? (rec ? screenOf(rec.lock, rec.progress !== null) : "waiting");
  // Sign 2 holds only while the session still waits at Check (a Stop from another tab wins)
  const machineShown: Shown = local === "sign2" ? (machine === "check" ? "sign2" : machine) : local ?? machine;
  // A resumed session shows nothing of its own (no step either) until its lock is read
  const shown: Shown | "loading" = machineShown === "review" || machineShown === "sign1" || lock ? machineShown : "loading";
  /** Sign 2's signed copy while it is stored (act "signed"), and whether that failed */
  const [sign2Save, setSign2Save] = useState<{ hex: string; state: "saving" | "failed" } | null>(null);
  // Read again on unlock: a locked wallet's name is on its vault entry
  const { unlocked } = useWalletLock();
  const walletName = useMemo(
    () => (rec && !(key && p.infos) ? savedWalletName(rec, bookmarkStore.getSnapshot(), resolvePlaceholder) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- unlocked: the vault is module memory
    [rec, key, p.infos, unlocked],
  );

  useFocusTrap(dialogRef, true);
  // Focus the step's heading on every step change (the first one too) and while busy (the pressed button may go)
  useEffect(() => {
    const h = dialogRef.current?.querySelector<HTMLElement>("[data-step-heading]");
    (h ?? dialogRef.current)?.focus();
  }, [shown]);
  useEffect(() => {
    if (busy) dialogRef.current?.querySelector<HTMLElement>("[data-step-heading]")?.focus();
  }, [busy]);

  // A final outcome (or a not-sent stop) shown: the records may go once confirmed
  useEffect(() => {
    if (id && lock && lock.seenAt === undefined && (isOutcome(machine) || lock.stopKind === "not-sent")) markSeen(id).catch(() => {});
  }, [id, lock, machine, markSeen]);

  const [exported, setExported] = useState(false);
  const close = useCallback(async () => {
    // Before a session exists the exported PSBT is a plain payment the user may still sign
    if (shown === "sign1" && exported && !(await confirmDialog(
      t("wallet.psbt.closeConfirm", { defaultValue: "The PSBT stays valid. If you sign it later, open the signed file or QR with Scan to check and broadcast it. Close?" }),
      t("wallet.payjoin.create", { defaultValue: "Pay with Payjoin" }),
    ))) return;
    p.onClose();
  }, [shown, exported, p, t]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !busy) void close(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, close]);

  /** To the normal send path, only on the session's network (the other-network banner offers the switch; a pinned backend cannot). */
  function handOff(payload: string, payjoin: ScanPayjoin): boolean {
    if (lock && lock.network !== appNetwork) {
      const name = NETWORK_CONFIG[lock.network].label;
      setError(t("wallet.payjoin.wrongNetwork", { network: name, defaultValue: "This payment is on {{network}}. Switch to {{network}} to continue." }));
      return false;
    }
    p.onSigned(payload, { payjoin });
    p.onClose();
    return true;
  }

  /** Every step change goes through the session's compare-and-set */
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try { await fn(); } catch { setError(t("wallet.payjoin.actFailed", { defaultValue: "This change could not be saved on this device. Try again." })); } finally { setBusy(false); }
  }
  const actOn = (e: Parameters<typeof act>[1]) => run(async () => { if (id) await act(id, e); });

  /** The signed fallback as a finalized PSBT; the session records the broadcast when the send path reports it. */
  async function sendOriginal() {
    if (!lock || !id) return;
    setBusy(true);
    setError(null);
    try {
      // The session's backend, whatever network the app shows now
      const api = createApiClient(configFor(lock.network));
      const parents = await Promise.all([...new Set(lock.outpoints.map(op => op.split(":")[0]!))].map(txid => api.getTxHex(txid)));
      const payload = finalizedPsbt(lock.originalTx, prevoutsOfTxs(parents));
      const claim = claimFromSession(lock.originalTx, payload, payScriptHex(lock.recipient.address, lock.network));
      handOff(payload, { claim, sessionId: id, sent: "original" });
    } catch {
      setError(t("wallet.payjoin.originalFailed", { defaultValue: "The coins of the original payment could not be loaded from the backend. Try again." }));
    } finally {
      setBusy(false);
    }
  }

  const title = t("wallet.payjoin.create", { defaultValue: "Pay with Payjoin" });
  const pos = stepIndex(shown);

  /** Sign 2's copy: stored (payjoinTxid included) before Send can hand it over */
  async function saveSigned(hex: string) {
    if (!id) return;
    setSign2Save({ hex, state: "saving" });
    setBusy(true);
    setError(null);
    try {
      const v = await act(id, { t: "signed", tx: hex });
      if (!v || v.lock.payjoinTxid !== txidOf(hex)) throw new Error("not-stored");
      setSign2Save(null);
      setLocal(null);
    } catch {
      setSign2Save({ hex, state: "failed" });
    } finally {
      setBusy(false);
    }
  }

  let body: ReactNode;
  if (shown === "review" || shown === "sign1") {
    body = p.plan && p.request && p.feeRate !== undefined && key && p.infos
      ? <NewPayment plan={p.plan} request={p.request} feeRate={p.feeRate} walletKeyValue={key} infos={p.infos} origin={origin} step={shown}
          busy={busy} setBusy={setBusy} onExported={() => setExported(true)} onStep={setLocal}
          onCreated={(r) => { setCreated(r); setId(r.lock.id); setLocal(null); register(r.lock.id); }}
          onPayNormally={(payload) => { p.onSigned(payload); p.onClose(); }} onCancel={() => void close()} />
      : null;
  } else if (shown === "loading" || !lock) {
    body = <p data-testid="pj-loading" className="flex items-center gap-2 text-muted"><Loader2 size={15} className="animate-spin" aria-hidden="true" />{t("common.loading", { defaultValue: "Loading..." })}</p>;
  } else if (shown === "waiting") {
    body = <Waiting lock={lock} relay={rec?.progress?.relay ?? null} busy={busy} onSendOriginal={() => void sendOriginal()} onStop={() => void actOn({ t: "stop" })} />;
  } else if (shown === "check") {
    body = rec ? (
      <CheckStep rec={rec} wallet={key && p.infos ? { key, origin } : null} walletName={walletName} busy={busy} onSendOriginal={() => void sendOriginal()}
        onContinue={(psbt, e) => { setRebuilt({ psbt, e }); setLocal("sign2"); }} />
    ) : null;
  } else if (shown === "sign2") {
    body = rebuilt && rec?.progress ? (
      <Sign2 rebuilt={rebuilt.psbt} e={rebuilt.e} own={rec.progress.inputs} network={lock.network} busy={busy} save={sign2Save}
        onSigned={(hex) => void saveSigned(hex)} onSendOriginal={() => void sendOriginal()} />
    ) : null;
  } else if (shown === "send") {
    body = rec ? <SendStep rec={rec} rebuilt={rebuilt?.psbt ?? null} busy={busy} onSendOriginal={() => void sendOriginal()}
      onBroadcast={(payload, claim) => { setError(null); handOff(payload, { claim, sessionId: id!, sent: "payjoin" }); }} /> : null;
  } else if (shown === "stop" || shown === "watching") {
    body = <StopScreen lock={lock} busy={busy} onSendOriginal={() => void sendOriginal()}
      onKeepWaiting={() => void actOn({ t: "keep-waiting" })} onCancelInWallet={() => void actOn({ t: "cancel-in-wallet" })} onClose={p.onClose} />;
  } else {
    body = <Outcome screen={shown} rec={{ progress: rec?.progress ?? null, lock }} appNetwork={appNetwork} onClose={p.onClose} />;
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
        aria-labelledby="payjoin-dialog-title"
        aria-busy={busy}
        data-testid="payjoin-dialog"
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ type: "spring", stiffness: 300, damping: 30 }}
        className="relative w-full sm:max-w-xl h-full sm:h-auto sm:max-h-[90vh] overflow-y-auto bg-surface-elevated sm:border border-hairline-strong sm:rounded-2xl shadow-2xl outline-none"
      >
        <div className="sticky top-0 z-10 px-5 sm:px-7 pt-[max(1rem,env(safe-area-inset-top))] pb-3 bg-surface-elevated border-b border-hairline space-y-3">
          <div className="flex items-center justify-between gap-3">
            <h2 id="payjoin-dialog-title" className="flex items-center gap-2 text-[17px] font-semibold text-foreground">
              <ArrowLeftRight size={16} className="text-bitcoin" aria-hidden="true" />{title}<ExperimentalBadge />
            </h2>
            <div className="flex items-center gap-1">
            <button type="button" data-testid="pj-about-toggle" aria-expanded={about} aria-controls="pj-about" onClick={() => setAbout(a => !a)}
              className="inline-flex items-center gap-1.5 min-h-[44px] px-2 text-[13px] text-muted hover:text-foreground cursor-pointer focus-visible:outline-2 focus-visible:outline-bitcoin">
              <CircleHelp size={15} aria-hidden="true" />{t("wallet.payjoin.about", { defaultValue: "What is Payjoin?" })}
            </button>
            {!busy && (
              <button type="button" onClick={() => void close()} aria-label={t("common.close", { defaultValue: "Close" })} className="p-2 -mr-2 text-muted hover:text-foreground cursor-pointer">
                <X size={18} />
              </button>
            )}
            </div>
          </div>
          <Stepper at={pos.at} done={pos.done} waiting={shown === "waiting"} />
        </div>

        <div className="px-5 sm:px-7 py-5 space-y-5 text-sm pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          {about && <AboutPayjoin />}
          {lock && lock.network !== appNetwork && (
            // Opened on the app's network: waiting, the chain watch and stop use the session's own backend; hand-offs wait for the switch
            <div data-testid="pj-other-network" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-severity-medium/40 bg-severity-medium/10 px-4 py-3">
              <p className="text-foreground">{t("wallet.payjoin.otherNetwork", { network: NETWORK_CONFIG[lock.network].label, defaultValue: "This payment is on {{network}}." })}</p>
              <button type="button" data-testid="pj-switch-network" onClick={() => { setError(null); setNetwork(lock.network); }} className={SECONDARY}>
                {t("wallet.payjoin.switchNetwork", { network: NETWORK_CONFIG[lock.network].label, defaultValue: "Switch to {{network}}" })}
              </button>
            </div>
          )}
          {body}
          {error && <p role="alert" className="text-severity-critical">{error}</p>}
        </div>
      </motion.div>
    </motion.div>,
    document.body,
  );
}

/**
 * Six stations on one rail. The two signatures carry a pen, the recipient's turn a
 * two-way arrow that breathes while their wallet is awaited: the shape of the
 * payment (sign, hand over, sign again) reads before any label does.
 */
function Stepper({ at, done, waiting }: { at: number; done: number; waiting: boolean }) {
  const { t } = useTranslation();
  const reduce = useReducedMotion();
  const fill = Math.min(done, STEPS.length - 1) / (STEPS.length - 1);
  return (
    <div className="relative">
      <div aria-hidden="true" className="absolute left-[calc(100%/12)] right-[calc(100%/12)] top-[11px] h-px bg-hairline-strong">
        <motion.div className="h-full bg-bitcoin origin-left" initial={false} animate={{ scaleX: fill }} transition={{ duration: reduce ? 0 : 0.35, ease: [0.22, 1, 0.36, 1] }} />
      </div>
      <ol className="relative grid grid-cols-6" aria-label={t("wallet.psbt.steps", { defaultValue: "Steps" })}>
        {STEPS.map((s, i) => {
          const current = i === at;
          const past = i < done && !current;
          const Icon = s === "sign1" || s === "sign2" ? PenLine : s === "recipient" ? ArrowLeftRight : null;
          return (
            <li key={s} aria-current={current ? "step" : undefined} className="flex flex-col items-center gap-1.5 min-w-0">
              <span aria-hidden="true" className={`relative grid place-items-center size-[23px] rounded-full border transition-colors duration-200 ${
                current ? "border-bitcoin bg-surface-elevated text-bitcoin" : past ? "border-bitcoin bg-bitcoin text-black" : "border-hairline-strong bg-surface-elevated text-faint"}`}>
                {current && waiting && s === "recipient" && !reduce && (
                  <motion.span className="absolute inset-0 rounded-full border border-bitcoin" initial={{ scale: 1, opacity: 0.7 }} animate={{ scale: 1.7, opacity: 0 }} transition={{ duration: 1.8, repeat: Infinity, ease: "easeOut" }} />
                )}
                {past ? <Check size={12} strokeWidth={3} /> : Icon ? <Icon size={11} strokeWidth={2.25} /> : <span className={`size-1.5 rounded-full ${current ? "bg-bitcoin" : "bg-current"}`} />}
              </span>
              <span className={`text-[11px] sm:text-[12px] leading-tight text-center truncate max-w-full ${current ? "text-foreground font-medium" : past ? "text-muted" : "text-faint"}`}>
                {t(`wallet.payjoin.step.${s}`, { defaultValue: STEP_EN[s] })}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function AboutPayjoin() {
  const { t } = useTranslation();
  const points = [
    t("wallet.payjoin.about1", { defaultValue: "Both sides add coins to the payment, so an outside observer can tell less reliably who paid how much." }),
    t("wallet.payjoin.about2", { defaultValue: "The recipient's coin joins the transaction, so the recipient also consolidates." }),
    t("wallet.payjoin.about3", { defaultValue: "You sign twice: a normal payment as a fallback, then the Payjoin version." }),
    t("wallet.payjoin.about4", { defaultValue: "The fee is slightly higher, within the limit shown on the review screen." }),
    t("wallet.payjoin.about5", { defaultValue: "The Payjoin servers cannot read the transaction. The relay sees only your IP address, the mailbox only the mailbox id." }),
    t("wallet.payjoin.about6", { defaultValue: "If anything fails, it is a normal payment. A Payjoin is not a CoinJoin." }),
  ];
  return (
    <section id="pj-about" data-testid="pj-about" className="rounded-lg border border-hairline bg-surface-inset px-4 py-3 space-y-2">
      <h3 className="text-[15px] font-medium text-foreground">{t("wallet.payjoin.aboutTitle", { defaultValue: "About Payjoin" })}</h3>
      <ul className="list-disc pl-5 space-y-1 text-[13px] text-muted leading-relaxed">{points.map(x => <li key={x}>{x}</li>)}</ul>
    </section>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted">{label}</dt>
      <dd className="text-foreground min-w-0">{children}</dd>
    </>
  );
}

/** Review and Sign 1: up to the moment the session is saved. */
function NewPayment({ plan, request, feeRate, walletKeyValue: key, infos, origin, step, busy, setBusy, onExported, onStep, onCreated, onPayNormally, onCancel }: {
  plan: CoinSelectionPlan; request: PaymentRequest; feeRate: number; walletKeyValue: WalletKey; infos: readonly WalletAddressInfo[];
  origin: ReturnType<typeof useKeyOrigin>; step: "review" | "sign1"; busy: boolean; setBusy: (b: boolean) => void;
  onExported: () => void; onStep: (s: Local) => void; onCreated: (r: PayjoinRecord) => void; onPayNormally: (payload: string) => void; onCancel: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { network, config } = useNetwork();
  const signerName = useSignerName();
  const sats = t("common.sats", { defaultValue: "sats" });
  const [pj, setPj] = useState<PjInfo | null | "failed">(null);
  const [persistent, setPersistent] = useState<boolean | null>(null);
  const [fastest, setFastest] = useState<number | "failed" | null>(null);
  const [feeHelp, setFeeHelp] = useState(plan.change > 0);
  const [lockOutput, setLockOutput] = useState(true);
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const [experimentalOk, setExperimentalOk] = useState(false);
  const mainnet = network === "mainnet";
  const [error, setError] = useState<string | null>(null);
  const [built, setBuilt] = useState<{ b: Built; opts: SendOptions; pj: PjInfo } | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const signer = useMemo(() => getSigner(walletId(key)), [key]);
  const { sessions } = usePayjoinSessions();

  useEffect(() => {
    let live = true;
    loadPayjoinEngine().then(e => e.parseUri(request.uri)).then(r => { if (live) setPj(r.pj ?? "failed"); }, () => { if (live) setPj("failed"); });
    void storageIsPersistent().then(v => { if (live) setPersistent(v); });
    createApiClient(config).getRecommendedFees().then(f => { if (live) setFastest(f.fastestFee > 0 ? f.fastestFee : "failed"); }, () => { if (live) setFastest("failed"); });
    return () => { live = false; };
    // Once per request and backend
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request.uri, config.mempoolBaseUrl]);

  /** The rate the fee actually pays (a changeless plan's leftover included): shown and warned on. `feeRate`, the rate asked for, sizes the fee help. */
  const paidRate = effectiveFeeRate(plan);
  const warnings = buildWarnings(t, { fastest, feeRate: paidRate, fee: plan.fee, vsize: plan.vsize, amount: plan.paymentAmount, own: isOwnAddress(infos, request.address), frozen: plan.selected.some(c => c.frozen) });
  const warningsKey = warnings.join("\n");
  const warningsOk = warnings.length === 0 || confirmed === warningsKey;
  const limit = plan.change > 0 ? feeContribution(plan.change, changeAddress(key, 0), feeRate, recipientScriptType(request.address)) : 0;

  async function review() {
    setBusy(true);
    setError(null);
    const fail = (m: string) => { setError(m); };
    try {
      if (request.amountSat !== null && request.amountSat !== plan.paymentAmount) {
        return fail(`${t("wallet.payjoin.asks", { amount: fmtN(request.amountSat), defaultValue: "The request asks for {{amount}} sats." })} ${t("wallet.payjoin.amountFixed", { defaultValue: "Suggest a selection again with that amount." })}`);
      }
      const engine = await loadPayjoinEngine();
      const info = (await engine.parseUri(request.uri)).pj;
      if (!info || info.version !== "v2" || !info.mailboxIdHash) return fail(t(`wallet.payjoin.reason.${info && info.version !== "v2" ? "v1" : "invalid"}`, { defaultValue: "This Payjoin request cannot be read; you can pay normally." }));
      if (info.expiresAt !== null && info.expiresAt * 1000 <= Date.now()) return fail(t("wallet.payjoin.reason.expired", { defaultValue: "This Payjoin request has expired; you can pay normally." }));
      let used: boolean;
      try { used = await payjoinStore().isMailboxUsed(info.mailboxIdHash); } catch {
        return fail(t("wallet.payjoin.reason.store", { defaultValue: "Payjoin payments cannot be saved on this device right now; you can pay normally." }));
      }
      if (used) return fail(t("wallet.payjoin.reason.used", { defaultValue: "This payment request was already used. Ask the recipient for a new one." }));
      let b: Built;
      try {
        b = await buildFromPlan({ plan, recipient: request.address, amount: plan.paymentAmount, key, fingerprint: origin.fingerprint, accountPath: origin.accountPath, infos, config, reserved: sessionChangeIndexes(sessions, infos) });
      } catch (e) {
        return fail(buildErrorText(e, t));
      }
      origin.remember();
      const changeOut = b.draft.outputs.findIndex(o => o.changeIndex !== undefined);
      const opts: SendOptions = {
        feeContributionSat: feeHelp ? feeContribution(plan.change, b.changeAddr, feeRate, recipientScriptType(request.address)) : 0,
        ...(changeOut >= 0 ? { changeIndex: changeOut } : {}),
        minFeeRate: feeRate,
        lockOutput,
      };
      try {
        await engine.check(stripForPayjoin(toBase64(b.psbt)), request.uri, opts);
      } catch (e) {
        if (e instanceof PayjoinEngineError && e.kind === "expired") return fail(t("wallet.payjoin.reason.expired", { defaultValue: "This Payjoin request has expired; you can pay normally." }));
        return fail(t("wallet.payjoin.checkFailed", { reason: e instanceof Error ? e.message : String(e), defaultValue: "This payment cannot be sent with Payjoin: {{reason}}" }));
      }
      setBuilt({ b, opts, pj: info });
      onStep("sign1");
    } catch {
      fail(t("wallet.payjoin.engineFailed", { defaultValue: "The Payjoin module could not be loaded. Try again, or pay normally." }));
    } finally {
      setBusy(false);
    }
  }

  /** Sign 1's copy: fully signed and the reviewed transaction (a raw tx from a Coldcard QR too), as a finalized PSBT. */
  const check1 = useCallback((payload: string): { ok: true; payload: string } | { ok: false; diffs: string[] } => {
    if (!built) return { ok: false, diffs: [] };
    const unsigned = toBase64(built.b.psbt);
    try {
      if (isRawTxHex(payload)) return { ok: true, payload: rawToFinalizedPsbt(unsigned, payload) };
      const diffs = matchSigned(built.b.draft, payload, network);
      if (diffs.length > 0) return { ok: false, diffs: diffs.map(d => describeMismatch(d, t, sats)) };
      if (parseLocalTx(payload, network).status !== "signed") {
        return { ok: false, diffs: [t("wallet.psbt.partial", { defaultValue: "This transaction is not fully signed yet. Sign every input on the signer, then bring it back." })] };
      }
      const tx = btc.Transaction.fromPSBT(psbtBytes(payload), RAW_OPTS);
      if (!tx.isFinal) tx.finalize();
      return { ok: true, payload: toBase64(tx.toPSBT()) };
    } catch (e) {
      return { ok: false, diffs: [e instanceof Error ? e.message : t("wallet.psbt.unreadable", { defaultValue: "This is not a PSBT or transaction that can be read." })] };
    }
  }, [built, network, t, sats]);

  /** In order: strip, size check, engine start (in memory), one atomic create, then register: only then the runner posts. */
  async function start(signed: string) {
    if (!built) return;
    setBusy(true);
    setFailure(null);
    try {
      const stripped = stripForPayjoin(signed);
      if (b64ToBytes(stripped).length > PJ_MAX_ORIGINAL_BYTES) { setFailure({ kind: "size", payload: signed }); return; }
      const engine = await loadPayjoinEngine();
      const sid = crypto.randomUUID();
      let events: string[];
      try {
        events = await engine.start(sid, stripped, request.uri, { ...built.opts, minFeeRate: Math.min(built.opts.minFeeRate, originalFeeRate(stripped)) });
      } catch (e) {
        setFailure({ kind: "start", payload: signed, detail: e instanceof Error ? e.message : String(e) });
        return;
      }
      const tx = btc.Transaction.fromPSBT(b64ToBytes(signed), RAW_OPTS);
      const originalTx = bytesToHex(tx.extract());
      const byAddress = new Map(infos.map(i => [i.derived.address, i.derived]));
      const coinBy = new Map(plan.selected.map(c => [`${c.utxo.txid}:${c.utxo.vout}`, c]));
      const inputs: OwnInput[] = built.b.draft.inputs.map(i => {
        const outpoint = `${i.txid}:${i.vout}`;
        const d = byAddress.get(coinBy.get(outpoint)!.address)!;
        return { outpoint, chain: d.isChange ? 1 : 0, index: d.index, value: i.value };
      });
      const now = Date.now();
      const relay = pickRelay(directoryOrigin(request.uri), customRelay(), [], () => crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32);
      const lock: PayjoinLock = {
        id: sid, network, outpoints: inputs.map(i => i.outpoint),
        recipient: { address: request.address, amount: plan.paymentAmount, ...(request.label ? { label: request.label } : {}) },
        mailboxHash: built.pj.mailboxIdHash!, originalTx, originalTxid: txidOf(originalTx), state: "waiting",
        createdAt: now, expiresAt: built.pj.expiresAt !== null ? built.pj.expiresAt * 1000 : now + DAY_MS, updatedAt: now,
      };
      const progress: PayjoinProgress = {
        id: sid, uri: request.uri, relay,
        options: { feeContribution: built.opts.feeContributionSat, ...(built.opts.changeIndex !== undefined ? { changeIndex: built.opts.changeIndex } : {}), lockOutput: built.opts.lockOutput, feeRate },
        inputs, ...(built.b.changeIndex !== null ? { changeIndex: built.b.changeIndex } : {}),
        events, engineVersion: await engine.version(),
      };
      try {
        await payjoinStore().create({ lock, progress });
      } catch (e) {
        // Nothing was posted: the engine's in-memory session is never driven
        setFailure({ kind: e instanceof Error && e.message === "mailbox-used" ? "used" : "save", payload: signed });
        return;
      }
      onCreated({ lock, progress });
    } catch (e) {
      setFailure({ kind: "start", payload: signed, detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  if (step === "sign1" && built) {
    return (
      <div data-testid="pj-sign1" className="space-y-5">
        <StepHeading sub={t("wallet.payjoin.sign1Help", { defaultValue: "A normal payment, signed first. It goes to the recipient's wallet, which can broadcast it if the Payjoin does not finish." })}>
          {t("wallet.payjoin.sign1Title", { defaultValue: "Sign the normal payment" })}
        </StepHeading>
        {failure ? (
          <div role="alert" className="rounded-lg border border-severity-critical/40 bg-severity-critical/10 px-4 py-3 space-y-3">
            <p className="text-foreground">{
              failure.kind === "used" ? t("wallet.payjoin.reason.used", { defaultValue: "This payment request was already used. Ask the recipient for a new one." })
              : failure.kind === "size" ? t("wallet.payjoin.signedTooLarge", { defaultValue: "The signed payment is too large for Payjoin. Pay normally instead." })
              : failure.kind === "start" ? t("wallet.payjoin.startFailed", { reason: failure.detail ?? "", defaultValue: "The Payjoin could not be started ({{reason}}). Pay normally instead." })
              : t("wallet.payjoin.saveFailed", { defaultValue: "This payment could not be saved on this device. Pay normally instead." })
            }</p>
            {failure.kind !== "used" && (
              <button type="button" data-testid="pj-pay-normally" onClick={() => onPayNormally(failure.payload)} className={PRIMARY}>
                {t("wallet.payjoin.payNormallyNow", { defaultValue: "Pay normally" })}
              </button>
            )}
          </div>
        ) : busy ? (
          <p className="flex items-center gap-2 text-muted"><Loader2 size={15} className="animate-spin" aria-hidden="true" />{t("wallet.payjoin.starting", { defaultValue: "Saving the payment on this device..." })}</p>
        ) : (
          <SignStep built={built.b} amount={plan.paymentAmount} network={network} onExported={onExported} check={check1} payjoin onSigned={(payload) => void start(payload)} />
        )}
      </div>
    );
  }

  const expiresAt = pj && pj !== "failed" && pj.expiresAt !== null ? pj.expiresAt * 1000 : null;

  return (
    <div data-testid="pj-review" className="space-y-5">
      <SpendingWarning network={network} />
      <StepHeading sub={t("wallet.payjoin.twoSignatures", { defaultValue: "You will sign twice. First a normal payment the recipient can use as a fallback, then the Payjoin version. Only one of them can ever confirm." })}>
        {t("wallet.payjoin.reviewTitle", { defaultValue: "Review the payment" })}
      </StepHeading>

      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2.5">
        <Row label={t("wallet.psbt.to", { defaultValue: "To" })}>
          <span className="font-mono text-[13px] break-all selectable">{request.address}</span>
          {request.label && <span className="block text-[13px] text-muted">{request.label}</span>}
        </Row>
        <Row label={t("wallet.psbt.amount", { defaultValue: "Amount" })}><span className="num">{fmtN(plan.paymentAmount)} {sats}</span></Row>
        <Row label={t("wallet.coinSel.fee", { defaultValue: "Fee" })}><span className="num">{fmtN(plan.fee)} {sats} ({fmtN(paidRate)} sat/vB)</span></Row>
        <p data-testid="pj-fee-bound" className="col-span-2 num text-foreground">{t("wallet.payjoin.feeBound", { max: fmtN(plan.fee + (feeHelp ? limit : 0)), defaultValue: "Fee: up to {{max}} sats" })}</p>
        <Row label={t("wallet.coinSel.inputs", { defaultValue: "Inputs" })}><span className="num">{fmtN(plan.selected.length)} ({fmtN(plan.inputTotal)} {sats})</span></Row>
        <div className="col-span-2 rounded-lg border border-dashed border-hairline-strong px-3 py-2 text-[13px] text-muted leading-relaxed" data-testid="pj-recipient-coin">
          {t("wallet.payjoin.recipientCoin", { defaultValue: "The recipient may add one of their own coins as an input. It will appear in the transaction, but it is theirs, not yours." })}
        </div>
        <Row label={t("wallet.payjoin.endpoint", { defaultValue: "Payjoin server" })}><span className="font-mono text-[13px]">{hostOf(request.pj ?? "")}</span></Row>
        <Row label={t("wallet.payjoin.expiry", { defaultValue: "Request" })}>
          {expiresAt !== null
            ? <span data-testid="pj-expiry">{t("wallet.payjoin.validUntil", { time: when(expiresAt, i18n.language), defaultValue: "Valid until {{time}}" })}</span>
            : pj === null ? <span className="text-muted">{t("wallet.payjoin.checking", { defaultValue: "Checking the Payjoin request..." })}</span> : <span className="text-muted">-</span>}
        </Row>
        {signer && <Row label={t("wallet.payjoin.signerLabel", { defaultValue: "Signer" })}>{signerName(signer)}</Row>}
      </dl>

      <fieldset className="space-y-1 rounded-lg border border-hairline p-4">
        <legend className="px-1 text-[13px] font-medium text-foreground">{t("wallet.payjoin.options", { defaultValue: "Options" })}</legend>
        <label className={`flex gap-3 min-h-[44px] items-start py-1.5 ${plan.change > 0 ? "cursor-pointer" : "cursor-default"}`}>
          <input type="checkbox" data-testid="pj-fee-help" checked={feeHelp} disabled={plan.change === 0} onChange={e => setFeeHelp(e.target.checked)} className="accent-bitcoin size-4 mt-0.5" />
          <span className="space-y-0.5">
            <span className="block text-foreground">{t("wallet.payjoin.feeHelp", { defaultValue: "Fee help" })}</span>
            <span className="block text-[13px] text-muted leading-relaxed">{plan.change > 0
              ? t("wallet.payjoin.feeHelpOn", { max: fmtN(limit), defaultValue: "The recipient may take up to {{max}} sats from your change for the fee of the coin they add." })
              : t("wallet.payjoin.feeHelpNoChange", { defaultValue: "No change in this plan: the recipient pays the fee of the coin they add." })}</span>
          </span>
        </label>
        <label className="flex gap-3 min-h-[44px] items-start py-1.5 cursor-pointer">
          <input type="checkbox" data-testid="pj-lock-output" checked={lockOutput} onChange={e => setLockOutput(e.target.checked)} className="accent-bitcoin size-4 mt-0.5" />
          <span className="space-y-0.5">
            <span className="block text-foreground">{t("wallet.payjoin.lockOutput", { defaultValue: "Keep the payment address fixed" })}</span>
            <span className="block text-[13px] text-muted leading-relaxed">{lockOutput
              ? t("wallet.payjoin.lockOutputOn", { defaultValue: "Your device shows the same address as the request at both signatures." })
              : t("wallet.payjoin.lockOutputOff", { defaultValue: "The recipient may pay themselves at another address, which is more private for them. You confirm it at Check." })}</span>
          </span>
        </label>
      </fieldset>

      <div className="space-y-2 text-[13px] text-muted leading-relaxed">
        <p>{t("wallet.payjoin.backendLine", { defaultValue: "Your backend (mempool.space or your own) already knows these coins from the wallet scan. Payjoin hides who owns what from everyone else." })}</p>
        <p>{t("wallet.payjoin.kept", { defaultValue: "This payment is kept on this device until it finishes." })}</p>
        {persistent === false && (
          <p className="flex gap-2 text-foreground"><AlertTriangle size={14} className="mt-0.5 shrink-0 text-severity-medium" aria-hidden="true" />
            {t("wallet.payjoin.notPersistent", { defaultValue: "Closing this window loses track of this payment. The recipient can still complete it with the original." })}</p>
        )}
      </div>

      <KeyOriginFields o={origin} />

      {warnings.length > 0 && (
        <div className="rounded-lg border border-severity-medium/40 bg-severity-medium/10 px-4 py-3 space-y-2">
          <ul className="space-y-1">
            {warnings.map(w => <li key={w} className="flex gap-2 text-foreground"><AlertTriangle size={15} className="shrink-0 mt-0.5 text-severity-medium" aria-hidden="true" />{w}</li>)}
          </ul>
          <label className="flex items-center gap-2 text-foreground cursor-pointer min-h-[44px]">
            <input type="checkbox" data-testid="pj-confirm-warnings" checked={warningsOk} onChange={e => setConfirmed(e.target.checked ? warningsKey : null)} className="accent-bitcoin size-4" />
            {t("wallet.psbt.confirmWarnings", { defaultValue: "I checked this and want to continue" })}
          </label>
        </div>
      )}

      {mainnet && (
        <div data-testid="pj-experimental-warning" className="rounded-lg border border-severity-medium/40 bg-severity-medium/10 px-4 py-3 space-y-2">
          <p className="flex gap-2 text-foreground"><AlertTriangle size={15} className="shrink-0 mt-0.5 text-severity-medium" aria-hidden="true" />
            {t("wallet.payjoin.experimentalWarning", { defaultValue: "Payjoin sending is experimental. Try it on testnet4 or signet first, and start with a small amount." })}</p>
          <label className="flex items-center gap-2 text-foreground cursor-pointer min-h-[44px]">
            <input type="checkbox" data-testid="pj-confirm-experimental" checked={experimentalOk} onChange={e => setExperimentalOk(e.target.checked)} className="accent-bitcoin size-4" />
            {t("wallet.payjoin.experimentalConfirm", { defaultValue: "I understand this is experimental" })}
          </label>
        </div>
      )}

      {error && <p role="alert" className="text-severity-critical">{error}</p>}

      <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-3">
        <button type="button" onClick={onCancel} className={GHOST}>{t("common.cancel", { defaultValue: "Cancel" })}</button>
        <button type="button" data-testid="pj-build" onClick={() => void review()} disabled={busy || fastest === null || !origin.ok || !warningsOk || (mainnet && !experimentalOk)} className={PRIMARY}>
          {busy && <Loader2 size={15} className="animate-spin" aria-hidden="true" />}
          {busy ? t("wallet.payjoin.reviewing", { defaultValue: "Checking..." }) : t("wallet.psbt.build", { defaultValue: "Create PSBT" })}
        </button>
      </div>
    </div>
  );
}

/**
 * The recipient's turn: the dialog's one orchestrated moment. A rail from this device
 * through the relay to the recipient's wallet, a mark travelling it while the request
 * is out, and the time waited in large tabular figures.
 */
function Waiting({ lock, relay, busy, onSendOriginal, onStop }: { lock: PayjoinLock; relay: string | null; busy: boolean; onSendOriginal: () => void; onStop: () => void }) {
  const { t, i18n } = useTranslation();
  const reduce = useReducedMotion();
  const [now, setNow] = useState(() => Date.now());
  /** The live region mounts empty and is filled after, so screen readers announce it */
  const [announce, setAnnounce] = useState(false);
  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), 1000);
    const a = setTimeout(() => setAnnounce(true), 50);
    return () => { clearInterval(iv); clearTimeout(a); };
  }, []);
  const node = (label: string, sub?: string | null) => (
    <div className="flex flex-col items-center gap-1 min-w-0 text-center">
      <span className="size-2.5 rounded-full bg-foreground" aria-hidden="true" />
      <span className="text-[12px] text-foreground">{label}</span>
      {sub && <span className="font-mono text-[11px] text-faint truncate max-w-[9rem]" data-testid="pj-relay">{sub}</span>}
    </div>
  );
  return (
    <div data-testid="pj-waiting" className="space-y-6">
      <StepHeading>{t("wallet.payjoin.waitingTitle", { defaultValue: "Waiting for the recipient" })}</StepHeading>

      <div aria-hidden="true" className="relative grid grid-cols-[auto_1fr_auto_1fr_auto] items-start gap-2 pt-1">
        {node(t("wallet.payjoin.you", { defaultValue: "You" }))}
        <Rail reduce={!!reduce} delay={0} />
        {node(t("wallet.payjoin.relay", { defaultValue: "Relay" }), relay ? hostOf(relay) : null)}
        <Rail reduce={!!reduce} delay={0.9} />
        {node(t("wallet.payjoin.recipientWallet", { defaultValue: "Recipient's wallet" }))}
      </div>

      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3 border-y border-hairline py-4">
        <div>
          <span className="block text-[12px] text-faint">{t("wallet.payjoin.waited", { defaultValue: "Waiting for" })}</span>
          <span data-testid="pj-elapsed" aria-live="off" className="num font-mono text-[32px] leading-none tracking-tight text-foreground">{clock(now - lock.createdAt)}</span>
        </div>
        <dl className="text-[13px] text-right space-y-0.5">
          <div><dt className="inline text-faint">{t("wallet.payjoin.validUntilLabel", { defaultValue: "Request valid until" })} </dt>
            <dd className="inline text-foreground" data-testid="pj-expiry">{when(lock.expiresAt, i18n.language)}</dd></div>
          <div><dt className="inline text-faint">{t("wallet.payjoin.relayLabel", { defaultValue: "Relay" })} </dt>
            <dd className="inline font-mono text-foreground">{relay ? hostOf(relay) : "-"}</dd></div>
        </dl>
      </div>

      <div className="space-y-2">
        <p role="status" className="text-[15px] text-foreground leading-relaxed min-h-[1.55em]">
          {announce && t("wallet.payjoin.waitingLine", { defaultValue: "Waiting for the recipient's wallet. Bull Bitcoin and Cake Wallet answer when the recipient's app is open." })}
        </p>
        <p className="text-[13px] text-muted leading-relaxed">
          {t("wallet.payjoin.canClose", { defaultValue: "You can close this window. The payment keeps going while am-i.exposed is open, and picks up again after a reload." })}
        </p>
      </div>

      <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-3">
        <button type="button" data-testid="pj-stop" disabled={busy} onClick={onStop} className={GHOST}>{t("wallet.payjoin.stop", { defaultValue: "Stop" })}</button>
        <button type="button" data-testid="pj-send-original" disabled={busy} onClick={onSendOriginal} className={SECONDARY}>{t("wallet.payjoin.sendOriginalNow", { defaultValue: "Send the original now" })}</button>
      </div>
    </div>
  );
}

function Rail({ reduce, delay }: { reduce: boolean; delay: number }) {
  return (
    <div className="relative mt-[4px] h-px bg-hairline-strong overflow-visible">
      {!reduce && (
        <motion.span className="absolute -top-[2.5px] size-1.5 rounded-full bg-bitcoin shadow-[0_0_8px_var(--bitcoin)]"
          initial={{ left: "0%", opacity: 0 }} animate={{ left: ["0%", "100%"], opacity: [0, 1, 1, 0] }}
          transition={{ duration: 1.8, delay, repeat: Infinity, repeatDelay: 0.6, ease: "easeInOut" }} />
      )}
    </div>
  );
}

/** The rebuilt proposal as SignStep's Built (Draft from the transaction itself). */
function builtOf(rebuilt: string, e: Explained): Built {
  const psbt = b64ToBytes(rebuilt);
  const tx = btc.Transaction.fromPSBT(psbt, RAW_OPTS);
  const prev = prevoutsOfPsbt(rebuilt);
  const inputs = Array.from({ length: tx.inputsLength }, (_, i) => {
    const inp = tx.getInput(i);
    const txid = bytesToHex(inp.txid!);
    return { txid, vout: inp.index!, value: Number(prev.get(`${txid}:${inp.index}`)?.amount ?? 0n) };
  });
  const outputs = Array.from({ length: tx.outputsLength }, (_, i) => {
    const o = tx.getOutput(i);
    return { address: "", script: bytesToHex(o.script!), value: Number(o.amount!) };
  });
  const draft: Draft = { inputs, outputs, fee: e.fee, lockTime: tx.lockTime };
  return { psbt, draft, changeIndex: null, changeAddr: e.change?.address ?? null };
}

function Sign2({ rebuilt, e, own, network, busy, save, onSigned, onSendOriginal }: {
  rebuilt: string; e: Explained; own: OwnInput[]; network: BitcoinNetwork; busy: boolean;
  save: { hex: string; state: "saving" | "failed" } | null;
  onSigned: (hex: string) => void; onSendOriginal: () => void;
}) {
  const { t } = useTranslation();
  const built = useMemo(() => builtOf(rebuilt, e), [rebuilt, e]);
  const ownSet = useMemo(() => new Set(own.map(o => o.outpoint)), [own]);
  const check = useCallback((payload: string): { ok: true; payload: string } | { ok: false; diffs: string[] } => {
    const r = checkSign2(rebuilt, payload, ownSet, network);
    return r.ok ? { ok: true, payload: r.finalTxHex } : { ok: false, diffs: r.diffs.map(d => t(`wallet.payjoin.diff.${d}`, { defaultValue: DIFF_EN[d] })) };
  }, [rebuilt, ownSet, network, t]);

  const lines = (
    <div data-testid="pj-device-lines" className="space-y-1">
      {e.payment && (
        <p className="text-muted">
          {t("wallet.payjoin.verifyPay", { amount: fmtN(e.payment.sats), defaultValue: "Pays {{amount}} sats (your payment plus the recipient's coin) to" })}{" "}
          <span className="font-mono text-foreground break-all">{e.payment.address}</span>
        </p>
      )}
      {e.change && (
        <p className="text-muted">
          {t("wallet.psbt.verifyChange", { amount: fmtN(e.change.sats), defaultValue: "Change {{amount}} sats, shown as yours (change) to" })}{" "}
          <span className="font-mono text-foreground break-all">{e.change.address}</span>
        </p>
      )}
      <p className="text-muted num">{t("wallet.psbt.verifyFee", { fee: fmtN(e.fee), defaultValue: "Fee {{fee}} sats" })}</p>
      <p className="text-foreground num">{t("wallet.payjoin.netCost", { amount: fmtN(e.netCost), defaultValue: "You spend {{amount}} sats in total (payment and fee)." })}</p>
    </div>
  );

  return (
    <div data-testid="pj-sign2" className="space-y-5">
      <StepHeading sub={t("wallet.payjoin.sign2Help", { defaultValue: "The same payment with the recipient's coin added. Your device shows a larger payment output: the recipient's coin comes back to them in it." })}>
        {t("wallet.payjoin.sign2Title", { defaultValue: "Sign the Payjoin version" })}
      </StepHeading>
      {save?.state === "failed" ? (
        <RetryAlert busy={busy} onRetry={() => onSigned(save.hex)} />
      ) : save?.state === "saving" ? (
        <p className="flex items-center gap-2 text-muted"><Loader2 size={15} className="animate-spin" aria-hidden="true" />{t("wallet.payjoin.savingSigned", { defaultValue: "Saving the signed Payjoin on this device..." })}</p>
      ) : (
        <SignStep built={built} amount={e.payment?.sats ?? 0} network={network} onExported={() => {}} check={check} deviceLines={lines} payjoin onSigned={onSigned} />
      )}
      <div className="flex justify-end">
        <button type="button" data-testid="pj-send-original" disabled={busy} onClick={onSendOriginal} className={SECONDARY}>
          {t("wallet.payjoin.sendOriginalInstead", { defaultValue: "Send the original instead" })}
        </button>
      </div>
    </div>
  );
}

/** Storing the signed Payjoin failed: nothing was handed over. Takes focus when it appears. */
function RetryAlert({ busy, onRetry }: { busy: boolean; onRetry: () => void }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  return (
    <div ref={ref} tabIndex={-1} role="alert" className="rounded-lg border border-severity-critical/40 bg-severity-critical/10 px-4 py-3 space-y-3 outline-none">
      <p className="text-foreground">{t("wallet.payjoin.signedSaveFailed", { defaultValue: "The signed Payjoin could not be saved on this device, so it was not sent. Try again." })}</p>
      <button type="button" data-testid="pj-retry" disabled={busy} onClick={onRetry} className={PRIMARY}>{t("errors.try_again", { defaultValue: "Try again" })}</button>
    </div>
  );
}

const DIFF_EN: Record<string, string> = {
  inputs: "The coins spent are different.",
  outputs: "The outputs are different.",
  locktime: "The locktime changed.",
  version: "The transaction version changed.",
  sequence: "Replace-by-fee or sequence settings changed.",
  "unsigned-own-input": "One of your coins is not signed, or not signed for the whole transaction.",
  "not-tx": "This is not a PSBT or transaction that can be read.",
};

/** Send: the signed Payjoin (stored as raw hex) as a finalized PSBT with every prevout. */
function SendStep({ rec, rebuilt, busy, onBroadcast, onSendOriginal }: {
  rec: PayjoinRecord; rebuilt: string | null; busy: boolean;
  onBroadcast: (payload: string, claim: PayjoinClaim) => void; onSendOriginal: () => void;
}) {
  const { t } = useTranslation();
  const network = rec.lock.network;
  const prepared = useMemo(() => {
    const signed = rec.progress?.signedPayjoin;
    const source = rebuilt ?? rec.progress?.proposal;
    if (!signed || !source || !rec.progress) return null;
    try {
      const prev = prevoutsOfPsbt(source);
      // Own coins at the values the wallet knows (a stored proposal comes from the recipient)
      for (const i of rec.progress.inputs) if (prev.get(i.outpoint)?.amount !== BigInt(i.value)) return null;
      const payload = finalizedPsbt(signed, prev);
      const claim = claimFromSession(rec.lock.originalTx, payload, payScriptHex(rec.lock.recipient.address, rec.lock.network));
      const e = rebuilt ? explainProposal(rebuilt, rec, network) : null;
      return { payload, claim, e };
    } catch {
      return null;
    }
  }, [rec, rebuilt, network]);
  return (
    <div data-testid="pj-send" className="space-y-5">
      <StepHeading sub={t("wallet.payjoin.sendHelp", { defaultValue: "Both signatures are done. The Payjoin opens in the analysis first, then Broadcast sends it." })}>
        {t("wallet.payjoin.sendTitle", { defaultValue: "Ready to send" })}
      </StepHeading>
      {prepared?.e && (
        <p className="flex gap-2 text-foreground"><CircleCheck size={16} className="mt-0.5 shrink-0 text-severity-good" aria-hidden="true" />
          {t("wallet.payjoin.netCost", { amount: fmtN(prepared.e.netCost), defaultValue: "You spend {{amount}} sats in total (payment and fee)." })}</p>
      )}
      {!prepared && <p role="alert" className="text-severity-critical">{t("wallet.payjoin.sendUnavailable", { defaultValue: "The signed Payjoin cannot be prepared on this device. Send the original instead." })}</p>}
      <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-3">
        <button type="button" data-testid="pj-send-original" disabled={busy} onClick={onSendOriginal} className={SECONDARY}>
          {t("wallet.payjoin.sendOriginalInstead", { defaultValue: "Send the original instead" })}
        </button>
        {prepared && (
          <button type="button" data-testid="pj-broadcast" disabled={busy} onClick={() => onBroadcast(prepared.payload, prepared.claim)} className={PRIMARY}>
            {t("wallet.psbt.continue", { defaultValue: "Analyze and broadcast" })}
          </button>
        )}
      </div>
    </div>
  );
}
