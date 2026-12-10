"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { isXpubPrivacyAcked } from "@/components/wallet/XpubPrivacyWarning";
import { useNetwork } from "@/context/NetworkContext";
import { isLockOn, isPlaceholder } from "@/lib/backup/wallet-vault";
import { lockedPlaceholder, resolvePlaceholder } from "@/hooks/walletVault";
import { activeWalletQuery, walletScanPersists } from "@/hooks/useWalletAnalysis";
import { setHash } from "@/lib/hash-nav";

const subscribeNoop = () => () => {};

/**
 * Whether a `#xpub=` scan saves. As this tab last scanned the key; else (a
 * reload, a link) not for a session-only hash (`&session=1`), and not for a raw
 * key while the wallet lock is on (a saved wallet's link carries its placeholder).
 */
export function linkPersists(key: string, params: URLSearchParams, viaPlaceholder: boolean): boolean {
  return !params.has("session") && (walletScanPersists(key) ?? (viaPlaceholder || !isLockOn()));
}

interface HashRoutingCallbacks {
  analyze: (input: string) => Promise<void>;
  walletAnalyze: (input: string, scriptTypeOverride?: undefined, gapLimitOverride?: undefined, opts?: { persist?: boolean }) => Promise<void>;
  reset: () => void;
  walletReset: () => void;
  isThirdPartyApi: boolean;
  /** The xpub warning for a `#xpub=` key; `persist` is how its scan saves once confirmed */
  setPendingXpub: (xpub: string | null, persist?: boolean) => void;
  /** A locked wallet's placeholder in the hash, waiting for the wallet lock's password */
  setPendingLocked: (placeholder: string | null) => void;
  /** `#connect[=<deviceId>]` opens the connect sheet; any other hash change closes it. `returnHash` is the hash before it ("" on a fresh load). */
  setConnect: (c: { deviceId: string | null; returnHash: string } | null) => void;
}

interface HashRoutingResult {
  /** True when the initial URL had a hash that hasn't been processed yet. */
  pendingHash: boolean;
  /** Dismiss the pending-hash indicator (e.g. once analysis starts). */
  dismissPendingHash: () => void;
  /** Ref used to skip the next hashchange event (set before programmatic hash changes). */
  skipNextHashChangeRef: React.MutableRefObject<boolean>;
}

/**
 * Encapsulates all hash-routing logic: initial hash detection,
 * hashchange listener, API-status gating, and programmatic skip flag.
 */
export function useHashRouting(callbacks: HashRoutingCallbacks): HashRoutingResult {
  // Keep latest function refs for hashchange listener (avoids stale closures)
  const analyzeRef = useRef(callbacks.analyze);
  const walletAnalyzeRef = useRef(callbacks.walletAnalyze);
  const resetRef = useRef(callbacks.reset);
  const walletResetRef = useRef(callbacks.walletReset);
  const isThirdPartyRef = useRef(callbacks.isThirdPartyApi);
  const setPendingXpubRef = useRef(callbacks.setPendingXpub);
  const setPendingLockedRef = useRef(callbacks.setPendingLocked);
  const setConnectRef = useRef(callbacks.setConnect);

  useEffect(() => {
    analyzeRef.current = callbacks.analyze;
    walletAnalyzeRef.current = callbacks.walletAnalyze;
    resetRef.current = callbacks.reset;
    walletResetRef.current = callbacks.walletReset;
    isThirdPartyRef.current = callbacks.isThirdPartyApi;
    setPendingXpubRef.current = callbacks.setPendingXpub;
    setPendingLockedRef.current = callbacks.setPendingLocked;
    setConnectRef.current = callbacks.setConnect;
  });

  // Wait for both the local API probe and Tor detection to settle before
  // processing the initial hash URL. Otherwise the first scan goes to
  // mempool.space on Umbrel, or to clearnet instead of the onion on Tor.
  const { apiReady } = useNetwork();
  const initialHashProcessedRef = useRef(false);
  /** Skip the next hashchange handler (set when startXpubScan changes the hash programmatically). */
  const skipNextHashChangeRef = useRef(false);
  /** The hash the open connect sheet returns to (the first one when #connect is nested), null when closed */
  const connectReturnRef = useRef<string | null>(null);

  // Detect if initial URL has a hash so we can suppress the landing flash.
  // useSyncExternalStore reads the hash synchronously on the client (preventing
  // a flash) while returning false during SSR to avoid hydration mismatch.
  const hasInitialHash = useSyncExternalStore(
    subscribeNoop,
    () => {
      const hash = window.location.hash.slice(1);
      if (!hash) return false;
      const params = new URLSearchParams(hash);
      return !!(params.get("tx") ?? params.get("addr") ?? params.get("check") ?? params.get("xpub"));
    },
    () => false,
  );
  const [pendingHashDismissed, setPendingHashDismissed] = useState(false);
  const pendingHash = hasInitialHash && !pendingHashDismissed;

  useEffect(() => {
    function handleHash(e?: HashChangeEvent) {
      // Skip when hash was changed programmatically by startXpubScan
      if (skipNextHashChangeRef.current) {
        skipNextHashChangeRef.current = false;
        connectReturnRef.current = null;
        setPendingHashDismissed(true);
        return;
      }

      const hash = window.location.hash.slice(1);
      const params = new URLSearchParams(hash);
      // The connect sheet opens over whatever is shown: no reset, no scan
      if (params.has("connect")) {
        const returnHash = e?.oldURL ? new URL(e.oldURL).hash.slice(1) : "";
        connectReturnRef.current ??= returnHash;
        setConnectRef.current({ deviceId: params.get("connect") || null, returnHash });
        return;
      }
      setConnectRef.current(null);
      // Back from the sheet to what it was opened over: still shown, nothing to reset or scan again
      const returned = connectReturnRef.current === hash;
      connectReturnRef.current = null;
      if (returned) return;
      if (!hash) {
        setPendingHashDismissed(true);
        resetRef.current();
        walletResetRef.current();
        return;
      }

      const txid = params.get("tx");
      const addr = params.get("addr");
      const check = params.get("check");
      let xpub = params.get("xpub");

      // Handle xpub/descriptor via wallet analysis flow
      if (xpub) {
        initialHashProcessedRef.current = true;
        // A locked bookmark's placeholder: its key from the vault, after the password while locked
        const viaPlaceholder = isPlaceholder(xpub);
        if (viaPlaceholder) {
          const key = resolvePlaceholder(xpub);
          if (!key) {
            setPendingLockedRef.current(xpub);
            setPendingHashDismissed(true);
            return;
          }
          xpub = key;
        }
        // Already running or shown (back from another page): reattach, no restart, no second warning
        if (activeWalletQuery() === xpub) {
          setPendingHashDismissed(true);
          return;
        }
        // Guard: show privacy warning if using a third-party API
        const persist = linkPersists(xpub, params, viaPlaceholder);
        if (isThirdPartyRef.current && !isXpubPrivacyAcked()) {
          setPendingXpubRef.current(xpub, persist);
          setPendingHashDismissed(true);
          return;
        }
        resetRef.current();
        // Fire-and-forget: the callee catches its own errors.
        void walletAnalyzeRef.current(xpub, undefined, undefined, { persist });
        return;
      }

      // #check=X is treated as #addr=X (unified flow)
      const input = txid ?? addr ?? check;
      if (input) {
        // Mark as processed so the apiReady settle doesn't re-trigger
        initialHashProcessedRef.current = true;
        walletResetRef.current();
        // Fire-and-forget: the callee catches its own errors.
        void analyzeRef.current(input);
      }
    }

    // Always listen for hash changes (user-initiated navigation)
    window.addEventListener("hashchange", handleHash);

    // Only process initial hash after API status settles
    if (apiReady && !initialHashProcessedRef.current) {
      initialHashProcessedRef.current = true;
      // Back on Scan with a wallet scan still running (or done) from before: show it again
      const running = activeWalletQuery();
      if (!window.location.hash && running) {
        setHash(`xpub=${encodeURIComponent(lockedPlaceholder(running) ?? running)}${walletScanPersists(running) === false ? "&session=1" : ""}`, { replace: true });
      }
      else handleHash();
    }

    return () => window.removeEventListener("hashchange", handleHash);
  }, [apiReady]);

  const dismissPendingHash = () => setPendingHashDismissed(true);

  return { pendingHash, dismissPendingHash, skipNextHashChangeRef };
}
