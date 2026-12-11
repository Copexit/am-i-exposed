"use client";

/**
 * Open Payjoin payments (spec section 8): loaded at start-up, driven in the tab that
 * holds each session's lease, mirrored in the others. Mounted once in AppShell; in
 * the apps inside the lock gate, so the first load waits for the store unlock.
 * Everything Payjoin (store, runner, engine) loads lazily: nothing at all on a device
 * that never created a session (no PAYJOIN_USED_KEY flag), the engine only when a
 * record exists or a session is registered.
 */
import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNetwork } from "@/context/NetworkContext";
import type { BitcoinNetwork, NetworkConfig } from "@/lib/bitcoin/networks";
import type { PayjoinEngine } from "@/lib/payjoin/engine";
import type { RunnerDeps, SessionView } from "@/lib/payjoin/runner";
import { isOutcome, type PjEvent } from "@/lib/payjoin/machine";
import { acquireLease, LEASE_REFRESH_MS, openChannel, type ChannelMsg, type Lease } from "@/lib/payjoin/lease";
import type { ScanPayjoin } from "@/lib/analysis/detect-input";
import { PAYJOIN_USED_KEY, storage } from "@/lib/platform";

// Inlined per module: the bundler folds the env check
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";
const IS_MOBILE_APP = IS_NATIVE && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";

export interface PayjoinSessionsValue {
  sessions: SessionView[];
  /** Sessions still needing the user: everything but a final outcome already shown */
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
}

export type ChainCheck = "original" | "payjoin" | "other" | "none" | "error";

export interface ProviderDeps extends Omit<RunnerDeps, "engine" | "sleep"> {
  loadEngine: () => Promise<PayjoinEngine>;
  acquireLease: typeof acquireLease;
}

const Ctx = createContext<PayjoinSessionsValue | null>(null);

/** A final outcome (or a not-sent stop) already shown: nothing left for the user. */
export const isClosed = (v: SessionView) => v.lock.seenAt !== undefined && (isOutcome(v.screen) || v.lock.stopKind === "not-sent");


const visibleDefault = () => (IS_NATIVE && !IS_MOBILE_APP) || typeof document === "undefined" || document.visibilityState === "visible";

async function defaultDeps(configFor: () => (n: BitcoinNetwork) => NetworkConfig): Promise<ProviderDeps> {
  const [{ payjoinStore }, { createApiClient }, { getTxStatus }, { nextRelayFor }] = await Promise.all([
    import("@/lib/payjoin/store"), import("@/lib/api/client"), import("@/lib/api/broadcast"), import("@/lib/payjoin/relays"),
  ]);
  // The engine facade loads only for a session (claim), never for an empty store
  const engineMod = () => import("@/lib/payjoin/engine");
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
  };
}

/** Reloads the store this often anyway: a session nobody registered still gets a runner. */
const RELOAD_MS = 5 * 60_000;

/** The session logic, outside React: one per provider. */
function createController(getDeps: () => Promise<ProviderDeps>, on: {
  set(id: string, v: SessionView | null): void;
  status(s: "ok" | "unavailable"): void;
  corrupt(ids: string[]): void;
}) {
  const runners = new Map<string, { ctrl: AbortController; wake: () => void }>();
  const claims = new Map<string, Promise<boolean>>();
  const known = new Set<string>();
  let unavailable = false;
  let disposed = false;
  let lastLoad = 0;
  // Loaded when first needed: a device that never used Payjoin never loads the runner (and its PSBT code)
  let runnerP: Promise<typeof import("@/lib/payjoin/runner")> | null = null;
  const runnerMod = () => (runnerP ??= import("@/lib/payjoin/runner"));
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
    } else {
      known.delete(m.id);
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

  async function load(): Promise<void> {
    lastLoad = Date.now();
    const d = await getDeps();
    const { sessionView } = await runnerMod();
    let opened;
    try {
      opened = await d.store.open();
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
  }

  function claim(id: string): Promise<boolean> {
    if (disposed) return Promise.resolve(false);
    if (runners.has(id)) return Promise.resolve(true);
    const pending = claims.get(id);
    if (pending) return pending;
    const p = (async () => {
      const d = await getDeps();
      const lease = await d.acquireLease(id, () => {
        // Another tab took over: stop driving, mirror from now on
        runners.get(id)?.ctrl.abort();
        runners.delete(id);
      });
      if (!lease) return false;
      let engine: PayjoinEngine | null = null;
      if (!disposed) engine = await d.loadEngine().catch(() => null); // a failed load is retried at the next tick
      if (!engine || disposed) {
        lease.release();
        return false;
      }
      start(id, d, engine, lease);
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

  const onVisible = () => { for (const r of runners.values()) r.wake(); };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
  // Takeover after another tab closes; a store that was unavailable is read again; a periodic reload as a backstop
  const tick = setInterval(() => {
    // Never used Payjoin on this device: no records to read (another tab creating one sets the flag)
    if (!used()) return;
    if (unavailable || Date.now() - lastLoad >= RELOAD_MS) void load();
    for (const id of known) if (!runners.has(id)) void claim(id);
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
  const [views, setViews] = useState<ReadonlyMap<string, SessionView>>(new Map());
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
        if (!v && cur && isClosed(cur)) return m;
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

  const value = useMemo<PayjoinSessionsValue>(() => {
    const sessions = [...views.values()].sort((a, b) => a.lock.createdAt - b.lock.createdAt);
    return {
      sessions,
      openCount: sessions.filter((s) => !isClosed(s)).length,
      status, corrupt, register, act, markSeen, discard, chainCheck,
    };
  }, [views, status, corrupt, register, act, markSeen, discard, chainCheck]);

  return createElement(Ctx.Provider, { value }, children);
}

const EMPTY: PayjoinSessionsValue = {
  sessions: [], openCount: 0, status: "ok", corrupt: [],
  register: () => {}, act: async () => null, markSeen: async () => {}, discard: async () => {}, chainCheck: async () => "error",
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

/** Loaded wallets that can show a session with their own data (Check and Sign 2 need it): the wallet workspace registers. */
const walletTargets = new Set<{ outpoints: ReadonlySet<string>; open: (id: string) => void }>();
export function registerPayjoinWallet(target: { outpoints: ReadonlySet<string>; open: (id: string) => void }): () => void {
  walletTargets.add(target);
  return () => { walletTargets.delete(target); };
}

/** Opens a session: in the loaded wallet holding its coins, else in the app-wide dialog. */
export function openPayjoinSession(id: string, outpoints: readonly string[] = []): void {
  for (const w of walletTargets) {
    if (outpoints.some((op) => w.outpoints.has(op))) { w.open(id); return; }
  }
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
