"use client";

import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useAnalysis } from "@/hooks/useAnalysis";
import { useWalletAnalysis, walletScanPersists } from "@/hooks/useWalletAnalysis";
import { isXpubOrDescriptor, parseAndDerive } from "@/lib/bitcoin/descriptor";
import { detectInputType, type ScanOptions } from "@/lib/analysis/detect-input";
import { useNetwork } from "@/context/NetworkContext";
import { useRecentScans } from "@/hooks/useRecentScans";
import { useBookmarks } from "@/hooks/useBookmarks";
import { useKeyboardNav } from "@/hooks/useKeyboardNav";
import { useHashRouting, walletHash } from "@/hooks/useHashRouting";
import { isXpubPrivacyAcked } from "@/components/wallet/XpubPrivacyWarning";
import { setHash } from "@/lib/hash-nav";
import { isLockOn, isPlaceholder } from "@/lib/backup/wallet-vault";
import { isUnlocked, resolvePlaceholder, savedWalletKey } from "@/hooks/walletVault";
import { payjoinHandoff, usePayjoinSessions } from "@/hooks/usePayjoinSessions";
import { formatPayjoinClaim } from "@/lib/view/payjoin-claim";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

/** How a wallet scan was started: the connect sheet, a pasted key or a `#xpub=` link. */
export type WalletScanSource = "connect" | "paste" | "link";
/** `persist: false` = session only (nothing written); `acknowledged`: the xpub warning was already handled. */
export interface WalletScanOptions { persist: boolean; acknowledged: boolean; source: WalletScanSource }

/** The open connect sheet: its device (null = the grid) and the hash to restore on close. */
export interface ConnectState { deviceId: string | null; returnHash: string }

type TranslationFn = (key: string, options?: Record<string, unknown>) => string;

/** Minimal shape needed by getAriaStatus (shared by ScoringResult and WalletAuditResult). */
interface GradeInfo { grade: string; score: number }

interface AriaStatusParams {
  walletActive: boolean;
  walletPhase: string;
  walletResult: GradeInfo | null;
  phase: string;
  result: GradeInfo | null;
  error: string | null;
  t: TranslationFn;
}

/** Pure function to compute aria-live status text for screen readers. */
export function getAriaStatus({ walletActive, walletPhase, walletResult, phase, result, error, t }: AriaStatusParams): string {
  if (walletActive && walletPhase !== "complete" && walletPhase !== "error") {
    return t("page.aria_scanning", { defaultValue: "Scanning. Please wait." });
  }
  if (walletActive && walletPhase === "complete" && walletResult) {
    return t("page.aria_complete", {
      grade: walletResult.grade,
      score: walletResult.score,
      defaultValue: `Scan complete. Grade ${walletResult.grade}, score ${walletResult.score} out of 100.`,
    });
  }
  if (phase === "fetching" || phase === "analyzing") {
    return t("page.aria_scanning", { defaultValue: "Scanning. Please wait." });
  }
  if (phase === "complete" && result) {
    return t("page.aria_complete", {
      grade: result.grade,
      score: result.score,
      defaultValue: `Scan complete. Grade ${result.grade}, score ${result.score} out of 100.`,
    });
  }
  if (phase === "error") {
    return t("page.aria_error", { error: error ?? "", defaultValue: `Analysis failed. ${error ?? ""}` });
  }
  return "";
}

/**
 * Scanner page controller for the home page:
 * analysis state, hash routing, submit/back handlers, recent scans,
 * bookmarks, document title, service worker, keyboard nav, xpub warning.
 */
export function useScanner() {
  const analysis = useAnalysis();
  const { phase, query, inputType, result, preSendResult, error, analyze, reset, localPayjoin, txData } = analysis;
  const { act: payjoinAct } = usePayjoinSessions();

  const wallet = useWalletAnalysis();
  const { t } = useTranslation();
  const recent = useRecentScans();
  const { addScan } = recent;
  const bookmarks = useBookmarks();
  const inputRef = useRef<HTMLInputElement>(null);
  const [pendingXpub, setPendingXpub] = useState<string | null>(null);
  /** How the scan waiting behind the xpub warning was started (kept for its confirm) */
  const pendingScanRef = useRef<Omit<WalletScanOptions, "acknowledged">>({ persist: true, source: "paste" });
  const askXpub = useCallback((input: string, opts: Omit<WalletScanOptions, "acknowledged">) => {
    pendingScanRef.current = { persist: opts.persist, source: opts.source };
    setPendingXpub(input);
  }, []);
  const askXpubFromLink = useCallback((input: string | null, persist = true) => {
    if (input === null) setPendingXpub(null);
    else askXpub(input, { persist, source: "link" });
  }, [askXpub]);
  /** A locked wallet's placeholder (bookmark or `#xpub=` hash) waiting for the wallet lock's password */
  const [pendingLocked, setPendingLocked] = useState<string | null>(null);
  /** A `#xpub=` placeholder whose key this device does not keep: nothing to scan */
  const [sessionWalletGone, setSessionWalletGone] = useState(false);
  const [connect, setConnectState] = useState<ConnectState | null>(null);
  // Read by closeConnect, so a second close from a stale closure sees the sheet already closed
  const connectRef = useRef<ConnectState | null>(null);
  /** The open sheet started a wallet scan: what it was opened over is gone (reset by the scan) */
  const connectScannedRef = useRef(false);
  const setConnect = useCallback((next: ConnectState | null) => {
    // #connect=a -> #connect=b while open: still return to where the sheet was opened from
    const value = next && connectRef.current ? { ...next, returnHash: connectRef.current.returnHash } : next;
    connectRef.current = value;
    if (!value) connectScannedRef.current = false;
    setConnectState(value);
  }, []);

  // Detect third-party API (not Umbrel and no custom API)
  const { network, customApiUrl, isUmbrel, config } = useNetwork();
  const isThirdPartyApi = !isUmbrel && !customApiUrl;

  // Hash routing (refs, hashchange listener, initial hash detection)
  const { pendingHash, dismissPendingHash, skipNextHashChangeRef } = useHashRouting(
    { analyze, walletAnalyze: wallet.analyze, reset, walletReset: wallet.reset, isThirdPartyApi, setPendingXpub: askXpubFromLink, setPendingLocked, setSessionWalletGone, setConnect },
  );

  // Back to the hash the sheet was opened over; a result shown there stays (no re-analysis).
  // After the sheet's scan was cancelled that result is gone: the hash is routed again
  // (a fresh load's "" resets, a #tx= is analyzed again).
  const closeConnect = useCallback(() => {
    const c = connectRef.current;
    if (!c) return;
    const same = window.location.hash.slice(1) === c.returnHash;
    if (c.returnHash && !connectScannedRef.current && !same) skipNextHashChangeRef.current = true;
    // The cancelled scan wrote the hash it was opened over (the same wallet's #xpub=): no change
    // to route, so route it here, or the page stays empty
    if (same && connectScannedRef.current) window.dispatchEvent(new HashChangeEvent("hashchange"));
    else setHash(c.returnHash, { replace: true });
    setConnect(null);
  }, [setConnect, skipNextHashChangeRef]);

  // Cancel in the sheet's first scan: the scan stops (nothing is written) and the sheet goes back
  // to step 5; the hash the scan wrote becomes `#connect=<device>` again, unrouted (no remount)
  const cancelConnectScan = useCallback((deviceId: string | null) => {
    if (!connectRef.current) return;
    wallet.reset();
    const next = deviceId ? `connect=${deviceId}` : "connect";
    if (window.location.hash.slice(1) !== next) skipNextHashChangeRef.current = true;
    setHash(next, { replace: true });
  }, [wallet, skipNextHashChangeRef]);

  // The sheet's first scan ended: it closes over the results, and the hash the scan wrote stays
  const finishConnect = useCallback(() => setConnect(null), [setConnect]);

  // Register service worker
  useEffect(() => {
    // Native apps ship their files: no offline cache layer (entity data updates go through the app)
    if (IS_NATIVE) return;
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    }
  }, []);

  // Dynamic page title
  useEffect(() => {
    if (phase === "complete" && result) {
      document.title = `${result.grade} (${result.score}/100) - am-i.exposed`;
    } else if (phase === "complete" && preSendResult && !result) {
      document.title = `${preSendResult.riskLevel} ${t("page.title_risk", { defaultValue: "Risk" })} - am-i.exposed`;
    } else if (phase === "fetching" || phase === "analyzing") {
      document.title = `${t("page.title_scanning", { defaultValue: "Scanning" })}... - am-i.exposed`;
    } else {
      document.title = `am-i.exposed - ${t("page.title_default", { defaultValue: "Bitcoin Privacy Scanner" })}`;
    }
  }, [phase, result, preSendResult, t]);

  // Save completed scan to recent history
  useEffect(() => {
    // Local PSBT/raw tx scans are never added to history
    if (phase === "complete" && query && inputType && result && inputType !== "psbt" && inputType !== "rawtx") {
      addScan({
        input: query,
        type: inputType === "txid" ? "txid" : "address",
        grade: result.grade,
        score: result.score,
      });
    }
  }, [phase, query, inputType, result, addScan]);

  // Keyboard navigation
  useKeyboardNav({
    onBack: () => {
      if (phase !== "idle") { setHash(""); reset(); }
    },
    onFocusSearch: () => {
      if (phase === "idle") inputRef.current?.focus();
    },
  });

  /**
   * Start a wallet scan. The xpub warning is skipped when the caller already informed the user
   * (`acknowledged`: the connect sheet's connection step, or a handled warning); it never sets the
   * session-wide ack, so a later paste still warns. `source` is not read yet.
   */
  const startWalletScan = useCallback((input: string, opts: WalletScanOptions) => {
    if (!opts.acknowledged && isThirdPartyApi && !isXpubPrivacyAcked()) { askXpub(input, opts); return; }
    // A wallet key never goes into the URL (history, session restore, a shared link): its placeholder does.
    // A session-only scan says so in the hash: Back re-scans it without saving
    const newHash = walletHash(input, !opts.persist);
    if (connectRef.current) connectScannedRef.current = true;
    setSessionWalletGone(false);
    const oldHash = window.location.hash.slice(1);
    if (oldHash !== newHash) skipNextHashChangeRef.current = true;
    setHash(newHash);
    reset();
    // Fire-and-forget: the callee catches its own errors.
    void wallet.analyze(input, undefined, undefined, { persist: opts.persist });
  }, [isThirdPartyApi, reset, wallet, skipNextHashChangeRef, askXpub]);

  // Call sites run after the warning was handled (its confirm sets the session ack only with "don't show again")
  const startXpubScan = useCallback(
    (input: string) => startWalletScan(input, { persist: true, acknowledged: true, source: "paste" }),
    [startWalletScan],
  );

  const handleXpubConfirm = useCallback(() => {
    if (pendingXpub) { startWalletScan(pendingXpub, { ...pendingScanRef.current, acknowledged: true }); setPendingXpub(null); }
  }, [pendingXpub, startWalletScan]);

  const handleXpubCancel = useCallback(() => {
    setPendingXpub(null);
    // A cancelled #xpub= deep link would otherwise prompt again on reload.
    if (window.location.hash.startsWith("#xpub=")) setHash("", { replace: true });
  }, []);

  const handleSubmit = useCallback((submitted: string, opts?: ScanOptions) => {
    // A placeholder is never scanned or sent: its key comes from the vault, after the password if needed
    let input = submitted;
    if (isPlaceholder(submitted)) {
      const key = resolvePlaceholder(submitted);
      if (!key) {
        if (isLockOn() && !isUnlocked()) setPendingLocked(submitted);
        else setSessionWalletGone(true);
        return;
      }
      // A wallet only this tab knows saves only if this tab saved it
      if (!savedWalletKey(submitted)) { startWalletScan(key, { persist: walletScanPersists(key) === true, acknowledged: true, source: "paste" }); return; }
      input = key;
    }
    if (isXpubOrDescriptor(input)) {
      if (isThirdPartyApi && !isXpubPrivacyAcked()) { askXpub(input, { persist: true, source: "paste" }); return; }
      startXpubScan(input);
      return;
    }
    // Fire-and-forget: the callee catches its own errors.
    // PSBT / raw tx: analyzed in memory, never put in the URL hash
    const kind = detectInputType(input, network);
    if (kind === "psbt" || kind === "rawtx") { wallet.reset(); void analyze(input, opts?.payjoin ? { payjoin: opts.payjoin } : undefined); return; }
    const prefix = input.length === 64 ? "tx" : "addr";
    let newHash = `${prefix}=${encodeURIComponent(input)}`;
    // The claim is kept readable (1:sr:rs), anything else stays safe
    if (prefix === "tx" && opts?.pj) newHash += `&pj=${encodeURIComponent(opts.pj).replace(/%3A/gi, ":")}`;
    const oldHash = window.location.hash.slice(1);
    setHash(newHash);
    // Fire-and-forget: the callee catches its own errors.
    if (oldHash === newHash) { wallet.reset(); void analyze(input); }
  }, [analyze, isThirdPartyApi, network, startXpubScan, startWalletScan, wallet, askXpub]);

  const handleLockedUnlocked = useCallback(() => {
    const key = pendingLocked && resolvePlaceholder(pendingLocked);
    setPendingLocked(null);
    if (key) handleSubmit(key);
    // Unlocked, and still no wallet behind it: its key is not kept on this device
    else if (pendingLocked) setSessionWalletGone(true);
  }, [pendingLocked, handleSubmit]);

  const handleLockedCancel = useCallback(() => {
    setPendingLocked(null);
    if (window.location.hash.startsWith("#xpub=")) setHash("", { replace: true });
  }, []);

  const handleBack = useCallback(() => {
    setHash("");
    reset();
    wallet.reset();
  }, [reset, wallet]);

  const handleBroadcastSuccess = useCallback((txid: string) => { void (async () => {
    // The session records what was sent (confirming) before the scan takes over;
    // if this write fails, its chain watch finds the spend
    if (localPayjoin) await payjoinAct(localPayjoin.sessionId, { t: "broadcast", txid }).catch(() => {});
    // The local tx is dropped with the state reset; from here it is a normal scan.
    // The Payjoin keeps its claim in the hash; the original is a normal payment and gets none.
    const pj = localPayjoin?.sent === "payjoin" && txid === txData?.txid ? `&pj=${formatPayjoinClaim(localPayjoin.claim)}` : "";
    const newHash = `tx=${txid}${pj}`;
    if (window.location.hash.slice(1) !== newHash) skipNextHashChangeRef.current = true;
    setHash(newHash);
    wallet.reset();
    void analyze(txid, { awaitIndexing: true });
  })(); }, [analyze, wallet, skipNextHashChangeRef, localPayjoin, txData, payjoinAct]);

  // A payment from the app-wide Payjoin dialog (opened from the header pill)
  useEffect(() => {
    const take = () => { const h = payjoinHandoff.take(); if (h) handleSubmit(h.payload, h.opts); };
    take();
    return payjoinHandoff.subscribe(take);
  }, [handleSubmit]);

  const walletActive = wallet.phase !== "idle";

  if (pendingHash && (phase !== "idle" || walletActive)) {
    dismissPendingHash();
  }

  const xpubAddressCount = useMemo(() => {
    if (!pendingXpub) return 40;
    try {
      const d = parseAndDerive(pendingXpub, 20);
      return d.receiveAddresses.length + d.changeAddresses.length;
    }
    catch { return 40; }
  }, [pendingXpub]);

  const ariaStatus = getAriaStatus({
    walletActive, walletPhase: wallet.phase, walletResult: wallet.result,
    phase, result, error, t: t as TranslationFn,
  });

  // Only needed (and only computed) while the xpub privacy warning is shown.
  const apiEndpoint = pendingXpub ? config.mempoolBaseUrl.replace(/^https?:\/\//, "").replace(/\/api\/?$/, "") : "";

  return {
    analysis,
    wallet,
    walletActive,
    recent,
    bookmarks,
    inputRef,
    pendingHash,
    pendingXpub,
    pendingLocked,
    sessionWalletGone,
    connect,
    closeConnect,
    finishConnect,
    cancelConnectScan,
    startWalletScan,
    xpubAddressCount,
    apiEndpoint,
    isThirdPartyApi,
    isLocalApi: isUmbrel || !!customApiUrl,
    ariaStatus,
    handleSubmit,
    handleBack,
    handleBroadcastSuccess,
    handleXpubConfirm,
    handleXpubCancel,
    handleLockedUnlocked,
    handleLockedCancel,
  };
}
