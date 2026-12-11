// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "fake-indexeddb/auto";
import { renderHook, act, cleanup, waitFor } from "@testing-library/react";
import { NETWORK_CONFIG } from "@/lib/bitcoin/networks";
import { saveAnalysisSettings, DEFAULT_ANALYSIS_SETTINGS } from "@/lib/analysis/settings";
import { clearSavedWallets, loadSnapshot, saveSnapshot, walletKey, listSavedWallets, SavedWalletError } from "@/lib/wallet/saved-wallets";
import { FakeChain, ZPUB, parsed, addr } from "@/lib/wallet/__tests__/fake-chain";

const chain = vi.hoisted(() => ({ current: null as unknown as import("@/lib/wallet/__tests__/fake-chain").FakeChain }));
vi.mock("@/context/NetworkContext", () => ({
  useNetwork: () => ({
    network: "mainnet", setNetwork: vi.fn(), config: NETWORK_CONFIG.mainnet,
    configFor: (n: keyof typeof NETWORK_CONFIG) => NETWORK_CONFIG[n], customApiUrl: null, isUmbrel: false, isCustomApi: false,
  }),
}));
// Self-hosted: no throttle delays, gap limit 20
const createApiClient = vi.hoisted(() => vi.fn((..._args: unknown[]) => chain.current.client()));
vi.mock("@/lib/api/client", () => ({ createApiClient, isLocalApi: () => true }));
const detect = vi.hoisted(() => vi.fn(async () => "signet"));
vi.mock("@/lib/api/detect-network", () => ({ detectAddressNetwork: detect }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
// A snapshot write held open (or failed) until the test says so; unheld writes go through
const hold = vi.hoisted(() => ({ gate: null as null | { started: () => void; result: Promise<"write" | Error> } }));
vi.mock("@/lib/wallet/saved-wallets", async (orig) => {
  const m = await orig<typeof import("@/lib/wallet/saved-wallets")>();
  return {
    ...m,
    saveSnapshot: async (...args: Parameters<typeof m.saveSnapshot>) => {
      const g = hold.gate;
      if (g) {
        g.started();
        const r = await g.result;
        if (r instanceof Error) throw r;
      }
      return m.saveSnapshot(...args);
    },
  };
});
/** Hold the next snapshot writes: `started` resolves when one begins, `finish` lets it write or fail */
function holdSave() {
  let started!: () => void;
  let finish!: (r: "write" | Error) => void;
  const begun = new Promise<void>((r) => { started = r; });
  hold.gate = { started, result: new Promise((r) => { finish = r; }) };
  return { begun, finish: (r: "write" | Error) => { hold.gate = null; finish(r); } };
}

import { resetWalletStoreForTests, useWalletAnalysis, walletScanPersists } from "../useWalletAnalysis";
import { useHashRouting } from "../useHashRouting";
import { enableLock, lockNow, vaultStore } from "../walletVault";
import { bookmarkStore } from "../useBookmarks";
import { VAULT_KEY } from "@/lib/backup/wallet-vault";
import v1Fixture from "@/lib/backup/__tests__/v1-vault.json";

vi.setConfig({ testTimeout: 30_000 });
const BASE = NETWORK_CONFIG.mainnet.mempoolBaseUrl;
const KEY = walletKey(parsed, BASE);

beforeEach(async () => {
  await clearSavedWallets();
  chain.current = new FakeChain();
  chain.current.tx([{ address: addr(0, 0), value: 70_000 }]);
  chain.current.mine(10);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(String(chain.current.tip))));
});
afterEach(() => {
  cleanup(); resetWalletStoreForTests(); vi.unstubAllGlobals(); saveAnalysisSettings(DEFAULT_ANALYSIS_SETTINGS);
  vaultStore.remove(); bookmarkStore.remove(); lockNow(); localStorage.clear(); createApiClient.mockClear();
  hold.gate = null;
});

async function scan(opts?: { fullRescan?: boolean; persist?: boolean }) {
  const hook = renderHook(() => useWalletAnalysis());
  chain.current.requests = {};
  await act(async () => { await hook.result.current.analyze(ZPUB, undefined, undefined, opts); });
  return hook.result;
}

describe("useWalletAnalysis saved wallets", () => {
  it("saves a full scan, then reopens it at once and quick-refreshes", async () => {
    const first = await scan();
    expect(first.current.saved).toMatchObject({ status: "saved" });
    expect(first.current.result?.totalTxs).toBe(1);

    const second = await scan();
    expect(second.current.phase).toBe("complete");
    expect(second.current.saved).toMatchObject({ status: "upToDate", newTxs: 0 });
    // No address history refetched: outspends + frontier only
    expect(chain.current.requests.getAddressTxs).toBeUndefined();
    expect(second.current.result?.totalTxs).toBe(1);
  });

  it("shows the saved scan while refreshing, then reports new transactions", async () => {
    await scan();
    chain.current.tx([{ address: addr(0, 1), value: 5_000 }], [], false);
    // Hold the refresh at its first request (the tip height)
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    vi.stubGlobal("fetch", vi.fn(async () => { await gate; return new Response(String(chain.current.tip)); }));
    const hook = renderHook(() => useWalletAnalysis());
    let done!: Promise<void>;
    act(() => { done = hook.result.current.analyze(ZPUB); });
    await waitFor(() => expect(hook.result.current.saved?.status).toBe("refreshing"));
    expect(hook.result.current.phase).toBe("complete");
    expect(hook.result.current.result?.totalTxs).toBe(1);
    release();
    await act(async () => { await done; });
    expect(hook.result.current.saved).toMatchObject({ status: "updated", newTxs: 1 });
    expect(hook.result.current.result?.totalTxs).toBe(2);
    expect((await loadSnapshot(KEY, ZPUB))!.infos.flatMap(i => i.txs)).toHaveLength(2);
  });

  it("reset during the scan (the connect sheet dismissed at step 6) saves no snapshot", async () => {
    // Hold the scan at the tip height lookup that comes right before the save
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const fetchMock = vi.fn(async () => { await gate; return new Response(String(chain.current.tip)); });
    vi.stubGlobal("fetch", fetchMock);
    const hook = renderHook(() => useWalletAnalysis());
    let done!: Promise<void>;
    act(() => { done = hook.result.current.analyze(ZPUB, undefined, undefined, { persist: true }); });
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    act(() => { hook.result.current.reset(); });
    release();
    await act(async () => { await done; });
    expect(hook.result.current.phase).toBe("idle");
    expect(await loadSnapshot(KEY, ZPUB)).toBeNull();
  });

  it("reset while the full scan's snapshot is written: no complete state, no saved status", async () => {
    const held = holdSave();
    const hook = renderHook(() => useWalletAnalysis());
    let done!: Promise<void>;
    act(() => { done = hook.result.current.analyze(ZPUB, undefined, undefined, { persist: true }); });
    await held.begun;
    expect(hook.result.current.savedBefore).toBe(false);
    act(() => { hook.result.current.reset(); });
    held.finish("write");
    await act(async () => { await done; });
    expect(hook.result.current.phase).toBe("idle");
    expect(hook.result.current.saved).toBeNull();
    expect(hook.result.current.result).toBeNull();
  });

  it("reset while a quick refresh's write fails: its save error does not come back", async () => {
    await scan();
    chain.current.tx([{ address: addr(0, 1), value: 5_000 }], [], false);
    const held = holdSave();
    const hook = renderHook(() => useWalletAnalysis());
    let done!: Promise<void>;
    act(() => { done = hook.result.current.analyze(ZPUB); });
    await held.begun;
    // A saved scan of this wallet existed: not this scan's to drop
    expect(hook.result.current.savedBefore).toBe(true);
    act(() => { hook.result.current.reset(); });
    held.finish(new SavedWalletError("quota"));
    await act(async () => { await done; });
    expect(hook.result.current.phase).toBe("idle");
    expect(hook.result.current.saveError).toBeNull();
  });

  it("runs a full rescan automatically when the snapshot is older than 7 days", async () => {
    await scan();
    const snap = (await loadSnapshot(KEY, ZPUB))!;
    await saveSnapshot(KEY, ZPUB, BASE, { ...snap, fullScanAt: Date.now() - 8 * 86_400_000 });
    const r = await scan();
    expect(r.current.saved).toMatchObject({ status: "saved" });
    expect(chain.current.requests.getAddressTxs).toBeGreaterThan(20);
    expect((await loadSnapshot(KEY, ZPUB))!.fullScanAt).toBeGreaterThan(Date.now() - 60_000);
  });

  it("the Full rescan action walks the gap limit even with a fresh snapshot", async () => {
    await scan();
    const r = await scan({ fullRescan: true });
    expect(r.current.saved).toMatchObject({ status: "saved" });
    expect(chain.current.requests.getAddressTxs).toBeGreaterThan(20);
  });

  it("keeps labels with the saved wallet", async () => {
    const first = await scan();
    act(() => { first.current.setLabels([{ type: "addr", ref: addr(0, 0), label: "salary" }]); });
    await waitFor(async () => expect((await loadSnapshot(KEY, ZPUB))?.labels).toHaveLength(1));
    const second = await scan();
    expect(second.current.labels).toEqual([{ type: "addr", ref: addr(0, 0), label: "salary" }]);
  });

  it("keeps the wallet-level origin (an xpub label record) without storing the key", async () => {
    const { setWalletOrigin } = await import("@/lib/wallet/labels");
    const first = await scan();
    const parsedXpub = first.current.descriptor!.xpub;
    act(() => { first.current.setLabels(setWalletOrigin([], parsedXpub, "nokyc")); });
    await waitFor(async () => expect((await loadSnapshot(KEY, ZPUB))?.labels).toHaveLength(1));
    const second = await scan();
    expect(second.current.labels).toEqual(setWalletOrigin([], parsedXpub, "nokyc"));
  });

  it("forget stops the running refresh and nothing is saved again", async () => {
    await scan();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    vi.stubGlobal("fetch", vi.fn(async () => { await gate; return new Response(String(chain.current.tip)); }));
    const hook = renderHook(() => useWalletAnalysis());
    let done!: Promise<void>;
    act(() => { done = hook.result.current.analyze(ZPUB); });
    await waitFor(() => expect(hook.result.current.saved?.status).toBe("refreshing"));
    await act(async () => { await hook.result.current.forget(); });
    release();
    await act(async () => { await done; });
    expect(hook.result.current.saved).toBeNull();
    expect(await loadSnapshot(KEY, ZPUB)).toBeNull();
  });

  it("forget deletes the snapshot", async () => {
    const r = await scan();
    await act(async () => { await r.current.forget(); });
    expect(r.current.saved).toBeNull();
    expect(await loadSnapshot(KEY, ZPUB)).toBeNull();
  });

  it("saves nothing with the cache setting off", async () => {
    saveAnalysisSettings({ ...DEFAULT_ANALYSIS_SETTINGS, enableCache: false });
    const r = await scan();
    expect(r.current.phase).toBe("complete");
    expect(r.current.saved).toBeNull();
    saveAnalysisSettings(DEFAULT_ANALYSIS_SETTINGS);
    expect(await listSavedWallets()).toEqual([]);
  });

  it("a saved key from another network reopens without network detection requests", async () => {
    // Testnet key, empty history, on the mainnet backend: detected as signet once
    const { HDKey } = await import("@scure/bip32");
    const tpub = HDKey.fromMasterSeed(new Uint8Array(32).fill(7), { private: 0x04358394, public: 0x043587cf }).publicExtendedKey;
    detect.mockClear();
    const run = async () => {
      const hook = renderHook(() => useWalletAnalysis());
      await act(async () => { await hook.result.current.analyze(`wpkh(${tpub})`); });
      return hook.result;
    };
    expect((await run()).current.saved).toMatchObject({ status: "saved" });
    expect(detect).toHaveBeenCalledTimes(1);
    const second = await run();
    expect(second.current.autoSwitchedNetwork).toBe("signet");
    expect(second.current.saved?.status).toBe("upToDate");
    expect(detect).toHaveBeenCalledTimes(1);
  });
  describe("persist and the wallet lock", () => {
    /** The third argument of every createApiClient call so far. */
    const clientOpts = () => createApiClient.mock.calls.map((c) => c[2]);

    it("persist false writes no snapshot and makes no cached request", async () => {
      const r = await scan({ persist: false });
      expect(r.current.phase).toBe("complete");
      expect(r.current.saved).toBeNull();
      expect(await listSavedWallets()).toEqual([]);
      expect(clientOpts().length).toBeGreaterThan(0);
      expect(clientOpts().every((o) => (o as { fresh?: boolean } | undefined)?.fresh === true)).toBe(true);
      // Labels on a session-only scan stay in memory
      act(() => { r.current.setLabels([{ type: "addr", ref: addr(0, 0), label: "x" }]); });
      await new Promise((res) => setTimeout(res, 20));
      expect(await listSavedWallets()).toEqual([]);
    });

    it("a session-only wallet's gap and full rescans write nothing", async () => {
      const r = await scan({ persist: false });
      await act(async () => { await r.current.analyze(ZPUB, undefined, 100); });
      expect(r.current.phase).toBe("complete");
      await act(async () => { await r.current.analyze(ZPUB, undefined, undefined, { fullRescan: true }); });
      expect(r.current.phase).toBe("complete");
      expect(await listSavedWallets()).toEqual([]);
      expect(walletScanPersists(ZPUB)).toBe(false);
    });

    it("session-only scan, open a tx, Back: the hash re-scan writes nothing", async () => {
      const hook = renderHook(() => useWalletAnalysis());
      await act(async () => { await hook.result.current.analyze(ZPUB, undefined, undefined, { persist: false }); });
      let running: Promise<void> | undefined;
      const callbacks = {
        analyze: vi.fn(async () => {}), reset: vi.fn(), walletReset: hook.result.current.reset, isThirdPartyApi: false,
        setPendingXpub: vi.fn(), setPendingLocked: vi.fn(), setSessionWalletGone: vi.fn(), setConnect: vi.fn(),
        walletAnalyze: vi.fn((...a: Parameters<typeof hook.result.current.analyze>) => (running = hook.result.current.analyze(...a))),
      };
      renderHook(() => useHashRouting(callbacks));
      const go = (hash: string) => { window.history.replaceState(null, "", `/#${hash}`); window.dispatchEvent(new HashChangeEvent("hashchange")); };
      act(() => { go(`tx=${"a".repeat(64)}`); });
      // Back to a hash without the session mark (as an older entry would be): this tab's memory decides
      await act(async () => { go(`xpub=${ZPUB}`); await running; });
      expect(callbacks.walletAnalyze).toHaveBeenCalledWith(ZPUB, undefined, undefined, { persist: false });
      expect(await listSavedWallets()).toEqual([]);
      window.history.replaceState(null, "", "/");
    });

    it("persist false on a saved wallet: shown at once, its refresh writes nothing", async () => {
      await scan();
      const before = await listSavedWallets();
      chain.current.tx([{ address: addr(0, 1), value: 5_000 }], [], false);
      const r = await scan({ persist: false });
      expect(r.current.saved).toMatchObject({ status: "updated", newTxs: 1 });
      act(() => { r.current.setLabels([{ type: "addr", ref: addr(0, 0), label: "x" }]); });
      await new Promise((res) => setTimeout(res, 20));
      expect(await listSavedWallets()).toEqual(before);
      expect((await loadSnapshot(KEY, ZPUB))!.infos.flatMap((i) => i.txs)).toHaveLength(1);
    });

    it("lock on: no client uses the response cache; locked, nothing is saved", async () => {
      localStorage.setItem(VAULT_KEY, JSON.stringify(v1Fixture));
      const r = await scan();
      expect(r.current.phase).toBe("complete");
      expect(r.current.saved).toBeNull();
      expect(await listSavedWallets()).toEqual([]);
      // Every client bypasses the response cache: fresh, or createApiClient's default (skipped while the lock is on)
      expect(clientOpts().length).toBeGreaterThan(0);
      expect(clientOpts().every((o) => {
        const x = o as { fresh?: boolean; skipCache?: () => boolean } | undefined;
        return x?.fresh === true || x?.skipCache === undefined;
      })).toBe(true);
    });

    it("a stale tab (vault rewritten elsewhere) neither reads nor writes a snapshot", async () => {
      await enableLock("correct horse battery");
      await scan();
      const rows = async () => {
        const db = await new Promise<IDBDatabase>((res) => { const q = indexedDB.open("aie-wallets"); q.onsuccess = () => res(q.result); });
        const out = await new Promise<unknown[]>((res) => { const q = db.transaction("data").objectStore("data").getAll(); q.onsuccess = () => res(q.result); });
        db.close();
        return JSON.stringify(out);
      };
      const before = await rows();
      localStorage.setItem(VAULT_KEY, JSON.stringify(v1Fixture));
      window.dispatchEvent(new StorageEvent("storage", { key: VAULT_KEY, newValue: JSON.stringify(v1Fixture) }));
      const load = vi.spyOn(await import("@/lib/wallet/saved-wallets"), "loadSnapshot");
      const save = vi.spyOn(await import("@/lib/wallet/saved-wallets"), "saveSnapshot");
      const r = await scan(); // scan() resets the request counter first
      expect(r.current.phase).toBe("complete");
      expect(r.current.saved).toBeNull();
      expect(chain.current.requests.getAddressTxs).toBeGreaterThan(20);
      expect(await rows()).toBe(before);
      for (const c of [...load.mock.calls, ...save.mock.calls]) expect(c.at(-1) ?? null).toBeNull(); // never given a data key
      load.mockRestore(); save.mockRestore();
    });

    it("lock on and unlocked: saved sealed, reopened with a quick refresh", async () => {
      await enableLock("correct horse battery");
      const first = await scan();
      expect(first.current.saved).toMatchObject({ status: "saved" });
      // Sealed: no address in storage, and unreadable without the key
      const db = await new Promise<IDBDatabase>((res) => { const q = indexedDB.open("aie-wallets"); q.onsuccess = () => res(q.result); });
      const rows = await new Promise<{ json: string }[]>((res) => { const q = db.transaction("data").objectStore("data").getAll(); q.onsuccess = () => res(q.result as { json: string }[]); });
      db.close();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.json).not.toContain(addr(0, 0));
      const second = await scan();
      expect(second.current.saved).toMatchObject({ status: "upToDate" });
      expect(chain.current.requests.getAddressTxs).toBeUndefined();
    });
  });
});
