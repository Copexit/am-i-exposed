"use client";

/**
 * Open Payjoin payments (spec section 8) and receive sessions (receive spec section 8):
 * loaded at start-up, driven in the tab that holds each session's lease, mirrored in the
 * others. Mounted once in AppShell; in the apps inside the lock gate, so the first load
 * waits for the store unlock. Everything Payjoin (store, runners, engines) loads lazily:
 * nothing at all on a device that never created a session (no PAYJOIN_USED_KEY flag), a
 * runner and its engine only when a record of its role exists or a session starts here.
 */
import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNetwork } from "@/context/NetworkContext";
import type { BitcoinNetwork, NetworkConfig } from "@/lib/bitcoin/networks";
import type { PayjoinEngine } from "@/lib/payjoin/engine";
import type { RunnerDeps, SessionView } from "@/lib/payjoin/runner";
import { isOutcome, type PjEvent } from "@/lib/payjoin/machine";
import { acquireLease, LEASE_REFRESH_MS, openChannel, type ChannelMsg, type Lease } from "@/lib/payjoin/lease";
import type { ReceiveLock, ReceiveRecord } from "@/lib/payjoin/store";
import type { ReceiveDeps } from "@/lib/payjoin/receive/runner";
import type { ReceiveEngine } from "@/lib/payjoin/receive/engine";
import type { OriginalInfo } from "@/lib/payjoin/receive/types";
import type { ReceiveWalletData } from "@/lib/payjoin/receive/wallet-refresh";
import { isReceiveOutcome, receiveScreenOf, TERMINAL, type RxScreen } from "@/lib/payjoin/receive/machine";
import type { BroadcastOutcome } from "@/lib/api/broadcast";
import type { ScanPayjoin } from "@/lib/analysis/detect-input";
import { nativeProxy, notifySignatureNeeded, PAYJOIN_USED_KEY, storage } from "@/lib/platform";

// Inlined per module: the bundler folds the env check
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";
const IS_MOBILE_APP = IS_NATIVE && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";

export type ReceiveView = { lock: ReceiveLock; screen: RxScreen };
type AnyView = SessionView | ReceiveView;
const isRx = (v: AnyView): v is ReceiveView => "role" in v.lock;

export interface PayjoinSessionsValue {
  sessions: SessionView[];
  receives: ReceiveView[];
  /** Sessions of both roles still needing the user: everything but a final outcome already shown */
  openCount: number;
  status: "ok" | "unavailable";
  /** Ids of unreadable records (open().corrupt) */
  corrupt: string[];
  register(id: string): void;
  /** Resolves after the compare-and-set write (null: no such session); rejects when it fails */
  act(id: string, e: PjEvent): Promise<SessionView | null>;
  markSeen(id: string): Promise<void>;
  /** Drops an unreadable record (store.discardCorrupt), then reloads */
  discard(id: string): Promise<void>;
  /**
   * One chain check now (a broadcast was rejected or its result is unknown): a spend of an
   * own coin is recorded through the machine and named; "none" when nothing spent them,
   * "error" when the backend did not answer or the session is gone.
   */
  chainCheck(id: string): Promise<ChainCheck>;
  /** Opens a receive session (runner startReceive) and starts its runner; rejects with the runner's reason. */
  startReceive(p: { walletId: string; network: BitcoinNetwork; address: string; amount?: number; addressIndex?: number }): Promise<string>;
  /** Stop from the UI: the machine decides, the runner (here or in the holder tab) acts at once. `why`: "refused" (the sign screen's checks refused the proposal) or "other" (it could not be signed here). */
  stopReceive(id: string, why?: "refused" | "other"): Promise<void>;
  /** The checked signed copy for a receive in `sign` (runner submitSigned). */
  submitSigned(id: string, finalizedB64: string): Promise<void>;
  /** The sign screen's data for a receive in `sign`; null when it is gone or past `sign`. */
  receiveSignInput(id: string): Promise<ReceiveSignInput | null>;
  /** The receive screen was shown: an outcome shown goes from the store (the view stays, closed). */
  markReceiveSeen(id: string): Promise<void>;
  /** A receive record as stored (the outcome screen reads its amounts before markReceiveSeen removes it); null when gone. */
  receiveRecord(id: string): Promise<ReceiveRecord | null>;
  /** Unused given-out addresses in a row from a fresh wallet refresh; null when the refresh failed. */
  receiveGap(walletId: string, network: BitcoinNetwork): Promise<{ run: number; warn: boolean } | null>;
}

/** What the sign screen of a receive needs (receiveSignInput). */
export type ReceiveSignInput = {
  /** The engine's proposal, stripped (progress.toSign) */
  toSign: string;
  original: OriginalInfo;
  /** A fresh refresh of the loaded wallet; null when it failed or the wallet is not loaded */
  wallet: ReceiveWalletData | null;
  /** The fee rate ceiling the coin was contributed at (stored with the contribution; 50 when missing) */
  maxFeeRate: number;
};

export type ChainCheck = "original" | "payjoin" | "other" | "none" | "error";

type ReceiveSide = Omit<ReceiveDeps, "engine" | "sleep" | "onChange" | "store" | "relayPost" | "now" | "visible">;

export interface ProviderDeps extends Omit<RunnerDeps, "engine" | "sleep">, ReceiveSide {
  loadEngine: () => Promise<PayjoinEngine>;
  loadReceiveEngine: () => Promise<ReceiveEngine>;
  acquireLease: typeof acquireLease;
  /** The OS notification "Payjoin: signature needed" (a no-op on the web) */
  notifySignatureNeeded?: () => void | Promise<void>;
}

const Ctx = createContext<PayjoinSessionsValue | null>(null);

/** A final outcome (or a not-sent stop) already shown: nothing left for the user. */
export const isClosed = (v: SessionView) => v.lock.seenAt !== undefined && (isOutcome(v.screen) || v.lock.stopKind === "not-sent");
/** A receive outcome already shown. */
export const isReceiveClosed = (v: ReceiveView) => v.lock.seenAt !== undefined && isReceiveOutcome(v.screen);
const closedView = (v: AnyView) => (isRx(v) ? isReceiveClosed(v) : isClosed(v));
const rxView = (lock: ReceiveLock): ReceiveView => ({ lock, screen: receiveScreenOf(lock) });

/** A node that already has the transaction accepted it: only a real refusal is "rejected". */
export function receiveBroadcastResult(out: BroadcastOutcome): "ok" | "rejected" | "error" {
  if (out.kind === "sent" || out.kind === "already-confirmed") return "ok";
  if (out.kind === "unknown") return "error";
  return /txn-already-(in-mempool|known)|already in (the )?mempool/i.test(out.message) ? "ok" : "rejected";
}

type WalletRefresh = ReceiveDeps["refreshWallet"];
/** Loaded wallets a receive session can refresh (the wallet view registers); not loaded: null. */
const receiveWallets = new Map<string, (network: BitcoinNetwork) => ReturnType<WalletRefresh>>();
export function registerReceiveWallet(walletId: string, refresh: (network: BitcoinNetwork) => ReturnType<WalletRefresh>): () => void {
  receiveWallets.set(walletId, refresh);
  receiveWalletsChanged.set(receiveWalletsChanged.get() + 1);
  return () => {
    if (receiveWallets.get(walletId) !== refresh) return;
    receiveWallets.delete(walletId);
    receiveWalletsChanged.set(receiveWalletsChanged.get() + 1);
  };
}
/** Whether the wallet view of this wallet is open (registered): the sign screen needs its key and coins. */
export const hasReceiveWallet = (walletId: string) => receiveWallets.has(walletId);

/** Receive sessions whose screen is up: no OS notification for them. */
const receiveScreens = new Map<string, number>();
export function showingReceive(id: string): () => void {
  receiveScreens.set(id, (receiveScreens.get(id) ?? 0) + 1);
  return () => {
    const n = (receiveScreens.get(id) ?? 1) - 1;
    if (n > 0) receiveScreens.set(id, n);
    else receiveScreens.delete(id);
  };
}


const visibleDefault = () => (IS_NATIVE && !IS_MOBILE_APP) || typeof document === "undefined" || document.visibilityState === "visible";
/** The Android app while hidden: receive sessions send nothing (no foreground service); their runners stop until it returns */
const appHidden = () => IS_MOBILE_APP && typeof document !== "undefined" && document.visibilityState !== "visible";

async function defaultDeps(configFor: () => (n: BitcoinNetwork) => NetworkConfig): Promise<ProviderDeps> {
  const [{ payjoinStore }, { createApiClient }, { getTxStatus, broadcastTx }, { nextRelayFor }, keys] = await Promise.all([
    import("@/lib/payjoin/store"), import("@/lib/api/client"), import("@/lib/api/broadcast"), import("@/lib/payjoin/relays"),
    import("@/lib/payjoin/receive/keys"),
  ]);
  // The engine facade loads only for a session (claim), never for an empty store
  const engineMod = () => import("@/lib/payjoin/engine");
  const api = (n: BitcoinNetwork) => createApiClient(configFor()(n), undefined, { fresh: true });
  const keyDeps = {
    fetchText: (url: string) => fetch(url).then((r) => (r.ok ? r.text() : null)),
    viaRelay: async (relay: string, directory: string) => {
      const { invoke } = await import("@tauri-apps/api/core");
      return invoke<string>("payjoin_ohttp_keys", { relay, directory, proxy: nativeProxy() });
    },
    relaysFor: keys.relaysFor,
    now: () => Date.now(),
    storage,
  };
  return {
    store: payjoinStore(),
    loadEngine: () => engineMod().then((m) => m.loadPayjoinEngine()),
    acquireLease,
    relayPost: (req, signal) => engineMod().then((m) => m.relayPost(req, signal)),
    outspends: (network, txid) => createApiClient(configFor()(network), undefined, { fresh: true }).getTxOutspends(txid),
    txStatus: (network, txid) => getTxStatus(configFor()(network).mempoolBaseUrl, txid),
    now: () => Date.now(),
    visible: visibleDefault,
    nextRelay: nextRelayFor,
    loadReceiveEngine: () => import("@/lib/payjoin/receive/engine").then((m) => m.loadReceiveEngine()),
    keys: { order: keys.keyOrder(IS_NATIVE), get: (directory, source) => keys.keysFor(directory, source, keyDeps) },
    addressTxs: (network, address) => api(network).getAddressTxs(address),
    refreshWallet: (walletId, network) => receiveWallets.get(walletId)?.(network) ?? Promise.resolve(null),
    broadcast: (network, hex) => broadcastTx(configFor()(network).mempoolBaseUrl, hex, "").then(receiveBroadcastResult),
    fastest: (network) => api(network).getRecommendedFees().then((f) => (f.fastestFee > 0 ? f.fastestFee : null)),
    engineVersion: () => engineMod().then((m) => m.loadPayjoinEngine()).then((e) => e.version()),
    random: Math.random,
    notifySignatureNeeded,
  };
}

/** Reloads the store this often anyway: a session nobody registered still gets a runner. */
const RELOAD_MS = 5 * 60_000;

/** The session logic, outside React: one per provider. */
function createController(getDeps: () => Promise<ProviderDeps>, on: {
  set(id: string, v: AnyView | null): void;
  status(s: "ok" | "unavailable"): void;
  corrupt(ids: string[]): void;
}) {
  const runners = new Map<string, { ctrl: AbortController; wake: () => void }>();
  const claims = new Map<string, Promise<boolean>>();
  const known = new Set<string>();
  /** Receive sessions to drive (not terminal); ids are UUIDs, so they share runners, claims and leases with sends */
  const rxKnown = new Set<string>();
  /** Last screen per receive session written here: "entered sign" is a change from it */
  const rxScreen = new Map<string, RxScreen>();
  let unavailable = false;
  let disposed = false;
  let lastLoad = 0;
  // Loaded when first needed: a device that never used Payjoin never loads the runner (and its PSBT code)
  let runnerP: Promise<typeof import("@/lib/payjoin/runner")> | null = null;
  const runnerMod = () => (runnerP ??= import("@/lib/payjoin/runner"));
  let rxRunnerP: Promise<typeof import("@/lib/payjoin/receive/runner")> | null = null;
  const rxRunnerMod = () => (rxRunnerP ??= import("@/lib/payjoin/receive/runner"));
  /** Set by register(): a session is being created here, so the records are read even before the flag exists. */
  let armed = false;
  const used = () => armed || storage.getItem(PAYJOIN_USED_KEY) === "1";

  const channel = openChannel((m: ChannelMsg) => {
    if (m.type === "wake") {
      // Not running here: nothing to wake (a runner starting reads the store first)
      runners.get(m.id)?.wake();
    } else if (m.type === "state") {
      if (runners.has(m.id)) return;
      known.add(m.id);
      on.set(m.id, { lock: m.lock, screen: m.screen });
    } else if (m.type === "rx-state") {
      // Any tab may write a receive record (Stop, the signed copy): the newest updatedAt wins in the view
      if (TERMINAL.includes(m.lock.state)) rxKnown.delete(m.id);
      else rxKnown.add(m.id);
      // A Stop written in another tab: the request this tab's runner has in flight is cut now, not after it returns
      if (m.lock.endKind === "stopped" && runners.has(m.id)) void rxRunnerMod().then((r) => r.cutReceive(m.id));
      on.set(m.id, { lock: m.lock, screen: m.screen });
    } else {
      known.delete(m.id);
      rxKnown.delete(m.id);
      on.set(m.id, null);
    }
  });
  const mirror = (id: string, v: SessionView) => channel?.post({ type: "state", id, lock: v.lock, screen: v.screen });
  /** After a write: the runner (here or in the holder tab) runs its next cycle now. */
  const wake = (id: string) => {
    const r = runners.get(id);
    if (r) r.wake();
    else channel?.post({ type: "wake", id });
  };

  /** A receive record as stored (a write here): shown, mirrored, and the OS notified when it enters sign. */
  function rxChanged(d: ProviderDeps, rec: ReceiveRecord) {
    const id = rec.lock.id;
    const v = rxView(rec.lock);
    const was = rxScreen.get(id);
    rxScreen.set(id, v.screen);
    on.set(id, v);
    channel?.post({ type: "rx-state", id, lock: v.lock, screen: v.screen });
    // Signature needed while its receive screen is not up (receive spec section 10)
    if (v.screen === "sign" && was !== "sign" && !receiveScreens.has(id)) void Promise.resolve(d.notifySignatureNeeded?.()).catch(() => {});
  }
  const rxDeps = (d: ProviderDeps, engine: ReceiveEngine): ReceiveDeps => ({
    ...d, engine, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), onChange: (rec) => rxChanged(d, rec),
  });

  async function load(): Promise<void> {
    lastLoad = Date.now();
    const d = await getDeps();
    const { sessionView } = await runnerMod();
    let opened, received;
    try {
      [opened, received] = await Promise.all([d.store.open(), d.store.openReceive()]);
    } catch {
      // StoreUnavailable (or anything else stopping the read): never "no sessions"
      unavailable = true;
      on.status("unavailable");
      return;
    }
    unavailable = false;
    on.status("ok");
    on.corrupt(opened.corrupt);
    for (const r of opened.records) {
      known.add(r.lock.id);
      if (!runners.has(r.lock.id)) on.set(r.lock.id, sessionView(r));
      void claim(r.lock.id);
    }
    // ponytail: unreadable receive records are not listed (discardCorrupt takes send records only)
    for (const { lock } of received.records) {
      const id = lock.id;
      if (!rxScreen.has(id)) rxScreen.set(id, receiveScreenOf(lock));
      on.set(id, rxView(lock));
      if (TERMINAL.includes(lock.state)) {
        // An outcome kept for the UI; once shown it goes (a removal that failed earlier is retried)
        if (lock.seenAt !== undefined) void d.store.removeReceive(id).catch(() => {});
        continue;
      }
      rxKnown.add(id);
      void claim(id);
    }
  }

  function claim(id: string): Promise<boolean> {
    if (disposed) return Promise.resolve(false);
    if (runners.has(id)) return Promise.resolve(true);
    const pending = claims.get(id);
    if (pending) return pending;
    const rx = rxKnown.has(id);
    if (rx && appHidden()) return Promise.resolve(false);
    const p = (async () => {
      const d = await getDeps();
      const lease = await d.acquireLease(id, () => {
        // Another tab took over: stop driving, mirror from now on
        runners.get(id)?.ctrl.abort();
        runners.delete(id);
      });
      if (!lease) return false;
      // A failed engine load is retried at the next tick
      const run = disposed ? null : rx
        ? await d.loadReceiveEngine().then((e) => () => startRx(id, d, e, lease), () => null)
        : await d.loadEngine().then((e) => () => start(id, d, e, lease), () => null);
      // Hidden while the lease or the engine was loading: started on return
      if (!run || disposed || (rx && appHidden())) {
        lease.release();
        return false;
      }
      run();
      return true;
    })().catch(() => false).finally(() => claims.delete(id));
    claims.set(id, p);
    return p;
  }

  function start(id: string, d: ProviderDeps, engine: PayjoinEngine, lease: Lease) {
    const ctrl = new AbortController();
    let wakeNow: (() => void) | null = null;
    let woken = false;
    // A wake that comes while the runner is busy is kept: its next sleep returns at once
    const sleep = (ms: number) => new Promise<void>((resolve) => {
      if (woken || ctrl.signal.aborted) {
        woken = false;
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(t);
        wakeNow = null;
        ctrl.signal.removeEventListener("abort", done);
        resolve();
      };
      const t = setTimeout(done, ms);
      wakeNow = done;
      ctrl.signal.addEventListener("abort", done);
    });
    runners.set(id, {
      ctrl,
      wake: () => {
        if (wakeNow) wakeNow();
        else woken = true;
      },
    });
    void (async () => {
      let ended = false;
      try {
        const { runSession } = await runnerMod();
        for await (const v of runSession(id, { ...d, engine, sleep }, ctrl.signal)) {
          if (ctrl.signal.aborted) break;
          on.set(id, v);
          mirror(id, v);
        }
        ended = !ctrl.signal.aborted;
      } catch {
        // Store or engine failure: the lease goes, the next tick claims it again
      } finally {
        if (runners.get(id)?.ctrl === ctrl) runners.delete(id);
        // Only now: the loop has ended, so nothing of it can write after another tab takes over
        lease.release();
        if (ended) {
          // Records removed
          known.delete(id);
          on.set(id, null);
          channel?.post({ type: "removed", id });
        }
      }
    })();
  }

  /** One receive runner (runReceive); it ends at a terminal state or when its records are gone, never removing them. */
  function startRx(id: string, d: ProviderDeps, engine: ReceiveEngine, lease: Lease) {
    const ctrl = new AbortController();
    runners.set(id, { ctrl, wake: () => { void rxRunnerMod().then((m) => m.wakeReceive(id)); } });
    void (async () => {
      let ended = false;
      try {
        const { runReceive } = await rxRunnerMod();
        await runReceive(id, rxDeps(d, engine), ctrl.signal);
        ended = !ctrl.signal.aborted;
      } catch {
        // Store or engine failure: the lease goes, the next tick claims it again
      } finally {
        if (runners.get(id)?.ctrl === ctrl) runners.delete(id);
        lease.release();
        if (ended) {
          rxKnown.delete(id);
          // Its last state (a terminal one is kept for the outcome screen), or gone
          const { loadReceive } = await rxRunnerMod();
          const r = await loadReceive(d.store, id).catch(() => undefined);
          if (r) on.set(id, rxView(r.lock));
          else if (r === null) {
            on.set(id, null);
            channel?.post({ type: "removed", id });
          }
        }
      }
    })();
  }

  const onVisible = () => {
    if (appHidden()) {
      // The request in flight is cut and nothing more goes out. A new runner on return starts as after a restart:
      // a chain check and a tick come before any poll, so an overdue window broadcasts the Original after the address check.
      // A signed proposal being posted is the exception: that one request finishes (cutting it would lose the Payjoin)
      for (const id of rxKnown) {
        const r = runners.get(id);
        if (!r) continue;
        const stop = () => {
          if (!appHidden() || runners.get(id) !== r) return;
          r.ctrl.abort();
          runners.delete(id);
        };
        // A runner exists only once the module has loaded: this resolves in a microtask
        void rxRunnerMod().then((m) => {
          const post = m.postInFlight(id);
          if (post) void post.then(stop);
          else stop();
        });
      }
    } else if (IS_MOBILE_APP) for (const id of rxKnown) void claim(id);
    // Send runners are woken on every change (hidden too: only receive sessions stop)
    for (const r of runners.values()) r.wake();
  };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
  // Takeover after another tab closes; a store that was unavailable is read again; a periodic reload as a backstop
  const tick = setInterval(() => {
    // Never used Payjoin on this device: no records to read (another tab creating one sets the flag)
    if (!used()) return;
    if (unavailable || Date.now() - lastLoad >= RELOAD_MS) void load();
    for (const id of [...known, ...rxKnown]) if (!runners.has(id)) void claim(id);
  }, LEASE_REFRESH_MS);

  if (used()) void load();

  /** Applied here with the store's compare-and-set (any tab may write), then the driving runner is woken. */
  async function act(id: string, e: PjEvent): Promise<SessionView | null> {
    const d = await getDeps();
    const { applyEvent } = await runnerMod();
    const out = await applyEvent(d.store, id, e, d.now());
    if (!out) return null;
    const v = { lock: out.lock, screen: out.screen };
    on.set(id, v);
    mirror(id, v);
    wake(id);
    // No holder anywhere: this tab takes the session
    if (!runners.has(id)) void claim(id);
    return v;
  }

  return {
    register(id: string) {
      armed = true;
      if (lastLoad === 0) void load();
      known.add(id);
      void claim(id);
    },
    act,
    async chainCheck(id: string): Promise<ChainCheck> {
      const d = await getDeps();
      const { loadRecord, findSpend } = await runnerMod();
      const r = await loadRecord(d.store, id);
      if (!r) return "error";
      const spend = await findSpend(d, r.lock, r.progress?.proposal);
      if (spend === null) return "error";
      if (spend === undefined) return "none";
      await act(id, { t: "spent", ...spend });
      return spend.by;
    },
    async markSeen(id: string): Promise<void> {
      const d = await getDeps();
      const { loadRecord, sessionView } = await runnerMod();
      const now = d.now();
      for (let i = 0; i < 10; i++) {
        const r = await loadRecord(d.store, id);
        if (!r || r.lock.seenAt !== undefined) return;
        const res = await d.store.transition(id, r.lock.updatedAt, { seenAt: now });
        if (res.status === "ok") {
          const v = sessionView({ ...r, lock: { ...r.lock, seenAt: now, updatedAt: res.updatedAt } });
          on.set(id, v);
          mirror(id, v);
          wake(id);
          return;
        }
      }
      throw new Error("payjoin-transition-contended");
    },
    async startReceive(p: { walletId: string; network: BitcoinNetwork; address: string; amount?: number; addressIndex?: number }): Promise<string> {
      armed = true;
      const d = await getDeps();
      const [m, engine] = await Promise.all([rxRunnerMod(), d.loadReceiveEngine()]);
      const id = await m.startReceive(p, rxDeps(d, engine));
      // Shows it and claims it like any stored session
      await load();
      return id;
    },
    async stopReceive(id: string, why?: "refused" | "other"): Promise<void> {
      const d = await getDeps();
      const m = await rxRunnerMod();
      await m.stopReceive(id, { store: d.store, now: d.now, onChange: (rec) => rxChanged(d, rec) }, why);
      // The runner here was woken by stopReceive; one in another tab is told, and no holder anywhere: this tab takes it
      if (!runners.has(id)) {
        channel?.post({ type: "wake", id });
        if (rxKnown.has(id)) void claim(id);
      }
    },
    async submitSigned(id: string, finalizedB64: string): Promise<void> {
      const d = await getDeps();
      const [m, engine] = await Promise.all([rxRunnerMod(), d.loadReceiveEngine()]);
      await m.submitSigned(id, finalizedB64, rxDeps(d, engine));
      if (!runners.has(id)) channel?.post({ type: "wake", id });
    },
    async receiveSignInput(id: string): Promise<ReceiveSignInput | null> {
      const d = await getDeps();
      const [m, engine, { feeCeiling }, { PayjoinEngineError }] = await Promise.all([
        rxRunnerMod(), d.loadReceiveEngine(), import("@/lib/payjoin/receive/coins"), import("@/lib/payjoin/engine-error"),
      ]);
      const rec = await m.loadReceive(d.store, id);
      const progress = rec?.progress;
      const toSign = progress?.toSign;
      if (!rec || rec.lock.state !== "sign" || !progress || !toSign) return null;
      let original: OriginalInfo;
      try {
        original = await engine.recvOriginal(id);
      } catch (e) {
        // The engine of this tab does not hold the session (restart, another tab runs it): resume from the stored events
        if (!(e instanceof PayjoinEngineError && e.kind === "unknown-session")) throw e;
        await engine.recvResume(id, progress.events);
        original = await engine.recvOriginal(id);
      }
      const { walletId, network } = rec.lock;
      const wallet = await d.refreshWallet(walletId, network).catch(() => null);
      // The ceiling the coin was contributed at, not today's: a rate that fell since must not refuse a valid proposal
      return { toSign, original, wallet, maxFeeRate: feeCeiling(progress.maxFeeRate ?? null) };
    },
    async receiveRecord(id: string): Promise<ReceiveRecord | null> {
      const d = await getDeps();
      return (await rxRunnerMod()).loadReceive(d.store, id);
    },
    async markReceiveSeen(id: string): Promise<void> {
      const d = await getDeps();
      const { loadReceive } = await rxRunnerMod();
      const now = d.now();
      for (let i = 0; i < 10; i++) {
        let r = await loadReceive(d.store, id);
        if (!r) return;
        if (r.lock.seenAt === undefined) {
          const res = await d.store.transitionReceive(id, r.lock.updatedAt, { seenAt: now });
          if (res.status !== "ok") continue;
          r = { ...r, lock: { ...r.lock, seenAt: now, updatedAt: res.updatedAt } };
          rxChanged(d, r);
        }
        // The runner never removes a receive record: an outcome shown goes now (its view stays, closed)
        if (TERMINAL.includes(r.lock.state)) {
          await d.store.removeReceive(id);
          rxKnown.delete(id);
          channel?.post({ type: "removed", id });
        }
        return;
      }
      throw new Error("payjoin-transition-contended");
    },
    async receiveGap(walletId: string, network: BitcoinNetwork) {
      const d = await getDeps();
      return (await rxRunnerMod()).receiveGap(walletId, network, d);
    },
    async discard(id: string) {
      const d = await getDeps();
      await d.store.discardCorrupt(id);
      await load();
    },
    dispose() {
      disposed = true;
      clearInterval(tick);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
      // The loops end on abort (engine calls and relay requests race the signal) and release their leases
      for (const r of runners.values()) r.ctrl.abort();
      channel?.close();
    },
  };
}

type Controller = ReturnType<typeof createController>;
type Job = { run(c: Controller): Promise<unknown>; resolve(v: unknown): void; reject(e: unknown): void };

/**
 * Calls from the context reach the controller (created in the provider's effect)
 * through this queue: a call made before the effect runs (a child's mount effect)
 * waits for it instead of being lost. A queue left without a controller fails its calls.
 */
class CallQueue {
  private jobs: Job[] = [];
  private c: Controller | null = null;
  call<T>(run: (c: Controller) => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const job: Job = { run, resolve: resolve as (v: unknown) => void, reject };
      if (this.c) this.exec(this.c, job);
      else this.jobs.push(job);
    });
  }
  attach(c: Controller): () => void {
    this.c = c;
    for (const j of this.jobs.splice(0)) this.exec(c, j);
    return () => {
      if (this.c === c) this.c = null;
      // Unmounted for good (not a StrictMode remount): nothing will run the queued calls
      setTimeout(() => {
        if (this.c) return;
        for (const j of this.jobs.splice(0)) j.reject(new Error("payjoin-provider-unmounted"));
      }, 0);
    };
  }
  private exec(c: Controller, j: Job) {
    j.run(c).then(j.resolve, j.reject);
  }
}

export function PayjoinSessionsProvider({ children, deps }: { children?: ReactNode; deps?: Partial<ProviderDeps> }) {
  const { configFor } = useNetwork();
  const configRef = useRef(configFor);
  useEffect(() => {
    configRef.current = configFor;
  });
  const [views, setViews] = useState<ReadonlyMap<string, AnyView>>(new Map());
  const [status, setStatus] = useState<"ok" | "unavailable">("ok");
  const [corrupt, setCorrupt] = useState<string[]>([]);
  const [queue] = useState(() => new CallQueue());
  const depsRef = useRef(deps);

  useEffect(() => {
    let resolved: Promise<ProviderDeps> | null = null;
    const getDeps = () => (resolved ??= defaultDeps(() => configRef.current).then((base) => ({ ...base, ...depsRef.current })));
    const c = createController(getDeps, {
      set: (id, v) => setViews((m) => {
        const cur = m.get(id);
        // Records removed after a seen final outcome: its last state stays (an open dialog shows it) until reload
        if (!v && cur && closedView(cur)) return m;
        // A receive record older than the one shown never replaces it (writes here, reloads and other tabs cross)
        if (v && cur && isRx(v) && cur.lock.updatedAt > v.lock.updatedAt) return m;
        const next = new Map(m);
        if (v) next.set(id, v);
        else next.delete(id);
        return next;
      }),
      status: setStatus,
      corrupt: setCorrupt,
    });
    const detach = queue.attach(c);
    return () => {
      detach();
      c.dispose();
    };
  }, [queue]);

  const register = useCallback((id: string) => { void queue.call(async (c) => c.register(id)).catch(() => {}); }, [queue]);
  const act = useCallback((id: string, e: PjEvent) => queue.call((c) => c.act(id, e)), [queue]);
  const markSeen = useCallback((id: string) => queue.call((c) => c.markSeen(id)), [queue]);
  const discard = useCallback((id: string) => queue.call((c) => c.discard(id)), [queue]);
  const chainCheck = useCallback((id: string) => queue.call((c) => c.chainCheck(id)), [queue]);
  const startReceive = useCallback((p: Parameters<PayjoinSessionsValue["startReceive"]>[0]) => queue.call((c) => c.startReceive(p)), [queue]);
  const stopReceive = useCallback((id: string, why?: "refused" | "other") => queue.call((c) => c.stopReceive(id, why)), [queue]);
  const submitSigned = useCallback((id: string, b64: string) => queue.call((c) => c.submitSigned(id, b64)), [queue]);
  const receiveSignInput = useCallback((id: string) => queue.call((c) => c.receiveSignInput(id)), [queue]);
  const markReceiveSeen = useCallback((id: string) => queue.call((c) => c.markReceiveSeen(id)), [queue]);
  const receiveRecord = useCallback((id: string) => queue.call((c) => c.receiveRecord(id)), [queue]);
  const receiveGap = useCallback((walletId: string, network: BitcoinNetwork) => queue.call((c) => c.receiveGap(walletId, network)), [queue]);

  const value = useMemo<PayjoinSessionsValue>(() => {
    const all = [...views.values()].sort((a, b) => a.lock.createdAt - b.lock.createdAt);
    const sessions = all.filter((v): v is SessionView => !isRx(v));
    const receives = all.filter(isRx);
    return {
      sessions, receives,
      openCount: sessions.filter((s) => !isClosed(s)).length + receives.filter((r) => !isReceiveClosed(r)).length,
      status, corrupt, register, act, markSeen, discard, chainCheck, startReceive, stopReceive, submitSigned, receiveSignInput, markReceiveSeen, receiveRecord, receiveGap,
    };
  }, [views, status, corrupt, register, act, markSeen, discard, chainCheck, startReceive, stopReceive, submitSigned, receiveSignInput, markReceiveSeen, receiveRecord, receiveGap]);

  return createElement(Ctx.Provider, { value }, children);
}

const EMPTY: PayjoinSessionsValue = {
  sessions: [], receives: [], openCount: 0, status: "ok", corrupt: [],
  register: () => {}, act: async () => null, markSeen: async () => {}, discard: async () => {}, chainCheck: async () => "error",
  startReceive: () => Promise.reject(new Error("payjoin-provider-missing")), stopReceive: async () => {}, submitSigned: async () => {}, receiveSignInput: async () => null,
  markReceiveSeen: async () => {}, receiveRecord: async () => null, receiveGap: async () => null,
};

export function usePayjoinSessions(): PayjoinSessionsValue {
  return useContext(Ctx) ?? EMPTY;
}

/** A tiny external store for useSyncExternalStore: one value, listeners told on every set. */
function signal<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(v: T) { value = v; for (const l of listeners) l(); },
    subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; },
  };
}

/** The session the app-wide Payjoin dialog shows (the header pill, the broadcast dialog); null: closed. */
export const payjoinOpenRequest = signal<string | null>(null);

/** The receive session the pill asks to open (its screen hosts it); null: none. */
export const receiveOpenRequest = signal<string | null>(null);

/** Bumped when a wallet view registers or leaves (registerReceiveWallet): the sign screen re-reads hasReceiveWallet. */
export const receiveWalletsChanged = signal(0);

/** Loaded wallets that can show a session with their own data (Check and Sign 2 need it): the wallet workspace registers. */
const walletTargets = new Set<{ outpoints: ReadonlySet<string>; open: (id: string) => void }>();
/** The coins of the session last opened app-wide (no wallet view held them then) */
let requestedOutpoints: readonly string[] = [];
export function registerPayjoinWallet(target: { outpoints: ReadonlySet<string>; open: (id: string) => void }): () => void {
  walletTargets.add(target);
  // Opened app-wide just before this wallet view registered (a click right after the wallet opened):
  // it moves here, where Check and Sign 2 have the wallet's data
  const id = payjoinOpenRequest.get();
  if (id && requestedOutpoints.some((op) => target.outpoints.has(op))) {
    payjoinOpenRequest.set(null);
    target.open(id);
  }
  return () => { walletTargets.delete(target); };
}

/** Opens a session: in the loaded wallet holding its coins, else in the app-wide dialog. */
export function openPayjoinSession(id: string, outpoints: readonly string[] = []): void {
  for (const w of walletTargets) {
    if (outpoints.some((op) => w.outpoints.has(op))) { w.open(id); return; }
  }
  requestedOutpoints = outpoints;
  payjoinOpenRequest.set(id);
}

export type PayjoinScanOpts = { payjoin: ScanPayjoin };

/**
 * A signed payment from the app-wide dialog (no wallet loaded) to the scanner: kept until
 * the home page's scanner takes it, so it survives the navigation there.
 */
const handoff = signal<{ payload: string; opts?: PayjoinScanOpts } | null>(null);
export const payjoinHandoff = {
  send: (payload: string, opts?: PayjoinScanOpts) => handoff.set({ payload, opts }),
  take() {
    const h = handoff.get();
    if (h) handoff.set(null);
    return h;
  },
  subscribe: handoff.subscribe,
};
