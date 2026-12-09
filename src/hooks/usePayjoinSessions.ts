"use client";

/**
 * Open Payjoin payments (spec section 8): loaded at start-up, driven in the tab that
 * holds each session's lease, mirrored in the others. Mounted once in AppShell; in
 * the apps inside the lock gate, so the first load waits for the store unlock.
 * Everything Payjoin (store, runner, engine) loads lazily: the engine only when a
 * record exists or a session is registered.
 */
import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNetwork } from "@/context/NetworkContext";
import type { BitcoinNetwork, NetworkConfig } from "@/lib/bitcoin/networks";
import type { PayjoinEngine } from "@/lib/payjoin/engine";
import type { RunnerDeps, SessionView } from "@/lib/payjoin/runner";
import { isOutcome, type PjEvent } from "@/lib/payjoin/machine";
import { acquireLease, LEASE_REFRESH_MS, openChannel, type ChannelMsg, type Lease } from "@/lib/payjoin/lease";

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
  act(id: string, e: PjEvent): void;
  markSeen(id: string): void;
  /** Drops an unreadable record (store.discardCorrupt), then reloads */
  discard(id: string): Promise<void>;
}

export interface ProviderDeps extends Omit<RunnerDeps, "engine" | "sleep"> {
  loadEngine: () => Promise<PayjoinEngine>;
  acquireLease: typeof acquireLease;
}

const Ctx = createContext<PayjoinSessionsValue | null>(null);

type Cmd = ({ k: "register" | "seen" | "discard"; id: string } | { k: "act"; id: string; e: PjEvent }) & { resolve: () => void };
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

const visibleDefault = () => (IS_NATIVE && !IS_MOBILE_APP) || typeof document === "undefined" || document.visibilityState === "visible";

async function defaultDeps(configFor: () => (n: BitcoinNetwork) => NetworkConfig): Promise<ProviderDeps> {
  const [{ payjoinStore }, { loadPayjoinEngine, relayPost }, { createApiClient }, { getTxStatus }] = await Promise.all([
    import("@/lib/payjoin/store"), import("@/lib/payjoin/engine"), import("@/lib/api/client"), import("@/lib/api/broadcast"),
  ]);
  return {
    store: payjoinStore(),
    loadEngine: loadPayjoinEngine,
    acquireLease,
    relayPost,
    outspends: (network, txid) => createApiClient(configFor()(network), undefined, { fresh: true }).getTxOutspends(txid),
    txStatus: (network, txid) => getTxStatus(configFor()(network).mempoolBaseUrl, txid),
    now: () => Date.now(),
    visible: visibleDefault,
  };
}

/** The session logic, outside React: one per provider. */
function createController(getDeps: () => Promise<ProviderDeps>, on: {
  set(id: string, v: SessionView | null): void;
  status(s: "ok" | "unavailable"): void;
  corrupt(ids: string[]): void;
}) {
  const runners = new Map<string, { ctrl: AbortController; wake: () => void; lease: Lease }>();
  const claims = new Map<string, Promise<boolean>>();
  const known = new Set<string>();
  let unavailable = false;
  let disposed = false;
  const runnerMod = import("@/lib/payjoin/runner");

  const channel = openChannel((m: ChannelMsg) => {
    if (m.type === "act") {
      if (runners.has(m.id)) void apply(m.id, m.e);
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

  async function load(): Promise<void> {
    const d = await getDeps();
    const { sessionView } = await runnerMod;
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
      if (disposed) {
        lease.release();
        return false;
      }
      let engine: PayjoinEngine;
      try {
        engine = await d.loadEngine();
      } catch {
        lease.release();
        return false; // retried at the next tick
      }
      if (disposed) {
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
    let wakeNow = () => {};
    const sleep = (ms: number) => new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(t);
        ctrl.signal.removeEventListener("abort", done);
        resolve();
      };
      const t = setTimeout(done, ms);
      wakeNow = done;
      ctrl.signal.addEventListener("abort", done);
    });
    runners.set(id, { ctrl, wake: () => wakeNow(), lease });
    void (async () => {
      let ended = false;
      try {
        const { runSession } = await runnerMod;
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

  async function apply(id: string, e: PjEvent): Promise<void> {
    const d = await getDeps();
    const { applyEvent } = await runnerMod;
    const out = await applyEvent(d.store, id, e, d.now());
    if (!out) return;
    const v = { lock: out.lock, screen: out.screen };
    on.set(id, v);
    mirror(id, v);
    runners.get(id)?.wake();
  }

  const onVisible = () => { for (const r of runners.values()) r.wake(); };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
  // Takeover after another tab closes; a store that was unavailable is read again
  const tick = setInterval(() => {
    if (unavailable) void load();
    for (const id of known) if (!runners.has(id)) void claim(id);
  }, LEASE_REFRESH_MS);

  void load();

  return {
    register(id: string) {
      known.add(id);
      void claim(id);
    },
    async act(id: string, e: PjEvent) {
      if (runners.has(id) || (await claim(id)) || !channel) return apply(id, e);
      channel.post({ type: "act", id, e });
    },
    async markSeen(id: string) {
      const d = await getDeps();
      const { loadRecord, sessionView } = await runnerMod;
      const now = d.now();
      for (let i = 0; i < 10; i++) {
        const r = await loadRecord(d.store, id);
        if (!r || r.lock.seenAt !== undefined) return;
        const res = await d.store.transition(id, r.lock.updatedAt, { seenAt: now });
        if (res.status === "ok") {
          const v = sessionView({ ...r, lock: { ...r.lock, seenAt: now, updatedAt: res.updatedAt } });
          on.set(id, v);
          mirror(id, v);
          runners.get(id)?.wake();
          return;
        }
      }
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
      // An engine call may never return: the leases go now, not when the loops end
      for (const r of runners.values()) {
        r.ctrl.abort();
        r.lease.release();
      }
      channel?.close();
    },
  };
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
  // Calls reach the controller (created in the effect) through this target
  const [bus] = useState(() => new EventTarget());
  const depsRef = useRef(deps);

  useEffect(() => {
    let resolved: Promise<ProviderDeps> | null = null;
    const getDeps = () => (resolved ??= defaultDeps(() => configRef.current).then((base) => ({ ...base, ...depsRef.current })));
    const c = createController(getDeps, {
      set: (id, v) => setViews((m) => {
        const next = new Map(m);
        if (v) next.set(id, v);
        else next.delete(id);
        return next;
      }),
      status: setStatus,
      corrupt: setCorrupt,
    });
    const onCmd = (ev: Event) => {
      const cmd = (ev as CustomEvent<Cmd>).detail;
      const done = cmd.k === "register" ? Promise.resolve(c.register(cmd.id))
        : cmd.k === "act" ? c.act(cmd.id, cmd.e)
        : cmd.k === "seen" ? c.markSeen(cmd.id)
        : c.discard(cmd.id);
      void done.then(cmd.resolve, cmd.resolve);
    };
    bus.addEventListener("cmd", onCmd);
    return () => {
      bus.removeEventListener("cmd", onCmd);
      c.dispose();
    };
  }, [bus]);

  const send = useCallback((cmd: DistributiveOmit<Cmd, "resolve">) => new Promise<void>((resolve) => {
    bus.dispatchEvent(new CustomEvent<Cmd>("cmd", { detail: { ...cmd, resolve } as Cmd }));
  }), [bus]);
  const register = useCallback((id: string) => { void send({ k: "register", id }); }, [send]);
  const act = useCallback((id: string, e: PjEvent) => { void send({ k: "act", id, e }); }, [send]);
  const markSeen = useCallback((id: string) => { void send({ k: "seen", id }); }, [send]);
  const discard = useCallback((id: string) => send({ k: "discard", id }), [send]);

  const value = useMemo<PayjoinSessionsValue>(() => {
    const sessions = [...views.values()].sort((a, b) => a.lock.createdAt - b.lock.createdAt);
    return {
      sessions,
      openCount: sessions.filter((s) => !(isOutcome(s.screen) && s.lock.seenAt !== undefined)).length,
      status, corrupt, register, act, markSeen, discard,
    };
  }, [views, status, corrupt, register, act, markSeen, discard]);

  return createElement(Ctx.Provider, { value }, children);
}

const EMPTY: PayjoinSessionsValue = {
  sessions: [], openCount: 0, status: "ok", corrupt: [],
  register: () => {}, act: () => {}, markSeen: () => {}, discard: async () => {},
};

export function usePayjoinSessions(): PayjoinSessionsValue {
  return useContext(Ctx) ?? EMPTY;
}
