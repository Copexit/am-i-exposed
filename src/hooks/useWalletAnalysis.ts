"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useNetwork } from "@/context/NetworkContext";
import { isBackendChainPending } from "@/lib/api/backend-network";
import { createApiClient, isLocalApi } from "@/lib/api/client";
import { getAnalysisSettings } from "@/hooks/useAnalysisSettings";
import { DEFAULT_ANALYSIS_SETTINGS } from "@/lib/analysis/settings";
import {
  parseXpub,
  accountPathOf,
  deriveOneAddress,
  isDescriptor,
  type DescriptorParseResult,
  type ParsedXpub,
  type ScriptType,
} from "@/lib/bitcoin/descriptor";
import type { WalletAuditResult, WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { UtxoTraceResult } from "@/lib/wallet/scan";
import { mapApiErrorMessage } from "@/lib/api/error-message";
import { loadEngine } from "@/lib/analysis/load-engine";
import { detectAddressNetwork } from "@/lib/api/detect-network";
import { NETWORK_CONFIG, type BitcoinNetwork } from "@/lib/bitcoin/networks";
import type { Bip329Record } from "@/lib/wallet/bip329";
import {
  walletKey, loadSnapshot, saveSnapshot, forgetWallet, fullRescanReason, lastUsedIndex, savedEpoch, onSavedWalletsChanged,
  SavedWalletError, SNAPSHOT_VERSION, type WalletSnapshot,
} from "@/lib/wallet/saved-wallets";
import { PAYJOIN_USED_KEY, storage } from "@/lib/platform";
import { snapshotDek } from "@/hooks/walletVault";

export type { UtxoTraceResult } from "@/lib/wallet/scan";

// ---------- Types ----------

type WalletPhase =
  | "idle"
  | "deriving"
  | "fetching"
  | "tracing"
  | "analyzing"
  | "complete"
  | "error";

interface WalletAnalysisState {
  phase: WalletPhase;
  /** Original xpub/descriptor input */
  query: string | null;
  /** Parsed descriptor result (addresses, script type, network) */
  descriptor: DescriptorParseResult | null;
  /** Wallet audit result */
  result: WalletAuditResult | null;
  /** Per-address info (for detail views) */
  addressInfos: WalletAddressInfo[];
  /** Addresses whose data could not be fetched (partial scan when non-empty) */
  failedAddresses: string[];
  /** Pre-fetched UTXO trace data for graph visualization */
  utxoTraces: Map<string, UtxoTraceResult> | null;
  /** Progress: addresses fetched so far / total (0 = unknown) */
  progress: { fetched: number; total: number };
  /** Tracing progress */
  traceProgress: { traced: number; total: number } | null;
  /** Error message */
  error: string | null;
  /** Duration in ms */
  durationMs: number | null;
  /** Set when the key belongs to another network and the scan switched to it */
  autoSwitchedNetwork: BitcoinNetwork | null;
  /** The address type of a bare xpub/tpub was guessed from on-chain history */
  scriptTypeDetected: boolean;
  /** Consecutive unused addresses the scan stopped after */
  gapLimit: number | null;
  /** BIP329 labels (saved with the wallet when it is saved) */
  labels: Bip329Record[];
  /** Set while the results come from (or were written to) a saved snapshot */
  saved: SavedStatus | null;
  /** Hashed id of this wallet's saved scan (set whether or not one exists) */
  snapshotKey: string | null;
  /** A saved scan of this wallet existed when this scan started (its snapshot and labels are not this scan's to drop) */
  savedBefore: boolean;
  /** The scan could not be saved on this device */
  saveError: { code: SavedWalletError["code"]; size: number } | null;
}

export interface SavedStatus {
  /** When the shown data was last fetched (ms) */
  scannedAt: number;
  /** saved: fresh full scan stored; refreshing: saved scan shown, quick refresh running */
  status: "saved" | "refreshing" | "upToDate" | "updated" | "failed";
  newTxs: number;
  /** Saved coins checked against the backend (phase 2 runs while `running`) */
  coins?: CoinsStatus;
}

export interface CoinsStatus { verified: number; total: number; running: boolean }

/** Wallet software's usual gap limit; used on self-hosted backends, which have no throttle. */
export const STANDARD_GAP_LIMIT = 20;
/** Gap limits offered for a rescan (only those above the limit used are shown). */
export const RESCAN_GAP_LIMITS = [20, 100, 300, 1000] as const;

const INITIAL_STATE: WalletAnalysisState = {
  phase: "idle",
  query: null,
  descriptor: null,
  result: null,
  addressInfos: [],
  failedAddresses: [],
  utxoTraces: null,
  progress: { fetched: 0, total: 0 },
  traceProgress: null,
  error: null,
  durationMs: null,
  autoSwitchedNetwork: null,
  scriptTypeDetected: false,
  gapLimit: null,
  labels: [],
  saved: null,
  snapshotKey: null,
  savedBefore: false,
  saveError: null,
};

/** Chain tip height, uncached and best-effort. */
export async function fetchTipHeight(baseUrl: string, signal: AbortSignal): Promise<number | null> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/blocks/tip/height`, { signal, headers: { Accept: "text/plain" } });
    const n = res.ok ? parseInt((await res.text()).trim(), 10) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function descriptorOf(parsed: ParsedXpub, infos: WalletAddressInfo[]): DescriptorParseResult {
  return {
    scriptType: parsed.scriptType,
    network: parsed.network,
    receiveAddresses: infos.filter(i => !i.derived.isChange).map(i => i.derived),
    changeAddresses: infos.filter(i => i.derived.isChange).map(i => i.derived),
    xpub: parsed.xpub,
    accountPath: accountPathOf(parsed),
  };
}

const toSaveError = (e: unknown) => e instanceof SavedWalletError ? { code: e.code, size: e.size } : null;

// ---------- Scan state (module scope) ----------
// The scan outlives the Scan page: switching to Graph or Observatory while a wallet
// scan runs (minutes over Tor) must not stop it or lose its progress.

let walletState: WalletAnalysisState = INITIAL_STATE;
const walletListeners = new Set<() => void>();
const subscribeWallet = (l: () => void) => { walletListeners.add(l); return () => { walletListeners.delete(l); }; };
const getWalletState = () => walletState;
const getInitialWalletState = () => INITIAL_STATE;
function setState(next: WalletAnalysisState | ((prev: WalletAnalysisState) => WalletAnalysisState)): void {
  walletState = typeof next === "function" ? next(walletState) : next;
  for (const l of walletListeners) l();
}
const abortRef: { current: AbortController | null } = { current: null };
/** The saved snapshot behind the shown results (labels are written through it) */
const savedRef: { current: { key: string; xpub: string; backend: string; snap: WalletSnapshot; epoch: string; persist: boolean } | null } = { current: null };

/** Whether each wallet query scanned in this tab saves (false: session only). Module memory: a reload forgets it. */
const scanPersists = new Map<string, boolean>();

/** How this tab last scanned `query`: true saved, false session only, undefined not scanned here. */
export const walletScanPersists = (query: string): boolean | undefined => scanPersists.get(query);

/** The wallet query whose scan is running or shown, so a returning Scan page reattaches to it. */
export function activeWalletQuery(): string | null {
  return walletState.phase === "idle" || walletState.phase === "error" ? null : walletState.query;
}

/** Tests: back to a clean slate. */
export function resetWalletStoreForTests(): void {
  abortRef.current?.abort();
  abortRef.current = null;
  savedRef.current = null;
  walletState = INITIAL_STATE;
  scanPersists.clear();
}

// ---------- Hook ----------

export function useWalletAnalysis() {
  const state = useSyncExternalStore(subscribeWallet, getWalletState, getInitialWalletState);
  const { t } = useTranslation();
  const { network, setNetwork, config, configFor, customApiUrl, isUmbrel, isCustomApi, networkUnverified } = useNetwork();

  const analyze = useCallback(
    /** `persist: false` (session only): no snapshot and no response cache is written. Unset: as this tab last scanned the query (a rescan stays session only). */
    async (input: string, scriptTypeOverride?: ScriptType, gapLimitOverride?: number, { fullRescan = false, persist = scanPersists.get(input) ?? true }: { fullRescan?: boolean; persist?: boolean } = {}) => {
      scanPersists.set(input, persist);
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const startTime = Date.now();
      savedRef.current = null;

      setState({
        ...INITIAL_STATE,
        phase: "deriving",
        query: input,
      });

      try {
        // Step 1: Parse xpub/descriptor (no address derivation yet)
        let parsed = parseXpub(input, scriptTypeOverride);

        const engine = await loadEngine();
        if (controller.signal.aborted) return;

        // A bare xpub/tpub (the "legacy" prefix) can be any address type
        const bareKey = !scriptTypeOverride && !isDescriptor(input) && parsed.scriptType === "p2pkh";

        /** A saved scan of this wallet on a backend (a bare key: under the type it was saved as). */
        const findSaved = async (base: string) => {
          for (const scriptType of bareKey ? engine.BARE_KEY_TYPES : [parsed.scriptType]) {
            const k = walletKey({ ...parsed, scriptType }, base);
            const found = await loadSnapshot(k, parsed.xpub, snapshotDek());
            if (found) return { snap: found, key: k, scriptType };
          }
          return null;
        };

        // A key for another network (tpub on mainnet, xpub on signet): on public
        // mempool.space scan where its addresses live, like a single address does.
        // A self-hosted or custom backend cannot answer for another network.
        let cfg = config;
        let switchedTo: BitcoinNetwork | null = null;
        let found: Awaited<ReturnType<typeof findSaved>> = null;
        if ((parsed.network === "mainnet") !== (network === "mainnet")) {
          let detected: BitcoinNetwork | null = null;
          if (!isUmbrel && !customApiUrl) {
            // A saved scan already says where it lives: no detection requests
            for (const n of Object.keys(NETWORK_CONFIG) as BitcoinNetwork[]) {
              if ((n === "mainnet") !== (parsed.network === "mainnet")) continue;
              found = await findSaved(configFor(n).mempoolBaseUrl);
              if (found) { detected = n; break; }
            }
            if (!detected) {
              const first = deriveOneAddress(parsed, parsed.singleChain === 1 ? 1 : 0, 0).address;
              detected = await detectAddressNetwork(first, network, controller.signal, (n) => configFor(n).mempoolBaseUrl);
            }
          }
          if (controller.signal.aborted) return;
          if (!detected) {
            const vars = { keyNetwork: parsed.network === "mainnet" ? "Mainnet" : "Testnet/Signet", network: NETWORK_CONFIG[network].label };
            throw new Error(networkUnverified
              ? t("errors.walletWrongNetworkUnverified", {
                ...vars,
                defaultValue: "This key belongs to {{keyNetwork}}, but the connected backend's network could not be verified and is assumed to be {{network}}. Its addresses cannot be looked up there.",
              })
              : t("errors.walletWrongNetwork", {
                ...vars,
                defaultValue: "This key belongs to {{keyNetwork}}, but the connected backend serves {{network}}. Its addresses cannot be looked up there.",
              }));
          }
          cfg = configFor(detected);
          switchedTo = detected;
          setNetwork(detected);
        }

        // Session only, or wallet lock on (responses would sit unsealed in the cache): no response cache
        // createApiClient skips the response cache while the wallet lock is on, asked per request
        const api = createApiClient(cfg, controller.signal, { fresh: !persist });
        const backend = cfg.mempoolBaseUrl;
        found ??= await findSaved(backend);
        if (controller.signal.aborted) return;
        const snap: WalletSnapshot | null = found?.snap ?? null;
        let key = found?.key ?? "";
        if (found) parsed = { ...parsed, scriptType: found.scriptType };

        if (bareKey && !snap) {
          parsed = { ...parsed, scriptType: await engine.detectScriptType(parsed, api) };
          if (controller.signal.aborted) return;
        }

        key ||= walletKey(parsed, backend);
        // A forget or clear from now on (this tab or another) stops every save of this scan
        // Started while the backend's chain is being re-asked: the key's network
        // prefix may be wrong, so this scan is never saved (an epoch that never matches)
        const epoch = isBackendChainPending(backend) ? "unverified" : savedEpoch(key);

        setState(prev => ({
          ...prev,
          phase: "fetching",
          descriptor: {
            scriptType: parsed.scriptType,
            network: parsed.network,
            receiveAddresses: [],
            changeAddresses: [],
            xpub: parsed.xpub,
            accountPath: accountPathOf(parsed),
          },
          progress: { fetched: 0, total: 0 },
          snapshotKey: key,
          savedBefore: found !== null,
          autoSwitchedNetwork: switchedTo,
          scriptTypeDetected: bareKey,
        }));

        const {
          scanChain, walletChains, collectWalletTxs, traceWalletTxs, UTXO_TRACE_DEPTH, auditWallet, buildTraceBarrier, quickRefresh, verifyCoins, extendFrontier, newTxids, refreshPacer,
        } = engine;

        // Step 2: Incrementally derive + fetch addresses.
        const localApi = isLocalApi(cfg.mempoolBaseUrl);
        const { walletGapLimit: savedGap, minSats } = getAnalysisSettings();
        // The low default keeps hosted scans short (throttled); a self-hosted backend scans like a wallet
        const baseGap = localApi && savedGap === DEFAULT_ANALYSIS_SETTINGS.walletGapLimit ? STANDARD_GAP_LIMIT : savedGap;
        // Addresses handed to Payjoin receive sessions and still unused: walk far enough to find a payment to any.
        // Payjoin code and records load only on a device that ever created a session (usePayjoinSessions).
        const payjoinUsed = (() => { try { return storage.getItem(PAYJOIN_USED_KEY) === "1"; } catch { return false; } })();
        const payjoinGap = !payjoinUsed ? 0 : await (async () => {
          const [{ payjoinStore }, { scanGapFor, unusedGivenRun }, { walletId, walletKey: keyOf }] = await Promise.all([
            import("@/lib/payjoin/store"), import("@/lib/payjoin/receive/address"), import("@/lib/wallet/psbt-builder"),
          ]);
          const run = unusedGivenRun(snap?.infos ?? [], await payjoinStore().givenOut(walletId(keyOf(input, parsed.scriptType))));
          return run > 0 ? scanGapFor(run) : 0;
        })().catch(() => 0);
        if (controller.signal.aborted) return;
        const settingGap = Math.max(baseGap, payjoinGap);
        const traceOpts = () => {
          const settings = getAnalysisSettings();
          return {
            depth: Math.min(UTXO_TRACE_DEPTH, settings.maxDepth),
            minSats,
            // Hosted APIs: one trace at a time to stay under the rate limit
            concurrency: localApi ? 3 : 1,
            barrier: buildTraceBarrier(settings),
            // Graph pre-expansion only: a slow backend (public API, Electrum over Tor) took 20+ min here
            budgetMs: 120_000,
          };
        };

        // Saved scan, recent enough and walked at least as deep as asked: show it, then quick-refresh
        if (snap && !fullRescan && gapLimitOverride === undefined && fullRescanReason(snap, settingGap) === null) {
          const base = snap;
          const savedTraces = new Map(base.traces);
          savedRef.current = { key, xpub: parsed.xpub, backend, snap: base, epoch, persist };
          setState(prev => ({
            ...prev,
            phase: "complete",
            descriptor: descriptorOf(parsed, base.infos),
            result: auditWallet(base.infos),
            addressInfos: base.infos,
            utxoTraces: savedTraces.size > 0 ? savedTraces : null,
            gapLimit: base.gapLimit,
            labels: base.labels,
            saved: { scannedAt: base.scannedAt, status: "refreshing", newTxs: 0 },
          }));
          const fresh = createApiClient(cfg, controller.signal, { fresh: true });
          const pace = refreshPacer(localApi, controller.signal);
          let traces = savedTraces;
          /** Show and save merged data; graph traces only for new wallet txs. */
          const commit = async (infos: WalletAddressInfo[], tipHeight: number | null, coins: CoinsStatus) => {
            const wanted = collectWalletTxs(infos);
            const toTrace = new Map([...wanted].filter(([txid]) => !traces.has(txid)));
            const traced = toTrace.size > 0
              ? await traceWalletTxs(toTrace, api, controller.signal, traceOpts(), () => {})
              : new Map<string, UtxoTraceResult>();
            if (controller.signal.aborted) return;
            traces = new Map([...wanted.keys()].flatMap(txid => {
              const tr = traced.get(txid) ?? traces.get(txid);
              return tr ? [[txid, tr] as const] : [];
            }));
            const ctx = savedRef.current;
            const added = newTxids(base.infos, infos).length;
            const next: WalletSnapshot = {
              ...base, scannedAt: Date.now(), tipHeight, lastUsed: lastUsedIndex(infos),
              infos, traces: [...traces], labels: ctx?.snap.labels ?? base.labels,
            };
            setState(prev => ({
              ...prev,
              descriptor: descriptorOf(parsed, infos),
              result: auditWallet(infos),
              addressInfos: infos,
              utxoTraces: traces.size > 0 ? traces : null,
              durationMs: Date.now() - startTime,
              // A forgotten wallet stays forgotten
              saved: ctx ? { scannedAt: next.scannedAt, status: added > 0 ? "updated" : "upToDate", newTxs: added, coins } : null,
            }));
            if (ctx?.key === key) {
              ctx.snap = next;
              if (!persist) return;
              const saveError = await saveSnapshot(key, parsed.xpub, backend, next, epoch, snapshotDek()).then(() => null, toSaveError);
              // Reset during the write: nothing of this scan comes back
              if (controller.signal.aborted) return;
              if (saveError) setState(prev => ({ ...prev, saveError }));
            }
          };
          let coins: CoinsStatus | undefined;
          try {
            // Phase 1: tip, frontier, unconfirmed txs (blocking, a few dozen requests)
            const r = await quickRefresh(base, parsed, walletChains(parsed), fresh,
              () => fetchTipHeight(backend, controller.signal), { signal: controller.signal, local: localApi, pace });
            if (controller.signal.aborted) return;
            const total = r.coins;
            const first = total - r.pending.length;
            const more = r.pending.length > 0 || r.frontier.length > 0;
            coins = { verified: first, total, running: more };
            await commit(r.infos, r.tipHeight, coins);
            if (controller.signal.aborted || !more) return;

            // Phase 2: the other saved coins, in the background; results update as spends turn up
            const verified = await verifyCoins(r.infos, r.pending, fresh, { signal: controller.signal, local: localApi, pace }, (done, infos) => {
              if (controller.signal.aborted) return;
              coins = { verified: first + done, total, running: true };
              const c = coins;
              setState(prev => ({
                ...prev,
                ...(infos ? { descriptor: descriptorOf(parsed, infos), result: auditWallet(infos), addressInfos: infos } : {}),
                saved: prev.saved && { ...prev.saved, coins: c },
              }));
            });
            if (controller.signal.aborted) return;
            // New activity on a chain: walk on to the saved gap limit past it, as the full scan would
            const infos = r.frontier.length > 0
              ? await extendFrontier(verified, parsed, r.frontier, base.gapLimit, fresh, { signal: controller.signal, local: localApi, pace })
              : verified;
            if (controller.signal.aborted) return;
            await commit(infos, r.tipHeight, { verified: total, total, running: false });
          } catch {
            if (controller.signal.aborted) return;
            const c = coins && { ...coins, running: false };
            // Phase 1 failed: the saved scan stays. Phase 2 failed: phase 1 results stay, coins partly verified
            setState(prev => ({ ...prev, saved: prev.saved && (c ? { ...prev.saved, coins: c } : { ...prev.saved, status: "failed" }) }));
          }
          return;
        }

        // A full rescan never walks less deep than the saved scan did
        const walletGapLimit = gapLimitOverride
          ?? Math.max(settingGap, snap?.v === SNAPSHOT_VERSION ? snap.gapLimit : 0);
        setState(prev => ({ ...prev, gapLimit: walletGapLimit }));
        const allInfos: WalletAddressInfo[] = [];
        const failedAddresses: string[] = [];
        let fetched = 0;

        const onProgress = (info: WalletAddressInfo) => {
          allInfos.push(info);
          fetched++;
          setState(prev => ({
            ...prev,
            progress: { fetched, total: 0 },
          }));
        };

        // Scan receive chain (0) then change chain (1)
        for (const chain of walletChains(parsed)) {
          if (controller.signal.aborted) return;
          const { failed } = await scanChain(parsed, chain, api, controller.signal, localApi, walletGapLimit, onProgress);
          failedAddresses.push(...failed);
        }

        if (controller.signal.aborted) return;

        const descriptor = descriptorOf(parsed, allInfos);

        // Step 2.5: Trace wallet tx provenance concurrently
        const utxoTxs = collectWalletTxs(allInfos);
        let utxoTraces: Map<string, UtxoTraceResult> | null = null;

        if (utxoTxs.size > 0) {
          setState(prev => ({
            ...prev,
            phase: "tracing",
            descriptor,
            progress: { fetched, total: fetched },
            traceProgress: { traced: 0, total: utxoTxs.size },
          }));

          const traceResults = await traceWalletTxs(
            utxoTxs,
            api,
            controller.signal,
            traceOpts(),
            (traced) => setState(prev => ({
              ...prev,
              traceProgress: { traced, total: utxoTxs.size },
            })),
          );
          if (controller.signal.aborted) return;

          utxoTraces = traceResults.size > 0 ? traceResults : null;
        }

        // Step 3: Run wallet audit
        setState(prev => ({
          ...prev,
          phase: "analyzing",
          descriptor,
          progress: { fetched, total: fetched },
        }));

        const result = auditWallet(allInfos, failedAddresses);
        const labels = snap?.labels ?? [];

        // Save a complete scan (a partial one would hide the failed addresses from every quick refresh)
        let saved: SavedStatus | null = null;
        let saveError: WalletAnalysisState["saveError"] = null;
        if (persist && failedAddresses.length === 0 && getAnalysisSettings().enableCache) {
          const now = Date.now();
          const next: WalletSnapshot = {
            v: SNAPSHOT_VERSION, scannedAt: now, fullScanAt: now, gapLimit: walletGapLimit,
            tipHeight: await fetchTipHeight(backend, controller.signal), scriptType: parsed.scriptType,
            lastUsed: lastUsedIndex(allInfos), infos: allInfos, traces: utxoTraces ? [...utxoTraces] : [], labels,
          };
          if (controller.signal.aborted) return;
          const written = await saveSnapshot(key, parsed.xpub, backend, next, epoch, snapshotDek()).catch((e: unknown) => { saveError = toSaveError(e); return false; });
          // Reset during the write (Cancel, a dismissed connect): the cancelled results never come back
          if (controller.signal.aborted) return;
          if (written) {
            savedRef.current = { key, xpub: parsed.xpub, backend, snap: next, epoch, persist };
            saved = { scannedAt: now, status: "saved", newTxs: 0 };
          }
        }

        setState(prev => ({
          ...prev,
          phase: "complete",
          result,
          addressInfos: allInfos,
          failedAddresses,
          utxoTraces,
          labels,
          saved,
          saveError,
          durationMs: Date.now() - startTime,
        }));
      } catch (err) {
        if (controller.signal.aborted) return;

        // Parse errors (invalid xpub/descriptor) carry a useful message;
        // descriptor.ts throws English, so translate the checksum ones here
        const raw = err instanceof Error ? err.message : undefined;
        const fallback = raw?.startsWith("Invalid descriptor checksum format")
          ? t("errors.descriptorChecksumFormat", { defaultValue: "Invalid descriptor checksum format: expected 8 characters after '#'." })
          : raw?.startsWith("Descriptor checksum mismatch")
            ? t("errors.descriptorChecksumMismatch", { defaultValue: "Descriptor checksum mismatch: the descriptor may be mistyped or truncated." })
            : raw;
        const { message } = mapApiErrorMessage(err, t, { isUmbrel, isCustomApi, fallback });

        setState(prev => ({
          ...prev,
          phase: "error",
          error: message,
        }));
      }
    },
    [network, setNetwork, config, configFor, customApiUrl, t, isUmbrel, isCustomApi, networkUnverified],
  );

  // A forget or clear in settings or another tab: this view is no longer saved
  useEffect(() => onSavedWalletsChanged((key) => {
    if (!savedRef.current || (key !== null && key !== savedRef.current.key)) return;
    savedRef.current = null;
    setState(prev => ({ ...prev, saved: null }));
  }), []);

  // No abort on unmount: the scan keeps going while another page is open (reset() stops it)

  const reset = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    savedRef.current = null;
    setState(INITIAL_STATE);
  }, []);

  /** Update labels; a saved wallet keeps them with its snapshot. */
  const setLabels = useCallback((labels: Bip329Record[]) => {
    setState(prev => ({ ...prev, labels }));
    const ctx = savedRef.current;
    if (!ctx) return;
    ctx.snap = { ...ctx.snap, labels };
    if (!ctx.persist) return;
    // ponytail: last write wins between tabs editing the same wallet's labels; a merge if that ever matters
    saveSnapshot(ctx.key, ctx.xpub, ctx.backend, ctx.snap, ctx.epoch, snapshotDek()).catch((e: unknown) => {
      const saveError = toSaveError(e);
      if (saveError) setState(prev => ({ ...prev, saveError }));
    });
  }, []);

  /** "Forget this wallet": stop its refresh and delete its snapshot; the shown results stay. */
  const forget = useCallback(async () => {
    const ctx = savedRef.current;
    savedRef.current = null;
    abortRef.current?.abort();
    setState(prev => ({ ...prev, saved: null }));
    if (ctx) await forgetWallet(ctx.key);
  }, []);

  return { ...state, analyze, reset, setLabels, forget };
}
