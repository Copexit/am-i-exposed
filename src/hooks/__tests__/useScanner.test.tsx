// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

const m = vi.hoisted(() => ({
  analyze: vi.fn(),
  walletReset: vi.fn(),
  walletAnalyze: vi.fn(),
  acked: true,
  setHash: vi.fn(),
  skip: { current: false },
  hr: null as null | { setConnect: (c: { deviceId: string | null; returnHash: string } | null) => void; setPendingXpub: (x: string | null, persist?: boolean) => void },
  act: vi.fn(async () => null),
  persists: new Map<string, boolean>(),
  bookmarks: [] as { input: string; type: string; locked?: boolean }[],
  local: null as null | { payjoin: { claim: { inputs: ("s" | "r")[]; outputs: ("s" | "r")[] }; sessionId: string; sent: "original" | "payjoin" }; txid: string },
}));

vi.mock("@/hooks/useAnalysis", () => ({
  useAnalysis: () => ({
    phase: "idle", query: null, inputType: null, result: null, preSendResult: null, error: null, analyze: m.analyze, reset: vi.fn(),
    localPayjoin: m.local?.payjoin ?? null, txData: m.local ? { txid: m.local.txid } : null,
  }),
}));
vi.mock("@/hooks/usePayjoinSessions", async (orig) => ({
  ...(await orig<typeof import("@/hooks/usePayjoinSessions")>()),
  usePayjoinSessions: () => ({ act: m.act }),
}));
vi.mock("@/hooks/useWalletAnalysis", () => ({
  useWalletAnalysis: () => ({ phase: "idle", reset: m.walletReset, analyze: m.walletAnalyze }),
  walletScanPersists: (q: string) => m.persists.get(q),
  activeWalletQuery: () => null,
}));
vi.mock("@/hooks/useRecentScans", () => ({ useRecentScans: () => ({ addScan: vi.fn() }) }));
vi.mock("@/hooks/useBookmarks", () => ({ useBookmarks: () => ({}), bookmarkStore: { getSnapshot: () => m.bookmarks } }));
vi.mock("@/hooks/useKeyboardNav", () => ({ useKeyboardNav: vi.fn() }));
vi.mock("@/hooks/useHashRouting", async (orig) => ({
  ...(await orig<typeof import("@/hooks/useHashRouting")>()),
  useHashRouting: (cb: NonNullable<typeof m.hr>) => { m.hr = cb; return { pendingHash: null, dismissPendingHash: vi.fn(), skipNextHashChangeRef: m.skip }; },
}));
vi.mock("@/lib/hash-nav", () => ({ setHash: m.setHash }));
vi.mock("@/components/wallet/XpubPrivacyWarning", () => ({ isXpubPrivacyAcked: () => m.acked }));
vi.mock("@/context/NetworkContext", () => ({
  useNetwork: () => ({ network: "mainnet", customApiUrl: null, isUmbrel: false, config: { mempoolBaseUrl: "https://mempool.space/api" } }),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? k }) }));

import { useScanner } from "../useScanner";
import { payjoinHandoff } from "@/hooks/usePayjoinSessions";
import { lockNow, rememberSessionWallet } from "@/hooks/walletVault";
import { placeholderFor } from "@/lib/backup/wallet-vault";

const TXID = "b".repeat(64);
const ZPUB = "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";
const XPUB = "xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8";
const CONNECT = { persist: true, acknowledged: true, source: "connect" } as const;

beforeEach(() => {
  vi.clearAllMocks(); m.skip.current = false; m.local = null; m.acked = true; window.location.hash = "";
  m.persists.clear(); m.bookmarks = []; lockNow();
});

describe("useScanner.handleBroadcastSuccess", () => {
  it("sets the tx hash and starts an awaitIndexing scan", () => {
    const { result } = renderHook(() => useScanner());
    act(() => { result.current.handleBroadcastSuccess(TXID); });
    expect(m.setHash).toHaveBeenCalledWith(`tx=${TXID}`);
    expect(m.skip.current).toBe(true);
    expect(m.walletReset).toHaveBeenCalled();
    expect(m.analyze).toHaveBeenCalledWith(TXID, { awaitIndexing: true });
  });

  it("does not arm the hashchange skip when the hash is already the tx", () => {
    window.location.hash = `#tx=${TXID}`;
    const { result } = renderHook(() => useScanner());
    act(() => { result.current.handleBroadcastSuccess(TXID); });
    expect(m.skip.current).toBe(false);
    expect(m.analyze).toHaveBeenCalledWith(TXID, { awaitIndexing: true });
  });
});

describe("useScanner.handleSubmit payjoin claim", () => {
  it("writes pj next to the txid", () => {
    const { result } = renderHook(() => useScanner());
    act(() => { result.current.handleSubmit(TXID, { pj: "1:sr:rs" }); });
    expect(m.setHash).toHaveBeenCalledWith(`tx=${TXID}&pj=1:sr:rs`);
  });
  it("percent-encodes anything that is not a plain claim", () => {
    const { result } = renderHook(() => useScanner());
    act(() => { result.current.handleSubmit(TXID, { pj: "a&b=c" }); });
    expect(m.setHash).toHaveBeenCalledWith(`tx=${TXID}&pj=a%26b%3Dc`);
  });
  it("a new scan without pj drops it", () => {
    const { result } = renderHook(() => useScanner());
    act(() => { result.current.handleSubmit(TXID, { pj: "1:sr:rs" }); });
    act(() => { result.current.handleSubmit("c".repeat(64)); });
    expect(m.setHash).toHaveBeenLastCalledWith(`tx=${"c".repeat(64)}`);
  });
});

describe("useScanner Payjoin send path", () => {
  const claim = { inputs: ["s", "r"] as ("s" | "r")[], outputs: ["r", "s"] as ("s" | "r")[] };
  const PSBT = "cHNidP8BAA" + "A".repeat(40);

  it("a local payload with opts.payjoin is analyzed with it", () => {
    const { result } = renderHook(() => useScanner());
    const payjoin = { claim, sessionId: "s1", sent: "payjoin" as const };
    act(() => { result.current.handleSubmit(PSBT, { payjoin }); });
    expect(m.analyze).toHaveBeenCalledWith(PSBT, { payjoin });
    expect(m.setHash).not.toHaveBeenCalled();
  });

  it("broadcast success of the Payjoin writes tx and pj, then records the broadcast (confirming)", async () => {
    m.local = { payjoin: { claim, sessionId: "s1", sent: "payjoin" }, txid: TXID };
    const { result } = renderHook(() => useScanner());
    await act(async () => { result.current.handleBroadcastSuccess(TXID); });
    expect(m.setHash).toHaveBeenCalledWith(`tx=${TXID}&pj=1:sr:rs`);
    expect(m.act).toHaveBeenCalledWith("s1", { t: "broadcast", txid: TXID });
    expect(m.analyze).toHaveBeenCalledWith(TXID, { awaitIndexing: true });
  });

  it("broadcast success of the original writes no pj (it is not a Payjoin), and records the broadcast", async () => {
    m.local = { payjoin: { claim, sessionId: "s1", sent: "original" }, txid: TXID };
    const { result } = renderHook(() => useScanner());
    await act(async () => { result.current.handleBroadcastSuccess(TXID); });
    expect(m.setHash).toHaveBeenCalledWith(`tx=${TXID}`);
    expect(m.act).toHaveBeenCalledWith("s1", { t: "broadcast", txid: TXID });
  });

  it("the broadcast is recorded before the hash and the scan", async () => {
    m.local = { payjoin: { claim, sessionId: "s1", sent: "payjoin" }, txid: TXID };
    let release!: () => void;
    m.act.mockReturnValueOnce(new Promise((r) => { release = () => r(null); }));
    const { result } = renderHook(() => useScanner());
    act(() => { result.current.handleBroadcastSuccess(TXID); });
    expect(m.act).toHaveBeenCalled();
    expect(m.setHash).not.toHaveBeenCalled();
    expect(m.analyze).not.toHaveBeenCalled();
    await act(async () => { release(); });
    expect(m.setHash).toHaveBeenCalledWith(`tx=${TXID}&pj=1:sr:rs`);
    expect(m.analyze).toHaveBeenCalledWith(TXID, { awaitIndexing: true });
  });

  it("a node txid other than the Payjoin's gets no pj", async () => {
    m.local = { payjoin: { claim, sessionId: "s1", sent: "payjoin" }, txid: TXID };
    const { result } = renderHook(() => useScanner());
    await act(async () => { result.current.handleBroadcastSuccess("d".repeat(64)); });
    expect(m.setHash).toHaveBeenCalledWith(`tx=${"d".repeat(64)}`);
  });

  it("a payment handed over from the pill's dialog reaches the scanner", () => {
    renderHook(() => useScanner());
    const payjoin = { claim, sessionId: "s1", sent: "original" as const };
    act(() => { payjoinHandoff.send(PSBT, { payjoin }); });
    expect(m.analyze).toHaveBeenCalledWith(PSBT, { payjoin });
  });
});

describe("useScanner connect sheet", () => {
  // The real setHash writes the URL; the hashchange routing is mocked out here
  const writeHash = (h: string) => { window.history.replaceState(null, "", h ? `#${h.replace(/^#/, "")}` : "/"); };
  beforeEach(() => { m.setHash.mockImplementation(writeHash); });

  function openSheet(returnHash: string) {
    writeHash("connect");
    act(() => { m.hr?.setConnect({ deviceId: null, returnHash }); });
  }

  it("closing the sheet opened over #tx=<txid> restores #tx=<txid> and does not re-analyze", () => {
    writeHash(`tx=${TXID}`);
    const { result } = renderHook(() => useScanner());
    act(() => { result.current.handleSubmit(TXID); });
    openSheet(`tx=${TXID}`);
    expect(result.current.connect).toEqual({ deviceId: null, returnHash: `tx=${TXID}` });
    act(() => { result.current.closeConnect(); });
    expect(window.location.hash).toBe(`#tx=${TXID}`);
    expect(m.setHash).toHaveBeenLastCalledWith(`tx=${TXID}`, { replace: true });
    expect(m.skip.current).toBe(true);
    expect(m.analyze).toHaveBeenCalledTimes(1);
    expect(result.current.connect).toBeNull();
  });

  it("closing the sheet opened from a fresh load clears the hash", () => {
    const { result } = renderHook(() => useScanner());
    openSheet("");
    act(() => { result.current.closeConnect(); });
    expect(window.location.hash).toBe("");
    expect(m.setHash).toHaveBeenCalledWith("", { replace: true });
    expect(m.skip.current).toBe(false);
    expect(result.current.connect).toBeNull();
  });

  it("the sheet stays open through the scan; finishConnect closes it and leaves the hash startWalletScan wrote", () => {
    const { result } = renderHook(() => useScanner());
    openSheet("");
    act(() => { result.current.startWalletScan(ZPUB, CONNECT); });
    expect(result.current.connect).toEqual({ deviceId: null, returnHash: "" });
    expect(window.location.hash).toBe(`#xpub=${placeholderFor(ZPUB)}`);
    // The scan's own hash write is skipped by the routing, not taken as navigation
    expect(m.skip.current).toBe(true);
    act(() => { result.current.finishConnect(); });
    expect(result.current.connect).toBeNull();
    expect(window.location.hash).toBe(`#xpub=${placeholderFor(ZPUB)}`);
    expect(m.setHash).toHaveBeenCalledTimes(1);
    // A late close (the sheet's dismiss) is a no-op once finished
    act(() => { result.current.closeConnect(); });
    expect(window.location.hash).toBe(`#xpub=${placeholderFor(ZPUB)}`);
    expect(m.setHash).toHaveBeenCalledTimes(1);
  });

  it("dismissed after its scan started over #tx=<txid>: the tx hash is restored and routed again (no skip)", () => {
    writeHash(`tx=${TXID}`);
    const { result } = renderHook(() => useScanner());
    openSheet(`tx=${TXID}`);
    act(() => { result.current.startWalletScan(ZPUB, CONNECT); });
    m.skip.current = false; // consumed by the routing for the scan's own write
    act(() => { result.current.closeConnect(); });
    expect(window.location.hash).toBe(`#tx=${TXID}`);
    expect(m.setHash).toHaveBeenLastCalledWith(`tx=${TXID}`, { replace: true });
    // The tx result was reset by the scan: the routing analyzes it again
    expect(m.skip.current).toBe(false);
    expect(result.current.connect).toBeNull();
  });

  it("dismissed after its scan started on a fresh load: the hash is cleared (the routing resets)", () => {
    const { result } = renderHook(() => useScanner());
    openSheet("");
    act(() => { result.current.startWalletScan(ZPUB, CONNECT); });
    m.skip.current = false;
    act(() => { result.current.closeConnect(); });
    expect(window.location.hash).toBe("");
    expect(m.skip.current).toBe(false);
    expect(result.current.connect).toBeNull();
  });

  it("Cancel during the scan: the scan stops and #connect=<device> replaces the scan's hash, unrouted; the sheet stays", () => {
    const { result } = renderHook(() => useScanner());
    openSheet("");
    act(() => { result.current.startWalletScan(ZPUB, CONNECT); });
    m.skip.current = false;
    act(() => { result.current.cancelConnectScan("trezor"); });
    expect(m.walletReset).toHaveBeenCalledTimes(1);
    expect(m.setHash).toHaveBeenLastCalledWith("connect=trezor", { replace: true });
    expect(window.location.hash).toBe("#connect=trezor");
    expect(m.skip.current).toBe(true);
    expect(result.current.connect).toEqual({ deviceId: null, returnHash: "" });
  });

  it("dismissed after a scan over the same wallet's #xpub=: that hash is routed again (no empty page)", () => {
    const hash = `xpub=${rememberSessionWallet(ZPUB)}`;
    writeHash(hash);
    const { result } = renderHook(() => useScanner());
    openSheet(hash);
    act(() => { result.current.startWalletScan(ZPUB, CONNECT); });
    m.skip.current = false;
    const routed = vi.fn();
    window.addEventListener("hashchange", routed);
    act(() => { result.current.closeConnect(); });
    window.removeEventListener("hashchange", routed);
    expect(window.location.hash).toBe(`#${hash}`);
    expect(routed).toHaveBeenCalledTimes(1);
    expect(m.skip.current).toBe(false);
    expect(result.current.connect).toBeNull();
  });

  it("a second #connect=<id> while open keeps the first return hash", () => {
    const { result } = renderHook(() => useScanner());
    openSheet(`tx=${TXID}`);
    act(() => { m.hr?.setConnect({ deviceId: "coldcard-q", returnHash: "connect" }); });
    expect(result.current.connect).toEqual({ deviceId: "coldcard-q", returnHash: `tx=${TXID}` });
  });
});

describe("useScanner.startWalletScan", () => {
  beforeEach(() => { m.acked = false; });

  it("startWalletScan with acknowledged scans without the warning and leaves isXpubPrivacyAcked false", () => {
    const { result } = renderHook(() => useScanner());
    act(() => { result.current.startWalletScan(ZPUB, CONNECT); });
    expect(result.current.pendingXpub).toBeNull();
    expect(m.setHash).toHaveBeenCalledWith(`xpub=${placeholderFor(ZPUB)}`);
    expect(m.walletAnalyze).toHaveBeenCalledWith(ZPUB, undefined, undefined, { persist: true });
    expect(sessionStorage.getItem("xpub-privacy-ack")).toBeNull();
  });

  it("a later handleSubmit of another xpub on a third-party API still shows the warning", () => {
    const { result } = renderHook(() => useScanner());
    act(() => { result.current.startWalletScan(ZPUB, CONNECT); });
    act(() => { result.current.handleSubmit(XPUB); });
    expect(result.current.pendingXpub).toBe(XPUB);
    expect(m.walletAnalyze).toHaveBeenCalledTimes(1);
  });

  it("startWalletScan without acknowledged on a third-party API shows the warning", () => {
    const { result } = renderHook(() => useScanner());
    act(() => { result.current.startWalletScan(ZPUB, { persist: true, acknowledged: false, source: "paste" }); });
    expect(result.current.pendingXpub).toBe(ZPUB);
    expect(m.walletAnalyze).not.toHaveBeenCalled();
    expect(m.setHash).not.toHaveBeenCalled();
  });

  it("confirming the warning without don't-show-again starts the scan once", () => {
    const { result } = renderHook(() => useScanner());
    act(() => { result.current.handleSubmit(XPUB); });
    expect(result.current.pendingXpub).toBe(XPUB);
    act(() => { result.current.handleXpubConfirm(); });
    expect(result.current.pendingXpub).toBeNull();
    expect(m.walletAnalyze).toHaveBeenCalledTimes(1);
    expect(m.walletAnalyze).toHaveBeenCalledWith(XPUB, undefined, undefined, { persist: true });
  });

  it("a session-only scan marks its hash, so Back or a reload re-scans it without saving", () => {
    const { result } = renderHook(() => useScanner());
    act(() => { result.current.startWalletScan(ZPUB, { persist: false, acknowledged: true, source: "connect" }); });
    expect(m.setHash).toHaveBeenCalledWith(`xpub=${placeholderFor(ZPUB)}&session=1`);
    expect(m.walletAnalyze).toHaveBeenCalledWith(ZPUB, undefined, undefined, { persist: false });
  });

  it("a session-only scan behind the warning stays session-only once confirmed", () => {
    const { result } = renderHook(() => useScanner());
    act(() => { result.current.startWalletScan(ZPUB, { persist: false, acknowledged: false, source: "connect" }); });
    expect(result.current.pendingXpub).toBe(ZPUB);
    act(() => { result.current.handleXpubConfirm(); });
    expect(m.walletAnalyze).toHaveBeenCalledWith(ZPUB, undefined, undefined, { persist: false });
  });

  it("a #xpub= link held by the warning is confirmed as a saved scan", () => {
    const { result } = renderHook(() => useScanner());
    act(() => { result.current.startWalletScan(ZPUB, { persist: false, acknowledged: false, source: "connect" }); });
    act(() => { result.current.handleXpubCancel(); });
    act(() => { m.hr!.setPendingXpub(XPUB, true); });
    expect(result.current.pendingXpub).toBe(XPUB);
    act(() => { result.current.handleXpubConfirm(); });
    expect(m.walletAnalyze).toHaveBeenCalledWith(XPUB, undefined, undefined, { persist: true });
  });
});

describe("useScanner placeholder hash", () => {
  const SAFE = /^(xpub=wallet-locked:[0-9a-f]{16}(&session=1)?|connect.*|tx=.*|addr=.*|)$/;

  it("no setHash call ever contains the xpub (paste scan, bookmark open)", () => {
    m.bookmarks = [{ input: XPUB, type: "wallet" }];
    const { result } = renderHook(() => useScanner());
    act(() => { result.current.handleSubmit(ZPUB); });
    // The wallets menu hands over a clear bookmark's key; a link carries its placeholder
    act(() => { result.current.handleSubmit(XPUB); });
    act(() => { result.current.handleSubmit(placeholderFor(XPUB)); });
    act(() => { result.current.startWalletScan(ZPUB, CONNECT); });
    act(() => { result.current.startWalletScan(XPUB, { persist: false, acknowledged: true, source: "connect" }); });
    expect(m.setHash).toHaveBeenLastCalledWith(`xpub=${placeholderFor(XPUB)}&session=1`);
    expect(m.setHash.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const [h] of m.setHash.mock.calls as [string][]) {
      expect(h).toMatch(SAFE);
      expect(h).not.toContain(ZPUB);
      expect(h).not.toContain(XPUB);
    }
    expect(m.walletAnalyze).toHaveBeenCalledWith(XPUB, undefined, undefined, { persist: true });
  });

  it("an unknown placeholder with no vault shows the session notice, not the password prompt", () => {
    const { result } = renderHook(() => useScanner());
    act(() => { result.current.handleSubmit(placeholderFor(ZPUB)); });
    expect(result.current.sessionWalletGone).toBe(true);
    expect(result.current.pendingLocked).toBeNull();
    expect(m.walletAnalyze).not.toHaveBeenCalled();
    // The next scan clears it
    act(() => { result.current.startWalletScan(ZPUB, CONNECT); });
    expect(result.current.sessionWalletGone).toBe(false);
  });

  it("a placeholder only this tab knows scans as this tab did, never saving by default", () => {
    const { result } = renderHook(() => useScanner());
    const ph = rememberSessionWallet(ZPUB);
    act(() => { result.current.handleSubmit(ph); });
    expect(m.walletAnalyze).toHaveBeenLastCalledWith(ZPUB, undefined, undefined, { persist: false });
    expect(m.setHash).toHaveBeenLastCalledWith(`xpub=${ph}&session=1`);
    m.persists.set(ZPUB, true);
    act(() => { result.current.handleSubmit(ph); });
    expect(m.walletAnalyze).toHaveBeenLastCalledWith(ZPUB, undefined, undefined, { persist: true });
  });
});
