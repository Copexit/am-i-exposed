// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, cleanup, act } from "@testing-library/react";

const net = vi.hoisted(() => ({ apiReady: false }));
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => net }));

import { useHashRouting } from "../useHashRouting";
import { bookmarkStore } from "../useBookmarks";
import { enableLock, lockNow, vaultStore } from "../walletVault";
import { placeholderFor } from "@/lib/backup/wallet-vault";
import { ZPUB } from "@/lib/wallet/__tests__/fake-chain";
import { setHash } from "@/lib/hash-nav";

const TXID = "a".repeat(64);

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

function makeCallbacks() {
  return {
    analyze: vi.fn(), walletAnalyze: vi.fn(), reset: vi.fn(), walletReset: vi.fn(),
    isThirdPartyApi: true, setPendingXpub: vi.fn(), setPendingLocked: vi.fn(), setConnect: vi.fn(),
  };
}

describe("useHashRouting", () => {
  it("holds the initial hash scan until the network config settles (local probe and Tor)", () => {
    window.history.replaceState(null, "", `/#tx=${TXID}`);
    const callbacks = makeCallbacks();
    net.apiReady = false;
    const { rerender } = renderHook(() => useHashRouting(callbacks));
    expect(callbacks.analyze).not.toHaveBeenCalled();

    net.apiReady = true;
    rerender();
    expect(callbacks.analyze).toHaveBeenCalledTimes(1);
    expect(callbacks.analyze).toHaveBeenCalledWith(TXID);
  });

  it("a locked wallet's placeholder hash asks for the password, never scans the placeholder, and scans the key once unlocked", async () => {
    localStorage.clear(); bookmarkStore.remove(); vaultStore.remove(); lockNow();
    bookmarkStore.set([{ input: ZPUB, type: "wallet", grade: "C", score: 50, savedAt: 1, scriptType: "p2wpkh", network: "mainnet" }]);
    expect(await enableLock("correct horse battery")).toBe(true);
    const ph = placeholderFor(ZPUB);
    net.apiReady = true;

    lockNow();
    window.history.replaceState(null, "", `/#xpub=${ph}`);
    const locked = { ...makeCallbacks(), isThirdPartyApi: false };
    renderHook(() => useHashRouting(locked));
    expect(locked.setPendingLocked).toHaveBeenCalledWith(ph);
    expect(locked.walletAnalyze).not.toHaveBeenCalled();
    cleanup();

    // Unlocked in this tab (enable leaves it unlocked): the key from the vault is scanned
    vaultStore.remove(); bookmarkStore.set([{ input: ZPUB, type: "wallet", grade: "C", score: 50, savedAt: 1, scriptType: "p2wpkh", network: "mainnet" }]);
    await enableLock("correct horse battery");
    const open = { ...makeCallbacks(), isThirdPartyApi: false };
    renderHook(() => useHashRouting(open));
    expect(open.walletAnalyze).toHaveBeenCalledWith(ZPUB, undefined, undefined, { persist: true });
    expect(open.setPendingLocked).not.toHaveBeenCalled();
  }, 30_000);

  it("a session-only #xpub= hash, or a raw key under the wallet lock, scans without saving", async () => {
    localStorage.clear(); bookmarkStore.remove(); vaultStore.remove(); lockNow();
    net.apiReady = true;
    window.history.replaceState(null, "", `/#xpub=${ZPUB}&session=1`);
    const session = { ...makeCallbacks(), isThirdPartyApi: false };
    renderHook(() => useHashRouting(session));
    expect(session.walletAnalyze).toHaveBeenCalledWith(ZPUB, undefined, undefined, { persist: false });
    cleanup();

    // Behind the warning: the confirm keeps it session only
    const warned = makeCallbacks();
    renderHook(() => useHashRouting(warned));
    expect(warned.setPendingXpub).toHaveBeenCalledWith(ZPUB, false);
    cleanup();

    // Lock on, raw key in the hash (no saved wallet's placeholder): no proof it was saved
    expect(await enableLock("correct horse battery")).toBe(true);
    window.history.replaceState(null, "", `/#xpub=${ZPUB}`);
    const raw = { ...makeCallbacks(), isThirdPartyApi: false };
    renderHook(() => useHashRouting(raw));
    expect(raw.walletAnalyze).toHaveBeenCalledWith(ZPUB, undefined, undefined, { persist: false });
    vaultStore.remove(); lockNow();
  }, 30_000);

  it("#connect opens the sheet at the grid", () => {
    window.history.replaceState(null, "", "/#connect");
    net.apiReady = true;
    const callbacks = makeCallbacks();
    renderHook(() => useHashRouting(callbacks));
    expect(callbacks.setConnect).toHaveBeenCalledWith({ deviceId: null, returnHash: "" });
  });

  it("#connect=coldcard-q passes the device id", () => {
    window.history.replaceState(null, "", "/#connect=coldcard-q");
    net.apiReady = true;
    const callbacks = makeCallbacks();
    renderHook(() => useHashRouting(callbacks));
    expect(callbacks.setConnect).toHaveBeenCalledWith({ deviceId: "coldcard-q", returnHash: "" });
  });

  it("#connect does not show the pending-hash loader and does not reset a running wallet scan", () => {
    window.history.replaceState(null, "", "/#connect");
    net.apiReady = false;
    const fresh = makeCallbacks();
    const first = renderHook(() => useHashRouting(fresh));
    expect(first.result.current.pendingHash).toBe(false);
    cleanup();

    window.history.replaceState(null, "", `/#tx=${TXID}`);
    net.apiReady = true;
    const callbacks = makeCallbacks();
    renderHook(() => useHashRouting(callbacks));
    vi.clearAllMocks();
    act(() => { setHash("connect"); });
    expect(callbacks.setConnect).toHaveBeenCalledWith({ deviceId: null, returnHash: `tx=${TXID}` });
    expect(callbacks.reset).not.toHaveBeenCalled();
    expect(callbacks.walletReset).not.toHaveBeenCalled();
    expect(callbacks.analyze).not.toHaveBeenCalled();
    expect(callbacks.walletAnalyze).not.toHaveBeenCalled();
  });

  it("a non-#connect hash change closes the sheet", () => {
    window.history.replaceState(null, "", "/");
    net.apiReady = true;
    const callbacks = makeCallbacks();
    renderHook(() => useHashRouting(callbacks));
    vi.clearAllMocks();
    act(() => { setHash(`addr=bc1qexample`); });
    expect(callbacks.setConnect).toHaveBeenCalledWith(null);
  });

  it("Back from the sheet to the hash it was opened over closes it without re-analyzing", () => {
    window.history.replaceState(null, "", `/#tx=${TXID}`);
    net.apiReady = true;
    const callbacks = makeCallbacks();
    renderHook(() => useHashRouting(callbacks));
    act(() => { setHash("connect"); });
    act(() => { setHash("connect=coldcard-q"); });
    vi.clearAllMocks();
    // Browser Back lands on the result again
    act(() => { setHash(`tx=${TXID}`); });
    expect(callbacks.setConnect).toHaveBeenCalledWith(null);
    expect(callbacks.analyze).not.toHaveBeenCalled();
    expect(callbacks.walletReset).not.toHaveBeenCalled();
    expect(callbacks.reset).not.toHaveBeenCalled();

    // Once closed, a later change to another hash and back analyzes as usual
    act(() => { setHash(`tx=${"b".repeat(64)}`); });
    act(() => { setHash(`tx=${TXID}`); });
    expect(callbacks.analyze).toHaveBeenLastCalledWith(TXID);
  });
});
