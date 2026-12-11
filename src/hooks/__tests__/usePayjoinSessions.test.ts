// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { createElement, useEffect, type ReactNode } from "react";
import * as btc from "@scure/btc-signer";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import { deleteIdb, PAYJOIN_USED_KEY } from "@/lib/platform";
import { payjoinStore, StoreUnavailable, type PayjoinLock, type PayjoinProgress, type PayjoinStore, type ReceiveLock, type ReceiveProgress } from "@/lib/payjoin/store";
import type { ChannelMsg } from "@/lib/payjoin/lease";
import { createFakeEngine } from "@/lib/payjoin/__tests__/fake-engine";
import { createFakeReceiveEngine } from "@/lib/payjoin/receive/__tests__/fake-receive-engine";
import type { ReceiveEngine } from "@/lib/payjoin/receive/engine";
import type { ReceiveDeps } from "@/lib/payjoin/receive/runner";
import { RELAYS } from "@/lib/payjoin/relays";
import type { WalletKey } from "@/lib/wallet/psbt-builder";
import {
  hasReceiveWallet, PayjoinSessionsProvider, receiveBroadcastResult, receiveWalletsChanged, registerReceiveWallet, showingReceive, usePayjoinSessions,
  type ProviderDeps,
} from "../usePayjoinSessions";
import { PayjoinEngineError } from "@/lib/payjoin/engine-error";
import type { OriginalInfo } from "@/lib/payjoin/receive/types";

/** Set by a test: replaces runReceive (the real one otherwise) to play the runner's writes. */
const rx = vi.hoisted(() => ({ fake: null as null | ((id: string, deps: ReceiveDeps, signal: AbortSignal) => Promise<void>) }));
vi.mock("@/lib/payjoin/receive/runner", async (orig) => {
  const m = await orig<typeof import("@/lib/payjoin/receive/runner")>();
  return { ...m, runReceive: (id: string, deps: ReceiveDeps, signal: AbortSignal) => (rx.fake ?? m.runReceive)(id, deps, signal) };
});

/** The platform's OS notification helper, as the provider's default */
const plat = vi.hoisted(() => ({ notify: null as null | (() => Promise<void>) }));
vi.mock("@/lib/platform", async (orig) => {
  const m = await orig<typeof import("@/lib/platform")>();
  plat.notify = vi.fn(async () => {});
  return { ...m, notifySignatureNeeded: () => plat.notify!() };
});

/** Native plugin calls (Tauri invoke): none may go out while the Android app is hidden */
const tauri = vi.hoisted(() => ({ invoke: vi.fn(async (..._a: unknown[]) => undefined) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));

const T0 = Date.now();
function session(id = "s1"): { lock: PayjoinLock; progress: PayjoinProgress } {
  return {
    lock: {
      id, network: "signet", outpoints: [`${"a".repeat(64)}:0`], recipient: { address: "tb1qrecipient", amount: 10_000 },
      mailboxHash: id.padEnd(64, "0"), originalTx: "0200", originalTxid: "0".repeat(64),
      state: "waiting", createdAt: T0, expiresAt: T0 + 86_400_000, updatedAt: T0, attemptedAt: T0,
    },
    progress: {
      id, uri: "bitcoin:tb1qrecipient?pj=https://example.invalid/AB", relay: "https://pj.benalleng.com",
      options: { feeContribution: 0, lockOutput: true, feeRate: 2 },
      inputs: [{ outpoint: `${"a".repeat(64)}:0`, chain: 0, index: 1, value: 50_000 }], events: ["start", "posted"], engineVersion: "1",
    },
  };
}

/** An engine whose relay request never comes back: the runner stays parked, nothing is polled. */
function parkedEngine() {
  const resume = vi.fn(async () => "polling" as const);
  return { resume, engine: createFakeEngine({ resume, nextRequest: () => new Promise(() => {}) }) };
}

const RX_ADDRESS = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
function receiveRec(id = "r1", over: Partial<ReceiveLock> = {}): { lock: ReceiveLock; progress: ReceiveProgress } {
  return {
    lock: {
      role: "receive", id, network: "mainnet", walletId: "w1", address: RX_ADDRESS, directory: RELAYS[0]!,
      uri: `bitcoin:${RX_ADDRESS}?pj=${RELAYS[0]}/M`, mailboxHash: "ab".repeat(32), state: "open", keySource: "bundled",
      createdAt: T0 + 1, expiresAt: T0 + 86_400_000, updatedAt: T0, ...over,
    },
    progress: { id, events: ["created"], engineVersion: "1" },
  };
}

/** A receive engine whose relay request never comes back: the runner stays parked in its first poll. */
function parkedRx() {
  const recvResume = vi.fn(async (_id: string, _events: string[]) => ({ state: "polling" as const, fallbackTxHex: null }));
  return { recvResume, engine: createFakeReceiveEngine({ recvResume, recvNextRequest: () => new Promise(() => {}) }) };
}

/** Parks until the run is aborted (provider unmounted). */
const untilAborted = (signal: AbortSignal) => new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));

function deps(over: Partial<ProviderDeps> = {}): Partial<ProviderDeps> {
  return {
    store: payjoinStore(),
    loadEngine: async () => parkedEngine().engine,
    loadReceiveEngine: async () => parkedRx().engine,
    addressTxs: async () => [],
    outspends: async () => [{ spent: false }],
    txStatus: async () => "not-found",
    relayPost: async () => ({ status: 200, bodyB64: "" }),
    now: () => Date.now(),
    visible: () => true,
    ...over,
  };
}

function wrap(d: Partial<ProviderDeps>) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(PayjoinSessionsProvider, { deps: d }, children);
  };
}

/** A raw end of the tabs' channel, as another tab would hold it. */
function otherTab() {
  const got: ChannelMsg[] = [];
  const ch = new BroadcastChannel("aie-payjoin");
  ch.onmessage = (e: MessageEvent<ChannelMsg>) => got.push(e.data);
  return { got, post: (m: ChannelMsg) => ch.postMessage(m), close: () => ch.close() };
}

beforeEach(async () => {
  vi.stubEnv("NEXT_PUBLIC_DESKTOP", "");
  localStorage.clear();
  await deleteIdb("aie-payjoin");
});
afterEach(() => {
  cleanup();
  rx.fake = null;
});

describe("usePayjoinSessions", () => {
  it("never used Payjoin (no flag): the store is not opened and nothing reads as untracked, even when it is broken", async () => {
    const open = vi.fn(() => Promise.reject(new StoreUnavailable()));
    const store = { ...payjoinStore(), open } as PayjoinStore;
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ store })) });
    await new Promise((r) => setTimeout(r, 400));
    expect(open).not.toHaveBeenCalled();
    expect(result.current.status).toBe("ok");
    expect(indexedDB.databases ? (await indexedDB.databases()).some((d) => d.name === "aie-payjoin") : false).toBe(false);
  });

  it("store.create sets the used flag", async () => {
    await payjoinStore().create(session());
    expect(localStorage.getItem(PAYJOIN_USED_KEY)).toBe("1");
  });

  it("register opens the store without the flag", async () => {
    const open = vi.fn(() => payjoinStore().open());
    const store = { ...payjoinStore(), open } as PayjoinStore;
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ store })) });
    await new Promise((r) => setTimeout(r, 30));
    expect(open).not.toHaveBeenCalled();
    act(() => result.current.register("s9"));
    await waitFor(() => expect(open).toHaveBeenCalled());
  });

  it("StoreUnavailable: status unavailable, not an empty list", async () => {
    localStorage.setItem(PAYJOIN_USED_KEY, "1");
    const store = { ...payjoinStore(), open: () => Promise.reject(new StoreUnavailable()) } as PayjoinStore;
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ store })) });
    await waitFor(() => expect(result.current.status).toBe("unavailable"));
    expect(result.current.sessions).toEqual([]);
  });

  it("no record: the engine is never loaded", async () => {
    const loadEngine = vi.fn(async () => parkedEngine().engine);
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ loadEngine })) });
    await waitFor(() => expect(result.current.status).toBe("ok"));
    await new Promise((r) => setTimeout(r, 30));
    expect(loadEngine).not.toHaveBeenCalled();
  });

  it("loads open sessions at start-up and runs each once, however often it is registered", async () => {
    await payjoinStore().create(session());
    const p = parkedEngine();
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ loadEngine: async () => p.engine })) });
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    act(() => { result.current.register("s1"); result.current.register("s1"); });
    await waitFor(() => expect(p.resume).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    expect(p.resume).toHaveBeenCalledTimes(1);
    expect(result.current.openCount).toBe(1);
    expect(result.current.sessions[0]!.screen).toBe("waiting");
  });

  it("a second provider in the same tab does not start a second runner", async () => {
    await payjoinStore().create(session());
    const p = parkedEngine();
    const d = deps({ loadEngine: async () => p.engine });
    const a = renderHook(() => usePayjoinSessions(), { wrapper: wrap(d) });
    const b = renderHook(() => usePayjoinSessions(), { wrapper: wrap(d) });
    await waitFor(() => expect(a.result.current.sessions).toHaveLength(1));
    await waitFor(() => expect(b.result.current.sessions).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(p.resume).toHaveBeenCalledTimes(1);
  });

  it("register hands a new session to the runner", async () => {
    const p = parkedEngine();
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ loadEngine: async () => p.engine })) });
    await waitFor(() => expect(result.current.status).toBe("ok"));
    await payjoinStore().create(session("s2"));
    act(() => result.current.register("s2"));
    await waitFor(() => expect(result.current.sessions.map((s) => s.lock.id)).toEqual(["s2"]));
    await waitFor(() => expect(p.resume).toHaveBeenCalledTimes(1));
  });

  it("a write from another tab wakes the holder's runner at once", async () => {
    await payjoinStore().create({ ...session(), lock: { ...session().lock, state: "stopped", stopKind: "stop" } });
    const outspends = vi.fn(async () => [{ spent: false }]);
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ outspends })) });
    // Watch-only session: the runner checks the chain, then sleeps 60 s
    await waitFor(() => expect(outspends).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    const tab = otherTab();
    tab.post({ type: "wake", id: "s1" });
    // Woken: the next cycle runs now, not in 60 s (the chain check is throttled, the reload is not)
    const s0 = (await payjoinStore().open()).records[0]!;
    await payjoinStore().transition("s1", s0.lock.updatedAt, { state: "waiting", stopKind: undefined });
    tab.post({ type: "wake", id: "s1" });
    await waitFor(() => expect(result.current.sessions[0]!.screen).toBe("waiting"));
    tab.close();
  });

  it("a tab without the lease applies its act with the compare-and-set and wakes the holder", async () => {
    await payjoinStore().create(session());
    const loadEngine = vi.fn(async () => parkedEngine().engine);
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ loadEngine, acquireLease: async () => null })) });
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    const tab = otherTab();
    let out: Awaited<ReturnType<typeof result.current.act>> = null;
    await act(async () => { out = await result.current.act("s1", { t: "stop" }); });
    expect(out!.screen).toBe("stop");
    expect((await payjoinStore().open()).records[0]!.lock.state).toBe("stopped");
    await waitFor(() => expect(tab.got).toContainEqual({ type: "wake", id: "s1" }));
    expect(loadEngine).not.toHaveBeenCalled();
    // The holder's state is mirrored
    const lock = { ...session().lock, state: "waiting" as const };
    tab.post({ type: "state", id: "s1", lock, screen: "waiting" });
    await waitFor(() => expect(result.current.sessions[0]!.screen).toBe("waiting"));
    tab.close();
  });

  it("a Stop while the holder's engine is still loading is applied", async () => {
    await payjoinStore().create(session());
    let release: (e: ReturnType<typeof parkedEngine>["engine"]) => void = () => {};
    const p = parkedEngine();
    const loadEngine = vi.fn(() => new Promise<typeof p.engine>((r) => { release = r; }));
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ loadEngine })) });
    await waitFor(() => expect(loadEngine).toHaveBeenCalled());
    let out: Awaited<ReturnType<typeof result.current.act>> = null;
    await act(async () => { out = await result.current.act("s1", { t: "stop" }); });
    expect(out!.lock.state).toBe("stopped");
    release(p.engine);
    await new Promise((r) => setTimeout(r, 30));
    expect((await payjoinStore().open()).records[0]!.lock.state).toBe("stopped");
    expect(p.resume).not.toHaveBeenCalled(); // stopped: nothing to poll
  });

  it("await act(signed) resolves after the write, with payjoinTxid", async () => {
    await payjoinStore().create({ ...session(), lock: { ...session().lock, state: "proposal" } });
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps()) });
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    const tx = new btc.Transaction({ allowUnknownOutputs: true });
    tx.addInput({ txid: "a".repeat(64), index: 0 });
    tx.addOutput({ script: btc.p2wpkh(hexToBytes("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798")).script, amount: 40_000n });
    const hex = bytesToHex(tx.toBytes(true, false));
    let out: Awaited<ReturnType<typeof result.current.act>> = null;
    await act(async () => { out = await result.current.act("s1", { t: "signed", tx: hex }); });
    expect(out!.lock.payjoinTxid).toBe(tx.id);
    expect((await payjoinStore().open()).records[0]!.progress!.signedPayjoin).toBe(hex);
  });

  it("calls made in a child's mount effect (before the provider attaches) are queued, not lost", async () => {
    await payjoinStore().create(session());
    const p = parkedEngine();
    const results: unknown[] = [];
    function Child() {
      const pj = usePayjoinSessions();
      useEffect(() => {
        pj.register("s1");
        void pj.act("s1", { t: "stop" }).then((v) => results.push(v?.screen));
        // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on mount
      }, []);
      return null;
    }
    render(createElement(PayjoinSessionsProvider, { deps: deps({ loadEngine: async () => p.engine }) }, createElement(Child)));
    await waitFor(() => expect(results).toEqual(["stop"]));
    expect((await payjoinStore().open()).records[0]!.lock.state).toBe("stopped");
  });

  it("a seen not-sent session no longer counts as open", async () => {
    await payjoinStore().create({ ...session(), lock: { ...session().lock, state: "stopped", stopKind: "not-sent" } });
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps()) });
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    expect(result.current.openCount).toBe(1);
    await act(() => result.current.markSeen("s1"));
    expect(result.current.openCount).toBe(0);
  });

  it("seen while confirming, then confirmed: the records go, the paid state stays listed (closed)", async () => {
    const PJ = "b".repeat(64);
    // Its own id: a lease of an earlier test's "s1" cannot hold it up
    await payjoinStore().create({ ...session("s9"), lock: { ...session("s9").lock, state: "confirming", sent: "payjoin", payjoinTxid: PJ, seenAt: T0 } });
    const outspends = async () => [{ spent: true, txid: PJ, vin: 0, status: { confirmed: true } }];
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ outspends })) });
    await waitFor(async () => expect((await payjoinStore().open()).records).toHaveLength(0), { timeout: 5000 });
    await waitFor(() => expect(result.current.sessions[0]?.lock.state).toBe("paid-payjoin"), { timeout: 5000 });
    expect(result.current.openCount).toBe(0);
  });

  it("markSeen records the shown outcome", async () => {
    await payjoinStore().create({ ...session(), lock: { ...session().lock, state: "paid-fallback" } });
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps()) });
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    expect(result.current.openCount).toBe(1);
    await act(() => result.current.markSeen("s1"));
    expect(result.current.openCount).toBe(0);
    expect((await payjoinStore().open()).records[0]!.lock.seenAt).toBeDefined();
  });

  it("lists unreadable records and discards one on request", async () => {
    const discardCorrupt = vi.fn(async (_id: string) => {});
    localStorage.setItem(PAYJOIN_USED_KEY, "1");
    let corrupt = ["bad"];
    const store = {
      ...payjoinStore(),
      open: async () => ({ records: [], corrupt }),
      discardCorrupt: async (id: string) => { await discardCorrupt(id); corrupt = []; },
    } as PayjoinStore;
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ store })) });
    await waitFor(() => expect(result.current.corrupt).toEqual(["bad"]));
    await act(() => result.current.discard("bad"));
    expect(discardCorrupt).toHaveBeenCalledWith("bad");
    expect(result.current.corrupt).toEqual([]);
  });

  describe("chainCheck (a Payjoin broadcast was rejected or its result is unknown)", () => {
    const PJ_TXID = "b".repeat(64);
    const signed = () => ({ ...session(), lock: { ...session().lock, state: "signed" as const, payjoinTxid: PJ_TXID } });
    const spentBy = (txid: string) => async () => [{ spent: true, txid, vin: 0, status: { confirmed: false } }];

    it("the original spent our coins: recorded through the machine, paid normally (confirming)", async () => {
      await payjoinStore().create(signed());
      const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ outspends: spentBy("0".repeat(64)) })) });
      await waitFor(() => expect(result.current.sessions).toHaveLength(1));
      let got: string | undefined;
      await act(async () => { got = await result.current.chainCheck("s1"); });
      expect(got).toBe("original");
      const lock = (await payjoinStore().open()).records[0]!.lock;
      expect(lock).toMatchObject({ state: "confirming", sent: "original" });
      await waitFor(() => expect(result.current.sessions[0]!.screen).toBe("paid-fallback"));
    });

    it("the Payjoin spent them: confirming", async () => {
      await payjoinStore().create(signed());
      const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ outspends: spentBy(PJ_TXID) })) });
      await waitFor(() => expect(result.current.sessions).toHaveLength(1));
      let got: string | undefined;
      await act(async () => { got = await result.current.chainCheck("s1"); });
      expect(got).toBe("payjoin");
      expect((await payjoinStore().open()).records[0]!.lock).toMatchObject({ state: "confirming", sent: "payjoin" });
    });

    it("nothing spent: none, and nothing written; a backend error: error", async () => {
      await payjoinStore().create(signed());
      const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps()) });
      await waitFor(() => expect(result.current.sessions).toHaveLength(1));
      let got: string | undefined;
      await act(async () => { got = await result.current.chainCheck("s1"); });
      expect(got).toBe("none");
      expect((await payjoinStore().open()).records[0]!.lock.state).toBe("signed");
      cleanup();
      const r2 = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ outspends: async () => { throw new Error("down"); } })) });
      await waitFor(() => expect(r2.result.current.sessions).toHaveLength(1));
      await act(async () => { got = await r2.result.current.chainCheck("s1"); });
      expect(got).toBe("error");
    });
  });

  describe("receive sessions", () => {
    it("a stored receive record resumes at start-up and its runner starts, once however often the store is read", async () => {
      await payjoinStore().createReceive(receiveRec());
      const p = parkedRx();
      const loadReceiveEngine = vi.fn(async () => p.engine);
      const d = deps({ loadReceiveEngine });
      const a = renderHook(() => usePayjoinSessions(), { wrapper: wrap(d) });
      // A second provider in the same tab (double mount): no second runner
      const b = renderHook(() => usePayjoinSessions(), { wrapper: wrap(d) });
      await waitFor(() => expect(a.result.current.receives).toHaveLength(1));
      expect(a.result.current.receives[0]!.screen).toBe("connecting");
      expect(a.result.current.sessions).toEqual([]);
      expect(a.result.current.openCount).toBe(1);
      await waitFor(() => expect(p.recvResume).toHaveBeenCalledWith("r1", ["created"]));
      await waitFor(() => expect(b.result.current.receives).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 50));
      expect(p.recvResume).toHaveBeenCalledTimes(1);
    });

    it("one send and one receive count as two", async () => {
      await payjoinStore().create(session());
      await payjoinStore().createReceive(receiveRec());
      const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps()) });
      await waitFor(() => expect(result.current.openCount).toBe(2));
      expect(result.current.sessions.map((s) => s.lock.id)).toEqual(["s1"]);
      expect(result.current.receives.map((r) => r.lock.id)).toEqual(["r1"]);
    });

    it("entering sign with its receive screen closed asks for the OS notification; with the screen up it does not", async () => {
      rx.fake = async (id, d, signal) => {
        const { loadReceive } = await import("@/lib/payjoin/receive/runner");
        const r = (await loadReceive(d.store, id))!;
        d.onChange?.({ ...r, lock: { ...r.lock, state: "sign", updatedAt: r.lock.updatedAt + 1 } });
        await untilAborted(signal);
      };
      // Their own ids: a lease an earlier test's runner still holds cannot hold them up
      await payjoinStore().createReceive(receiveRec("r3", { state: "contribute" }));
      await payjoinStore().createReceive(receiveRec("r4", { state: "contribute", address: "bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3" }));
      const off = showingReceive("r4");
      const notifySignatureNeeded = vi.fn();
      const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ notifySignatureNeeded })) });
      await waitFor(() => expect(result.current.receives.map((r) => r.screen)).toEqual(["sign", "sign"]));
      expect(notifySignatureNeeded).toHaveBeenCalledTimes(1);
      off();
    });

    it("without an override, entering sign calls the platform's notifySignatureNeeded (a no-op on the web)", async () => {
      rx.fake = async (id, d, signal) => {
        const { loadReceive } = await import("@/lib/payjoin/receive/runner");
        const r = (await loadReceive(d.store, id))!;
        d.onChange?.({ ...r, lock: { ...r.lock, state: "sign", updatedAt: r.lock.updatedAt + 1 } });
        await untilAborted(signal);
      };
      await payjoinStore().createReceive(receiveRec("r12", { state: "contribute" }));
      vi.mocked(plat.notify!).mockClear();
      const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps()) });
      await waitFor(() => expect(result.current.receives[0]?.screen).toBe("sign"));
      expect(plat.notify).toHaveBeenCalledTimes(1);
      // The outcome screen's read of the stored record (amounts before it is marked seen)
      expect((await result.current.receiveRecord("r12"))?.lock.id).toBe("r12");
      expect(await result.current.receiveRecord("nope")).toBeNull();
    });

    it("keeps the record with the highest updatedAt when changes cross", async () => {
      rx.fake = async (id, d, signal) => {
        const { loadReceive } = await import("@/lib/payjoin/receive/runner");
        const r = (await loadReceive(d.store, id))!;
        d.onChange?.({ ...r, lock: { ...r.lock, state: "sign", updatedAt: r.lock.updatedAt + 2 } });
        d.onChange?.({ ...r, lock: { ...r.lock, state: "contribute", updatedAt: r.lock.updatedAt + 1 } });
        await untilAborted(signal);
      };
      await payjoinStore().createReceive(receiveRec("r5", { state: "contribute" }));
      const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps()) });
      await waitFor(() => expect(result.current.receives[0]?.screen).toBe("sign"));
      await new Promise((r) => setTimeout(r, 30));
      expect(result.current.receives[0]!.screen).toBe("sign");
    });

    it("stopReceive: the machine's write is stored and shown", async () => {
      await payjoinStore().createReceive(receiveRec());
      const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps()) });
      await waitFor(() => expect(result.current.receives).toHaveLength(1));
      await act(() => result.current.stopReceive("r1"));
      expect((await payjoinStore().openReceive()).records[0]!.lock).toMatchObject({ state: "ended", endKind: "stopped" });
      await waitFor(() => expect(result.current.receives[0]!.screen).toBe("ended"));
    });

    it("an outcome marked seen leaves the store and stays listed, closed", async () => {
      await payjoinStore().createReceive(receiveRec("r1", { state: "received-plain", paidBy: "c".repeat(64) }));
      const loadReceiveEngine = vi.fn(async () => parkedRx().engine);
      const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ loadReceiveEngine })) });
      await waitFor(() => expect(result.current.receives).toHaveLength(1));
      expect(result.current.openCount).toBe(1);
      // Terminal: nothing to run
      expect(loadReceiveEngine).not.toHaveBeenCalled();
      await act(() => result.current.markReceiveSeen("r1"));
      expect((await payjoinStore().openReceive()).records).toEqual([]);
      expect(result.current.receives[0]!.lock.seenAt).toBeDefined();
      expect(result.current.openCount).toBe(0);
    });

    it("receiveGap refreshes the registered wallet (null when it is not loaded)", async () => {
      const refresh = vi.fn(async () => ({ utxos: [], infos: [], key: {} as WalletKey, frozen: new Set<string>() }));
      const off = registerReceiveWallet("w1", refresh);
      const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps()) });
      let got: Awaited<ReturnType<typeof result.current.receiveGap>> = null;
      await act(async () => { got = await result.current.receiveGap("w1", "signet"); });
      expect(got).toEqual({ run: 0, warn: false });
      expect(refresh).toHaveBeenCalledWith("signet");
      off();
      await act(async () => { got = await result.current.receiveGap("w1", "signet"); });
      expect(got).toBeNull();
    });

    it("receiveSignInput: to_sign, the engine's Original (resumed when this engine lost it), the wallet's refresh and the contribute-time fee ceiling", async () => {
      rx.fake = (_id, _d, signal) => untilAborted(signal);
      const toSign = btoa(String.fromCharCode(...new btc.Transaction().toPSBT()));
      await payjoinStore().createReceive({ ...receiveRec("r7", { state: "sign", address: "bc1qsign7" }), progress: { id: "r7", events: ["e1", "e2"], engineVersion: "1", toSign, maxFeeRate: 30 } });
      const info = { originalPsbtB64: "orig" } as OriginalInfo;
      let lost = true;
      const recvResume = vi.fn(async () => ({ state: "sign" as const, fallbackTxHex: null }));
      const engine = createFakeReceiveEngine({
        recvResume,
        recvOriginal: async () => { if (lost) { lost = false; throw new PayjoinEngineError("unknown-session", "gone"); } return info; },
      });
      const data = { utxos: [], infos: [], key: {} as WalletKey, frozen: new Set<string>() };
      const changed = vi.fn();
      const unsub = receiveWalletsChanged.subscribe(changed);
      const off = registerReceiveWallet("w1", vi.fn(async () => data));
      expect(hasReceiveWallet("w1")).toBe(true);
      expect(changed).toHaveBeenCalledTimes(1);
      const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ loadReceiveEngine: async () => engine, fastest: async () => 1 })) });
      let got: Awaited<ReturnType<typeof result.current.receiveSignInput>> = null;
      await act(async () => { got = await result.current.receiveSignInput("r7"); });
      // The rate stored at contribute (30), not today's fastest (1): a fallen rate never refuses a valid proposal
      expect(got).toEqual({ toSign, original: info, wallet: data, maxFeeRate: 30 });
      expect(recvResume).toHaveBeenCalledWith("r7", ["e1", "e2"]);
      off();
      expect(hasReceiveWallet("w1")).toBe(false);
      expect(changed).toHaveBeenCalledTimes(2);
      unsub();
      // Not loaded: no wallet data; not in sign: nothing
      await act(async () => { got = await result.current.receiveSignInput("r7"); });
      expect(got!.wallet).toBeNull();
      await act(async () => { got = await result.current.receiveSignInput("missing"); });
      expect(got).toBeNull();
      // The stored rate is clamped like any ceiling (1..50 sat/vB)
      const { loadReceive } = await import("@/lib/payjoin/receive/runner");
      const r = (await loadReceive(payjoinStore(), "r7"))!;
      await payjoinStore().transitionReceive("r7", r.lock.updatedAt, {}, { maxFeeRate: 80 });
      await act(async () => { got = await result.current.receiveSignInput("r7"); });
      expect(got!.maxFeeRate).toBe(50);
    });

    it("a Stop written in another tab cuts the request this tab's runner has in flight", async () => {
      await payjoinStore().createReceive(receiveRec("r6", { openedAt: T0 }));
      let relaySignal: AbortSignal | undefined;
      const engine = createFakeReceiveEngine({
        recvResume: async () => ({ state: "polling", fallbackTxHex: null }),
        recvNextRequest: async () => ({ reqId: "q1", url: "https://relay.invalid/", bodyB64: "", contentType: "message/ohttp-req" }),
      });
      const relayPost = vi.fn((_req: unknown, signal?: AbortSignal) => { relaySignal = signal; return new Promise<never>(() => {}); });
      const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ loadReceiveEngine: async () => engine, relayPost })) });
      await waitFor(() => expect(relaySignal).toBeDefined());
      expect(relaySignal!.aborted).toBe(false);
      // The other tab: its own runner module (stopReceive there cuts only its own requests), the store write, then its message
      const r = (await payjoinStore().openReceive()).records.find((x) => x.lock.id === "r6")!;
      const res = await payjoinStore().transitionReceive("r6", r.lock.updatedAt, { state: "ended", endKind: "stopped" });
      if (res.status !== "ok") throw new Error("write");
      const tab = otherTab();
      const lock: ReceiveLock = { ...r.lock, state: "ended", endKind: "stopped", updatedAt: res.updatedAt };
      tab.post({ type: "rx-state", id: "r6", lock, screen: "ended" });
      await waitFor(() => expect(relaySignal!.aborted).toBe(true));
      await waitFor(() => expect(result.current.receives.find((x) => x.lock.id === "r6")?.screen).toBe("ended"));
      expect(relayPost).toHaveBeenCalledTimes(1);
      tab.close();
    });

    it("startReceive on a device that never used Payjoin opens the session, arms the provider and lists it", async () => {
      const recvCreate = vi.fn(async () => ({ events: ["created"], uri: `bitcoin:${RX_ADDRESS}?pj=x`, expiresAt: Math.floor(T0 / 1000) + 86_400, mailboxHash: "cd".repeat(32) }));
      const engine = createFakeReceiveEngine({ recvCreate, recvResume: async () => ({ state: "polling", fallbackTxHex: null }), recvNextRequest: () => new Promise(() => {}) });
      const openReceive = vi.fn(() => payjoinStore().openReceive());
      const store = { ...payjoinStore(), openReceive } as PayjoinStore;
      const { result } = renderHook(() => usePayjoinSessions(), {
        wrapper: wrap(deps({
          store, loadReceiveEngine: async () => engine, engineVersion: async () => "1", random: () => 0,
          keys: { order: ["bundled"], get: async () => "AAAA" },
        })),
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(openReceive).not.toHaveBeenCalled();
      let id = "";
      await act(async () => { id = await result.current.startReceive({ walletId: "w1", network: "mainnet", address: RX_ADDRESS }); });
      expect(recvCreate).toHaveBeenCalledTimes(1);
      expect(openReceive).toHaveBeenCalled();
      await waitFor(() => expect(result.current.receives.map((r) => [r.lock.id, r.screen])).toEqual([[id, "connecting"]]));
      expect(result.current.openCount).toBe(1);
    });

    describe("in the Android app (foreground only)", () => {
      let vis: DocumentVisibilityState = "visible";
      const setVisible = (v: DocumentVisibilityState) => { vis = v; document.dispatchEvent(new Event("visibilitychange")); };
      beforeEach(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => vis });
        vis = "hidden";
      });
      afterEach(() => { vis = "visible"; vi.unstubAllEnvs(); });
      /** The provider as built for the Android app (the target is read when the module loads) */
      async function mobile() {
        vi.resetModules();
        vi.stubEnv("NEXT_PUBLIC_DESKTOP", "1");
        vi.stubEnv("NEXT_PUBLIC_NATIVE_TARGET", "mobile");
        const m = await import("../usePayjoinSessions");
        const wrapper = (d: Partial<ProviderDeps>) => function Wrapper({ children }: { children: ReactNode }) {
          return createElement(m.PayjoinSessionsProvider, { deps: d }, children);
        };
        return { use: m.usePayjoinSessions, wrapper };
      }

      it("hidden: no relay, chain or native plugin request; on return a chain check before the poll; hidden again cuts the request", async () => {
        await payjoinStore().createReceive(receiveRec("m1", { openedAt: T0 }));
        const log: string[] = [];
        let relaySignal: AbortSignal | undefined;
        const engine = createFakeReceiveEngine({
          recvResume: async () => ({ state: "polling", fallbackTxHex: null }),
          recvNextRequest: async () => ({ reqId: "q1", url: "https://relay.invalid/", bodyB64: "", contentType: "message/ohttp-req" }),
        });
        const relayPost = vi.fn((_req: unknown, signal?: AbortSignal) => { log.push("relay"); relaySignal = signal; return new Promise<never>(() => {}); });
        const addressTxs = vi.fn(async () => { log.push("chain"); return []; });
        const notify = vi.fn();
        const { use, wrapper } = await mobile();
        const { result } = renderHook(() => use(), { wrapper: wrapper(deps({ loadReceiveEngine: async () => engine, relayPost, addressTxs, notifySignatureNeeded: notify })) });
        await waitFor(() => expect(result.current.receives.map((r) => r.lock.id)).toEqual(["m1"]));
        await new Promise((r) => setTimeout(r, 100));
        expect(log).toEqual([]);
        expect(tauri.invoke).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();

        act(() => setVisible("visible"));
        await waitFor(() => expect(log).toContain("relay"));
        expect(log).toEqual(["chain", "relay"]);

        act(() => setVisible("hidden"));
        await waitFor(() => expect(relaySignal!.aborted).toBe(true));
        await new Promise((r) => setTimeout(r, 100));
        expect(log).toEqual(["chain", "relay"]);
        expect(tauri.invoke).not.toHaveBeenCalled();
      });

      it("hidden while the signed proposal is being posted: that one post finishes and is stored, then nothing more goes out", async () => {
        await payjoinStore().createReceive(receiveRec("m3", {
          state: "sign", originalTx: "02aa", originalTxid: "cd".repeat(32), senderOutpoints: [`${"e".repeat(64)}:0`],
          originalAt: T0, signDeadline: T0 + 600_000, reservedOutpoint: `${"f".repeat(64)}:1`, payjoinTxid: "ef".repeat(32),
        }));
        const log: string[] = [];
        let relaySignal: AbortSignal | undefined;
        let answer!: (v: { status: number; bodyB64: string }) => void;
        const engine = createFakeReceiveEngine({
          recvResume: async () => ({ state: "posting", fallbackTxHex: null }),
          recvFinalize: async () => ["finalized"],
          recvNextRequest: async () => ({ reqId: "q1", url: "https://relay.invalid/", bodyB64: "", contentType: "message/ohttp-req" }),
          recvProcessResponse: async () => ({ outcome: "posted", eventsAppended: ["posted"] }) as Awaited<ReturnType<ReceiveEngine["recvProcessResponse"]>>,
        });
        const relayPost = vi.fn((_req: unknown, signal?: AbortSignal) => {
          log.push("relay");
          relaySignal = signal;
          return new Promise<{ status: number; bodyB64: string }>((r) => { answer = r; });
        });
        const addressTxs = vi.fn(async () => { log.push("chain"); return []; });
        const { use, wrapper } = await mobile();
        const { result } = renderHook(() => use(), { wrapper: wrapper(deps({ loadReceiveEngine: async () => engine, relayPost, addressTxs })) });
        act(() => setVisible("visible"));
        await waitFor(() => expect(result.current.receives.map((r) => r.lock.state)).toEqual(["sign"]));
        await act(async () => { await result.current.submitSigned("m3", "SIGNED"); });
        await waitFor(() => expect(log).toContain("relay"));

        act(() => setVisible("hidden"));
        await new Promise((r) => setTimeout(r, 50));
        expect(relaySignal!.aborted).toBe(false);
        await act(async () => { answer({ status: 200, bodyB64: "" }); });
        await waitFor(() => expect(result.current.receives[0]!.lock.state).toBe("posted"));
        const sent = log.length;
        await new Promise((r) => setTimeout(r, 100));
        expect(log).toHaveLength(sent);
        expect(tauri.invoke).not.toHaveBeenCalled();
      });

      it("hidden: send runners are still woken (only receive sessions stop)", async () => {
        await payjoinStore().create({ ...session(), lock: { ...session().lock, state: "stopped", stopKind: "stop" } });
        const outspends = vi.fn(async () => [{ spent: false }]);
        const { use, wrapper } = await mobile();
        const { result } = renderHook(() => use(), { wrapper: wrapper(deps({ outspends })) });
        // Watch-only send session: the runner checks the chain, then sleeps 60 s
        await waitFor(() => expect(outspends).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(result.current.sessions).toHaveLength(1));
        const s0 = (await payjoinStore().open()).records[0]!;
        await payjoinStore().transition("s1", s0.lock.updatedAt, { state: "waiting", stopKind: undefined });
        // Woken by the hide: its next cycle runs now, not in 60 s
        act(() => setVisible("hidden"));
        await waitFor(() => expect(result.current.sessions[0]!.screen).toBe("waiting"));
      });

      it("back after the signature window: an address check, then the Original's broadcast, never a poll", async () => {
        await payjoinStore().createReceive(receiveRec("m2", {
          state: "sign", originalTx: "02aa", originalTxid: "cd".repeat(32), senderOutpoints: [`${"e".repeat(64)}:0`],
          originalAt: T0 - 120_000, signDeadline: T0 - 1, reservedOutpoint: `${"f".repeat(64)}:1`, payjoinTxid: "ef".repeat(32),
        }));
        const log: string[] = [];
        const relayPost = vi.fn(async () => { log.push("relay"); return { status: 200, bodyB64: "" }; });
        const addressTxs = vi.fn(async () => { log.push("chain"); return []; });
        const broadcast = vi.fn(async () => { log.push("broadcast"); return "ok" as const; });
        const { use, wrapper } = await mobile();
        const { result } = renderHook(() => use(), { wrapper: wrapper(deps({ relayPost, addressTxs, broadcast })) });
        await waitFor(() => expect(result.current.receives.map((r) => r.lock.id)).toEqual(["m2"]));
        await new Promise((r) => setTimeout(r, 100));
        expect(log).toEqual([]);
        expect(result.current.receives[0]!.lock.state).toBe("sign");

        act(() => setVisible("visible"));
        await waitFor(() => expect(result.current.receives[0]!.lock.state).toBe("confirming"));
        expect(broadcast).toHaveBeenCalledWith("mainnet", "02aa");
        expect(log[0]).toBe("chain");
        expect(log.lastIndexOf("chain")).toBeLessThan(log.indexOf("broadcast"));
        expect(relayPost).not.toHaveBeenCalled();
        expect(tauri.invoke).not.toHaveBeenCalled();
      });
    });

    it("a broadcast the node already has counts as accepted", () => {
      const rejected = (message: string) => ({ kind: "rejected" as const, code: -26, message, reason: "policy" as const });
      expect(receiveBroadcastResult({ kind: "sent", txid: "a", mismatch: false })).toBe("ok");
      expect(receiveBroadcastResult({ kind: "already-confirmed", txid: "a" })).toBe("ok");
      expect(receiveBroadcastResult(rejected("txn-already-in-mempool"))).toBe("ok");
      expect(receiveBroadcastResult(rejected("txn-already-known"))).toBe("ok");
      expect(receiveBroadcastResult(rejected("Transaction already in mempool"))).toBe("ok");
      expect(receiveBroadcastResult(rejected("bad-txns-inputs-missingorspent"))).toBe("rejected");
      expect(receiveBroadcastResult({ kind: "unknown" })).toBe("error");
    });
  });
});
