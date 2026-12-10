// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { createElement, useEffect, type ReactNode } from "react";
import * as btc from "@scure/btc-signer";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import { deleteIdb, PAYJOIN_USED_KEY } from "@/lib/platform";
import { payjoinStore, StoreUnavailable, type PayjoinLock, type PayjoinProgress, type PayjoinStore } from "@/lib/payjoin/store";
import type { ChannelMsg } from "@/lib/payjoin/lease";
import { createFakeEngine } from "@/lib/payjoin/__tests__/fake-engine";
import { PayjoinSessionsProvider, usePayjoinSessions, type ProviderDeps } from "../usePayjoinSessions";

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

function deps(over: Partial<ProviderDeps> = {}): Partial<ProviderDeps> {
  return {
    store: payjoinStore(),
    loadEngine: async () => parkedEngine().engine,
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
afterEach(() => cleanup());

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
});
