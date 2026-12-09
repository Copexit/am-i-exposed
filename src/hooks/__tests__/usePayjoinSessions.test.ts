// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { deleteIdb } from "@/lib/platform";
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
  it("StoreUnavailable: status unavailable, not an empty list", async () => {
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

  it("the lease holder applies an act sent by another tab, and mirrors the result", async () => {
    await payjoinStore().create(session());
    const p = parkedEngine();
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ loadEngine: async () => p.engine })) });
    await waitFor(() => expect(p.resume).toHaveBeenCalled());
    const tab = otherTab();
    tab.post({ type: "act", id: "s1", e: { t: "stop" } });
    await waitFor(() => expect(result.current.sessions[0]!.screen).toBe("stop"));
    expect((await payjoinStore().open()).records[0]!.lock.state).toBe("stopped");
    await waitFor(() => expect(tab.got.some((m) => m.type === "state" && m.screen === "stop")).toBe(true));
    tab.close();
  });

  it("a tab without the lease sends its act to the holder and mirrors the holder's state", async () => {
    await payjoinStore().create(session());
    const loadEngine = vi.fn(async () => parkedEngine().engine);
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps({ loadEngine, acquireLease: async () => null })) });
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    const tab = otherTab();
    act(() => result.current.act("s1", { t: "stop" }));
    await waitFor(() => expect(tab.got).toContainEqual({ type: "act", id: "s1", e: { t: "stop" } }));
    // Not applied here: the holder does it
    expect((await payjoinStore().open()).records[0]!.lock.state).toBe("waiting");
    expect(loadEngine).not.toHaveBeenCalled();
    const lock = { ...session().lock, state: "stopped" as const, stopKind: "stop" as const };
    tab.post({ type: "state", id: "s1", lock, screen: "stop" });
    await waitFor(() => expect(result.current.sessions[0]!.screen).toBe("stop"));
    tab.close();
  });

  it("markSeen records the shown outcome", async () => {
    await payjoinStore().create({ ...session(), lock: { ...session().lock, state: "paid-fallback" } });
    const { result } = renderHook(() => usePayjoinSessions(), { wrapper: wrap(deps()) });
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    expect(result.current.openCount).toBe(1);
    act(() => result.current.markSeen("s1"));
    await waitFor(() => expect(result.current.openCount).toBe(0));
    expect((await payjoinStore().open()).records[0]!.lock.seenAt).toBeDefined();
  });

  it("lists unreadable records and discards one on request", async () => {
    const discardCorrupt = vi.fn(async (_id: string) => {});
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
});
