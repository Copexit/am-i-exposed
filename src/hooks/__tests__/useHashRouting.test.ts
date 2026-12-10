// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, cleanup, act } from "@testing-library/react";

const net = vi.hoisted(() => ({ apiReady: false }));
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => net }));
const run = vi.hoisted(() => ({ query: null as string | null, setHash: null as null | ReturnType<typeof vi.fn> }));
vi.mock("@/hooks/useWalletAnalysis", async (orig) => ({
  ...(await orig<typeof import("@/hooks/useWalletAnalysis")>()),
  activeWalletQuery: () => run.query,
}));
vi.mock("@/lib/hash-nav", async (orig) => {
  const real = await orig<typeof import("@/lib/hash-nav")>();
  run.setHash = vi.fn(real.setHash);
  return { ...real, setHash: run.setHash };
});

import { useHashRouting } from "../useHashRouting";
import { bookmarkStore } from "../useBookmarks";
import { enableLock, lockNow, rememberSessionWallet, vaultStore } from "../walletVault";
import { walletHash } from "../useHashRouting";
import { placeholderFor } from "@/lib/backup/wallet-vault";
import { ZPUB } from "@/lib/wallet/__tests__/fake-chain";
import { setHash } from "@/lib/hash-nav";

const TXID = "a".repeat(64);
const XPUB_OTHER = "xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8";

afterEach(() => {
  cleanup();
  run.query = null;
  window.history.replaceState(null, "", "/");
});

function makeCallbacks() {
  return {
    analyze: vi.fn(), walletAnalyze: vi.fn(), reset: vi.fn(), walletReset: vi.fn(),
    isThirdPartyApi: true, setPendingXpub: vi.fn(), setPendingLocked: vi.fn(), setSessionWalletGone: vi.fn(), setConnect: vi.fn(),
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

  describe("placeholder hash", () => {
    const SAFE = /^(xpub=wallet-locked:[0-9a-f]{16}(&session=1)?|connect.*|tx=.*|addr=.*|)$/;
    const fresh = () => { localStorage.clear(); bookmarkStore.remove(); vaultStore.remove(); lockNow(); net.apiReady = true; run.setHash?.mockClear(); };
    const written = () => run.setHash!.mock.calls.map((c) => String(c[0]));

    it("no setHash call ever contains the xpub (raw link, return to a running scan, wallet watch)", () => {
      fresh();
      // A raw #xpub= link
      window.history.replaceState(null, "", `/#xpub=${ZPUB}`);
      renderHook(() => useHashRouting({ ...makeCallbacks(), isThirdPartyApi: false }));
      cleanup();
      // Back on Scan with a scan still running
      window.history.replaceState(null, "", "/");
      run.query = ZPUB;
      renderHook(() => useHashRouting(makeCallbacks()));
      // The wallet watch's notification opens its wallet through the same hash
      const watch = walletHash(ZPUB);
      expect(written().length).toBeGreaterThanOrEqual(2);
      for (const h of [...written(), watch, window.location.hash.slice(1)]) {
        expect(h).toMatch(SAFE);
        expect(h).not.toContain(ZPUB);
      }
    });

    it("a raw #xpub= link is replaced in place and the scan runs", () => {
      fresh();
      window.history.replaceState(null, "", "/#tx=" + TXID);
      window.history.pushState(null, "", `/#xpub=${ZPUB}`);
      const length = window.history.length;
      const callbacks = { ...makeCallbacks(), isThirdPartyApi: false };
      renderHook(() => useHashRouting(callbacks));
      expect(window.location.hash).toBe(`#xpub=${placeholderFor(ZPUB)}`);
      expect(window.history.length).toBe(length);
      expect(run.setHash).toHaveBeenCalledWith(`xpub=${placeholderFor(ZPUB)}`, { replace: true });
      // The scan of the key runs once; the replacement is not handled as a second navigation
      expect(callbacks.walletAnalyze).toHaveBeenCalledTimes(1);
      expect(callbacks.walletAnalyze).toHaveBeenCalledWith(ZPUB, undefined, undefined, { persist: true });
      expect(callbacks.setSessionWalletGone).not.toHaveBeenCalledWith(true);
    });

    it("a raw session-only link keeps &session=1 next to its placeholder and does not save", () => {
      fresh();
      window.history.replaceState(null, "", `/#xpub=${ZPUB}&session=1`);
      const callbacks = { ...makeCallbacks(), isThirdPartyApi: false };
      renderHook(() => useHashRouting(callbacks));
      expect(window.location.hash).toBe(`#xpub=${placeholderFor(ZPUB)}&session=1`);
      expect(callbacks.walletAnalyze).toHaveBeenCalledWith(ZPUB, undefined, undefined, { persist: false });
    });

    it("a raw link's other params stay byte for byte; only the xpub value is replaced", () => {
      fresh();
      const rest = "rank=least-change&coins=ab%3A0,cd%3A1&absorb=500&to=bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu";
      window.history.replaceState(null, "", `/#xpub=${ZPUB}&${rest}`);
      renderHook(() => useHashRouting({ ...makeCallbacks(), isThirdPartyApi: false }));
      expect(window.location.hash).toBe(`#xpub=${placeholderFor(ZPUB)}&${rest}`);
    });

    it("return to a running scan after Lock now does not put a locked bookmark's key back in this tab's memory", async () => {
      fresh();
      bookmarkStore.set([{ input: ZPUB, type: "wallet", grade: "C", score: 50, savedAt: 1, scriptType: "p2wpkh", network: "mainnet" }]);
      expect(await enableLock("correct horse battery")).toBe(true);
      lockNow();
      window.history.replaceState(null, "", "/");
      run.query = ZPUB;
      const callbacks = makeCallbacks();
      renderHook(() => useHashRouting(callbacks));
      expect(window.location.hash).toBe(`#xpub=${placeholderFor(ZPUB)}`);
      // The placeholder does not resolve without the password
      expect(callbacks.setPendingLocked).toHaveBeenCalledWith(placeholderFor(ZPUB));
      vaultStore.remove(); lockNow();
    }, 30_000);

    it("an unknown placeholder with no vault shows the session notice, not the password prompt", () => {
      fresh();
      window.history.replaceState(null, "", `/#xpub=${placeholderFor(ZPUB)}`);
      const callbacks = makeCallbacks();
      const { result } = renderHook(() => useHashRouting(callbacks));
      expect(callbacks.setSessionWalletGone).toHaveBeenCalledWith(true);
      expect(callbacks.setPendingLocked).not.toHaveBeenCalled();
      expect(callbacks.walletAnalyze).not.toHaveBeenCalled();
      expect(result.current.pendingHash).toBe(false);
      // Any later navigation clears the notice
      act(() => { setHash(`tx=${TXID}`); });
      expect(callbacks.setSessionWalletGone).toHaveBeenLastCalledWith(false);
    });

    it("an unknown placeholder with a locked vault asks for the password", async () => {
      fresh();
      bookmarkStore.set([{ input: XPUB_OTHER, type: "wallet", grade: "C", score: 50, savedAt: 1, scriptType: "p2wpkh", network: "mainnet" }]);
      expect(await enableLock("correct horse battery")).toBe(true);
      lockNow();
      window.history.replaceState(null, "", `/#xpub=${placeholderFor(ZPUB)}`);
      const callbacks = makeCallbacks();
      renderHook(() => useHashRouting(callbacks));
      expect(callbacks.setPendingLocked).toHaveBeenCalledWith(placeholderFor(ZPUB));
      expect(callbacks.setSessionWalletGone).not.toHaveBeenCalledWith(true);
      vaultStore.remove(); lockNow();
    }, 30_000);

    it("a clear bookmark's placeholder scans its key and saves", () => {
      fresh();
      bookmarkStore.set([{ input: ZPUB, type: "wallet", grade: "C", score: 50, savedAt: 1, scriptType: "p2wpkh", network: "mainnet" }]);
      window.history.replaceState(null, "", `/#xpub=${placeholderFor(ZPUB)}`);
      const callbacks = { ...makeCallbacks(), isThirdPartyApi: false };
      renderHook(() => useHashRouting(callbacks));
      expect(callbacks.walletAnalyze).toHaveBeenCalledWith(ZPUB, undefined, undefined, { persist: true });
    });

    it("a reload of a session-only tab never saves: a saved wallet's &session=1 hash scans without saving, an unsaved one is gone", () => {
      fresh();
      bookmarkStore.set([{ input: ZPUB, type: "wallet", grade: "C", score: 50, savedAt: 1, scriptType: "p2wpkh", network: "mainnet" }]);
      window.history.replaceState(null, "", `/#xpub=${placeholderFor(ZPUB)}&session=1`);
      const saved = { ...makeCallbacks(), isThirdPartyApi: false };
      renderHook(() => useHashRouting(saved));
      expect(saved.walletAnalyze).toHaveBeenCalledWith(ZPUB, undefined, undefined, { persist: false });
      cleanup();

      // No bookmark, and the reload emptied this tab's memory (Lock now empties it the same way)
      bookmarkStore.remove(); lockNow();
      const gone = { ...makeCallbacks(), isThirdPartyApi: false };
      renderHook(() => useHashRouting(gone));
      expect(gone.walletAnalyze).not.toHaveBeenCalled();
      expect(gone.setSessionWalletGone).toHaveBeenCalledWith(true);
    });

    it("a placeholder only this tab knows goes by how this tab scanned it, and never defaults to saving", () => {
      fresh();
      const ph = rememberSessionWallet(ZPUB);
      window.history.replaceState(null, "", `/#xpub=${ph}`);
      const callbacks = { ...makeCallbacks(), isThirdPartyApi: false };
      renderHook(() => useHashRouting(callbacks));
      // walletAnalyze is mocked: this tab never recorded how it scanned the key
      expect(callbacks.walletAnalyze).toHaveBeenCalledWith(ZPUB, undefined, undefined, { persist: false });
    });
  });
});
