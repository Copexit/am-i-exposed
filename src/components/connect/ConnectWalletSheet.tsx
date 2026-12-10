"use client";

import { useEffect, useId, useReducer, useRef, useState, type JSX } from "react";
import { useTranslation } from "react-i18next";
import { AnimatePresence, motion } from "motion/react";
import { ArrowLeft, X } from "lucide-react";
import { SheetPanel } from "@/components/native/SheetPanel";
import { useModal } from "@/components/native/top-modal";
import { useNetwork } from "@/context/NetworkContext";
import { deviceById, type DeviceSpec } from "@/lib/connect/devices";
import { connectReducer, initialConnect, type ConnectState, type StorageChoice } from "@/lib/connect/state";
import { rememberAccountPath, rememberFingerprint, rememberSigner } from "@/components/wallet/sign/build";
import { primeFingerprint } from "@/lib/wallet/fingerprint-memory";
import { primeSigner } from "@/lib/payjoin/signer";
import { walletId, walletKey } from "@/lib/wallet/psbt-builder";
import { saveWalletBookmark } from "@/hooks/walletVault";
import { forgetWallet } from "@/lib/wallet/saved-wallets";
import { PHASES } from "@/components/flows/WalletLoading";
import { UnlockWalletsPrompt } from "@/components/history/UnlockWalletsPrompt";
import type { WalletPayloadResult } from "@/lib/connect/payload";
import type { WalletScanOptions } from "@/hooks/useScanner";
import type { useWalletAnalysis } from "@/hooks/useWalletAnalysis";
import { ConfirmStep } from "./ConfirmStep";
import { ConnectionStep } from "./ConnectionStep";
import { DeviceGrid, deviceName } from "./DeviceGrid";
import { ImportStep } from "./ImportStep";
import { StorageStep } from "./StorageStep";
import { SyncStep } from "./SyncStep";

const TOTAL_STEPS = 7;

/** The page's wallet scan, as the sheet reads it: its phase list, and what the bookmark is written from at completion */
export type ConnectWallet = Pick<ReturnType<typeof useWalletAnalysis>, "phase" | "result" | "descriptor" | "saved" | "snapshotKey" | "progress" | "traceProgress" | "gapLimit" | "savedBefore">;

export interface ConnectWalletSheetProps {
  /** From the hash: device to open at, or null for the grid */
  initialDevice: string | null;
  /** Dismissed by the user (close, Escape, backdrop): page.tsx restores the hash the sheet was opened over */
  onClose: () => void;
  /** The first scan ended (complete or error): the sheet closes over its results, the hash stays */
  onFinish: () => void;
  /** Dismissed while the first scan runs or before its writes: stop it (nothing is written); onClose follows */
  onCancelScan: () => void;
  /** Cancel during the first scan: stop it (nothing is written) and put `#connect=<deviceId>` back; the sheet returns to step 5 */
  onCancelSync: (deviceId: string | null) => void;
  /** The confirmed single-sig payload after the storage step; page.tsx passes startWalletScan (the sheet stays open) */
  onStartScan: (payload: string, opts: WalletScanOptions) => void;
  wallet: ConnectWallet;
}

/**
 * Remember what the confirm card learned: a typed fingerprint for a bare xpub (descriptors carry
 * their own) and the signer device answer, so Create transaction does not ask again. "remember"
 * writes them (beside the saved bookmark; into its vault entry while the lock is on); "session"
 * keeps them in this tab's memory only. The signer answer follows the device picked on the grid,
 * Skip on the confirm card included: Skip only skips the fingerprint. A key without origin also
 * keeps its confirmed account path (guessed or corrected), stored the same way.
 */
export function commitConnectChoices(s: ConnectState, spec: DeviceSpec | null, storage: StorageChoice["kind"]): void {
  if (!s.payload || !s.parsed) return;
  const fingerprint = s.fingerprint && !s.parsed.fingerprint ? s.fingerprint : null;
  if (s.accountPath && !s.parsed.origin) rememberAccountPath(s.payload, s.accountPath, storage === "session");
  if (storage === "session") {
    if (fingerprint) primeFingerprint(s.payload, fingerprint);
    if (spec?.signer) primeSigner(walletId(walletKey(s.payload, s.parsed.scriptType)), spec.signer, { session: true });
    return;
  }
  if (fingerprint) rememberFingerprint(s.payload, fingerprint);
  if (spec?.signer) rememberSigner(s.payload, s.parsed.scriptType, spec.signer);
}

const BUSY: readonly string[] = PHASES;

/** Guided watch-only import: pick a device, follow its export steps, hand over the payload. */
export function ConnectWalletSheet({ initialDevice, onClose, onFinish, onCancelScan, onCancelSync, onStartScan, wallet }: ConnectWalletSheetProps): JSX.Element {
  const { t } = useTranslation();
  const { network } = useNetwork();
  const [s, dispatch] = useReducer(connectReducer, initialDevice, (deviceId) => connectReducer(initialConnect, { type: "open", deviceId }));
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef<(() => void) | null>(null);
  const handedOver = useRef(false);
  /** The scan started here has reported a running phase: a complete or error after it is its end */
  const scanRunning = useRef(false);
  /** The scan ended and its writes are done (or not needed): the close animation then ends in onFinish, not onClose */
  const finished = useRef(false);
  /** The scan's end was seen (complete or error): handled once */
  const ended = useRef(false);
  /** Dismissed at step 6: the scan is stopped and nothing is written */
  const cancelled = useRef(false);
  /** The bookmark save at completion did not go through: the sheet stays open to unlock or retry */
  const [saveProblem, setSaveProblem] = useState<"locked" | "failed" | null>(null);
  const titleId = useId();
  /** The bookmark write started (and was not refused): the bookmark may point at the snapshot, which then stays */
  const bookmarking = useRef(false);
  // The snapshot is written at the scan's end, before the bookmark: a scan stopped from then on
  // (its write in flight, or the bookmark save refused) leaves none behind. Read before the stop
  // resets the scan's state. Only a snapshot this scan created goes: a wallet saved before keeps
  // its snapshot and labels, and so does one whose bookmark write has started.
  const dropSnapshot = () => {
    const key = wallet.snapshotKey;
    const end = wallet.phase === "analyzing" || wallet.phase === "complete";
    if (key && end && s.storage?.kind === "remember" && !wallet.savedBefore && !bookmarking.current) void forgetWallet(key);
  };
  // A dismissal at step 6 (X, Escape, backdrop, drag) cancels the scan, as Cancel does
  const cancelScan = () => {
    if (s.step !== 6 || finished.current || cancelled.current) return;
    cancelled.current = true;
    dropSnapshot();
    onCancelScan();
  };
  // Cancel: the scan stops, nothing is written, back to step 5 to choose again (a lock turned on there stays)
  const cancelSync = () => {
    if (s.step !== 6 || finished.current || cancelled.current) return;
    dropSnapshot();
    onCancelSync(s.deviceId);
    handedOver.current = false;
    scanRunning.current = false;
    ended.current = false;
    setSaveProblem(null);
    dispatch({ type: "cancelSync" });
  };
  const close = () => { cancelScan(); if (closeRef.current) closeRef.current(); else onClose(); };
  const dismissed = () => { if (finished.current) return onFinish(); cancelScan(); onClose(); };
  const finish = () => { finished.current = true; if (closeRef.current) closeRef.current(); else onFinish(); };
  useModal(ref, true, close);

  const spec = s.step === 2 ? deviceById(s.deviceId) : null;
  const title = s.step === 6
    ? t("connect.sync.title", { defaultValue: "Syncing the wallet" })
    : s.step === 5
    ? t("connect.storage.title", { defaultValue: "Keep this wallet?" })
    : s.step === 4
    ? t("connect.connection.title", { defaultValue: "Who sees this wallet" })
    : s.step === 3
    ? t("connect.confirm.title", { defaultValue: "Check the wallet" })
    : !spec
    ? t("connect.title", { defaultValue: "Connect a wallet" })
    : spec.id === "xpub"
      ? t("connect.pasteTitle", { defaultValue: "Paste an xpub or descriptor" })
      : t("connect.exportFrom", { name: deviceName(spec, t), defaultValue: "Export from {{name}}" });

  const imported = (result: WalletPayloadResult) => dispatch({ type: "imported", result });

  const confirm = (fingerprint: string | null, accountPath: string | null) => dispatch({ type: "confirm", fingerprint, accountPath });

  // The connection step told the user who sees the wallet: that counts as the xpub warning
  const connectionOk = () => dispatch({ type: "connectionOk" });

  // The storage step settled the lock (turned on or unlocked): the scan starts, handed over once,
  // and the sheet stays open through it. Nothing about the wallet is written until it completes.
  const storageChosen = (choice: StorageChoice) => {
    if (handedOver.current || !s.payload) return;
    handedOver.current = true;
    dispatch({ type: "storage", choice });
    onStartScan(s.payload, { persist: choice.kind === "remember", acknowledged: true });
  };

  // Remember: the bookmark (then the fingerprint and signer answer beside it) from the completed scan.
  // "locked" (Lock now during the scan) or "failed" keeps the sheet open to unlock or retry.
  const saveBookmark = async (): Promise<"ok" | "locked" | "failed"> => {
    if (!s.payload || !wallet.result || !wallet.descriptor || s.storage?.kind !== "remember") return "failed";
    return saveWalletBookmark({
      input: s.payload, type: "wallet", grade: wallet.result.grade, score: wallet.result.score,
      scriptType: wallet.descriptor.scriptType, network,
      ...(s.storage.name ? { label: s.storage.name } : {}),
      // A partial scan (or Persist cache off) saved no snapshot: no key to point at
      ...(wallet.saved && wallet.snapshotKey ? { snapshotKey: wallet.snapshotKey } : {}),
    });
  };
  const saved = (r: "ok" | "locked" | "failed") => {
    if (r !== "ok") bookmarking.current = false;
    // The bookmark exists: its fingerprint and signer answer go beside it, even after a dismissal
    if (r === "ok") commitConnectChoices(s, deviceById(s.deviceId), "remember");
    if (cancelled.current) return;
    if (r !== "ok") return setSaveProblem(r);
    finish();
  };
  // Dismissed while the write was in flight and then refused: no bookmark points at the snapshot, it goes
  const writeBookmark = () => {
    bookmarking.current = true;
    const drop = !wallet.savedBefore ? wallet.snapshotKey : null;
    void saveBookmark().then((r) => {
      if (r !== "ok" && cancelled.current && drop) void forgetWallet(drop);
      saved(r);
    });
  };
  const retrySave = () => { setSaveProblem(null); writeBookmark(); };

  // The end of the scan: complete writes the bookmark (remember) or primes memory (session), then
  // the sheet closes over the results. An error writes nothing and closes (the page shows it).
  useEffect(() => {
    if (s.step !== 6 || !s.storage || ended.current || cancelled.current) return;
    if (BUSY.includes(wallet.phase)) { scanRunning.current = true; return; }
    if (!scanRunning.current || (wallet.phase !== "complete" && wallet.phase !== "error")) return;
    ended.current = true;
    if (wallet.phase === "error" || !s.payload || !wallet.result || !wallet.descriptor) { finish(); return; }
    if (s.storage.kind === "session") { commitConnectChoices(s, deviceById(s.deviceId), "session"); finish(); return; }
    writeBookmark();
  });
  const canGoBack = s.step >= 2 && s.step <= 5;

  const iconBtn = "shrink-0 h-11 w-11 flex items-center justify-center rounded-full text-muted hover:text-foreground hover:bg-surface-inset cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none";

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-background/80 backdrop-blur-sm sm:p-4 native-safe-top"
      onClick={(e) => { if (e.target === e.currentTarget) close(); }}
    >
      <SheetPanel
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onDismiss={dismissed}
        closeRef={closeRef}
        header={
          <div className="px-5 sm:px-6 pt-1 sm:pt-4 pb-3">
            <div className="flex items-center gap-1 -mx-2">
              {canGoBack && (
                <button type="button" onClick={() => dispatch({ type: "back" })} aria-label={t("connect.back", { defaultValue: "Back" })} className={iconBtn}>
                  <ArrowLeft size={20} aria-hidden="true" />
                </button>
              )}
              <span className={`flex-1 font-mono text-[11px] text-muted ${canGoBack ? "" : "pl-2"}`}>
                {t("connect.stepOf", { n: s.step, total: TOTAL_STEPS, defaultValue: "Step {{n}} of {{total}}" })}
              </span>
              <button type="button" onClick={close} aria-label={t("common.close", { defaultValue: "Close" })} className={iconBtn}>
                <X size={20} aria-hidden="true" />
              </button>
            </div>
            <h2 id={titleId} className="text-[20px] font-semibold text-foreground text-balance">{title}</h2>
            {s.step === 1 && (
              <p className="mt-1 text-sm text-muted">{t("connect.subtitle", { defaultValue: "Watch-only: keys stay on the device." })}</p>
            )}
          </div>
        }
        className="glass w-full sm:max-w-[560px] max-h-[calc(100svh-24px)] flex flex-col rounded-t-2xl sm:rounded-2xl border border-card-border shadow-lg"
      >
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 sm:px-6 pb-5">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={s.step}
              initial={{ opacity: 0, x: 12 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -12 }}
              transition={{ duration: 0.18, ease: "easeOut" }}
            >
              {s.step === 6 ? (
                <div className="space-y-4">
                  <SyncStep wallet={wallet} chains={s.parsed?.singleChain === undefined ? 2 : 1} />
                  {saveProblem === "locked" && (
                    <>
                      <p role="alert" className="text-[13px] text-severity-high">
                        {t("connect.sync.locked", { defaultValue: "The wallet lock was locked during the scan. Unlock it to save this wallet." })}
                      </p>
                      <UnlockWalletsPrompt onUnlocked={retrySave} onCancel={close} />
                    </>
                  )}
                  {saveProblem === "failed" && (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p role="alert" className="text-[13px] text-severity-critical">
                        {t("walletLock.failed", { defaultValue: "The wallet lock could not be updated. Browser storage may be full." })}
                      </p>
                      <button type="button" onClick={retrySave}
                        className="min-h-[44px] px-4 rounded-lg border border-hairline-strong text-sm text-foreground hover:bg-surface-inset cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none">
                        {t("connect.sync.retry", { defaultValue: "Try again" })}
                      </button>
                    </div>
                  )}
                  {/* Not while the bookmark is written (complete, no problem); the unlock prompt has its own Cancel */}
                  {((wallet.phase !== "complete" && wallet.phase !== "error") || saveProblem === "failed") && (
                    <button type="button" onClick={cancelSync}
                      className="min-h-[44px] px-4 rounded-lg border border-hairline-strong text-sm text-foreground hover:bg-surface-inset cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none">
                      {t("common.cancel", { defaultValue: "Cancel" })}
                    </button>
                  )}
                </div>
              ) : s.step === 5 ? (
                <StorageStep onSubmit={storageChosen} />
              ) : s.step === 4 ? (
                <ConnectionStep onContinue={connectionOk} />
              ) : s.step === 3 ? (
                <ConfirmStep state={s} appNetwork={network} onConfirm={confirm} onBack={() => dispatch({ type: "back" })} />
              ) : s.step > 3 ? null : spec ? (
                <ImportStep
                  spec={spec}
                  method={s.method}
                  error={s.error}
                  onMethod={(via) => dispatch({ type: "method", via })}
                  onImported={imported}
                  onFileError={(error) => dispatch({ type: "fileError", error })}
                />
              ) : (
                <DeviceGrid onPick={(id) => dispatch({ type: "device", id })} />
              )}
            </motion.div>
          </AnimatePresence>
        </div>
      </SheetPanel>
    </div>
  );
}
