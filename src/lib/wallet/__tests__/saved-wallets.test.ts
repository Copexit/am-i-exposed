import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import "fake-indexeddb/auto";
import { saveAnalysisSettings, DEFAULT_ANALYSIS_SETTINGS } from "@/lib/analysis/settings";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import {
  walletKey, saveSnapshot, savedEpoch, onSavedWalletsChanged, loadSnapshot, listSavedWallets, forgetWallet, clearSavedWallets,
  fullRescanReason, SNAPSHOT_VERSION, MAX_SNAPSHOT_BYTES, FULL_RESCAN_AFTER_MS, SavedWalletError, type WalletSnapshot,
  exportSavedWallets, sealClearSnapshots, openSealedSnapshots, forgetSealedSnapshots,
} from "../saved-wallets";
import { FakeChain, ZPUB, parsed, addr } from "./fake-chain";
import { newDataKey, type DataKey } from "@/lib/crypto/envelope";

const lock = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/backup/wallet-vault", () => ({ isLockOn: () => lock.on }));

const BASE = "https://mempool.space/api";
const KEY = walletKey(parsed, BASE);

function snapshot(over: Partial<WalletSnapshot> = {}): WalletSnapshot {
  const chain = new FakeChain();
  const a = addr(0, 0);
  const tx = chain.tx([{ address: a, value: 10_000 }]);
  // The same tx listed under two addresses is stored once
  const infos: WalletAddressInfo[] = [
    { derived: { path: "0/0", address: a, isChange: false, index: 0 }, addressData: null, txs: [tx], utxos: [{ txid: tx.txid, vout: 0, value: 10_000, status: tx.status }] },
    { derived: { path: "1/0", address: addr(1, 0), isChange: true, index: 0 }, addressData: null, txs: [tx], utxos: [] },
  ];
  const now = Date.now();
  return {
    v: SNAPSHOT_VERSION, scannedAt: now, fullScanAt: now, gapLimit: 20, tipHeight: 1000, scriptType: "p2wpkh",
    lastUsed: { 0: 0, 1: 0 }, infos, traces: [],
    labels: [{ type: "xpub", ref: ZPUB, label: "Savings" }, { type: "xpub", ref: "xpub-of-another-wallet", label: "x" }, { type: "tx", ref: tx.txid, label: "rent" }],
    ...over,
  };
}

/** Every string stored in the wallet DB, raw. */
async function rawDump(): Promise<string> {
  const db = await new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open("aie-wallets"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const all = await Promise.all(["meta", "data"].map(s => new Promise<unknown[]>((res) => {
    const r = db.transaction(s).objectStore(s).getAll();
    r.onsuccess = () => res(r.result as unknown[]);
  })));
  db.close();
  return JSON.stringify(all);
}

beforeEach(async () => { await clearSavedWallets(); });
afterEach(() => { saveAnalysisSettings(DEFAULT_ANALYSIS_SETTINGS); lock.on = false; });

describe("saved wallets", () => {
  it("round-trips a snapshot", async () => {
    const s = snapshot();
    await saveSnapshot(KEY, ZPUB, BASE, s);
    const back = await loadSnapshot(KEY, ZPUB);
    expect(back).toEqual({ ...s, labels: [s.labels[0], s.labels[2]] });
    const [meta] = await listSavedWallets();
    expect(meta).toMatchObject({ key: KEY, scriptType: "p2wpkh", backend: `mainnet@${BASE}`, scannedAt: s.scannedAt });
    expect(meta!.size).toBeGreaterThan(0);
  });

  it("round-trips graph traces (their layers are Maps)", async () => {
    const s = snapshot();
    const tx = s.infos[0]!.txs[0]!;
    const trace = { tx, backward: [{ depth: 1, txs: new Map([[tx.txid, tx]]) }], forward: [], outspends: [{ spent: false }] };
    await saveSnapshot(KEY, ZPUB, BASE, { ...s, traces: [[tx.txid, trace]] });
    const back = (await loadSnapshot(KEY, ZPUB))!.traces[0]![1];
    expect(back.backward[0]!.txs).toBeInstanceOf(Map);
    expect(back.backward[0]!.txs.get(tx.txid)).toEqual(tx);
  });

  it("never stores the xpub: hashed key, placeholder for the wallet's own xpub label", async () => {
    expect(KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(walletKey({ ...parsed, scriptType: "p2tr" }, BASE)).not.toBe(KEY);
    expect(walletKey(parsed, "https://mempool.space/signet/api")).not.toBe(KEY);
    await saveSnapshot(KEY, ZPUB, BASE, snapshot());
    const raw = await rawDump();
    expect(raw).not.toContain(ZPUB);
    expect(raw).not.toContain(ZPUB.slice(4, 40));
    expect(raw).not.toContain("xpub-of-another-wallet");
  });

  it("saves and reads nothing while the cache setting is off", async () => {
    await saveSnapshot(KEY, ZPUB, BASE, snapshot());
    saveAnalysisSettings({ ...DEFAULT_ANALYSIS_SETTINGS, enableCache: false });
    expect(await loadSnapshot(KEY, ZPUB)).toBeNull();
    expect(await listSavedWallets()).toEqual([]);
    const other = walletKey({ ...parsed, scriptType: "p2tr" }, BASE);
    await saveSnapshot(other, ZPUB, BASE, snapshot());
    saveAnalysisSettings(DEFAULT_ANALYSIS_SETTINGS);
    expect(await loadSnapshot(other, ZPUB)).toBeNull();
  });

  it("an older schema keeps its labels and asks for a full rescan", async () => {
    await saveSnapshot(KEY, ZPUB, BASE, snapshot());
    // Rewrite the stored row as a version-0 layout
    const db = await new Promise<IDBDatabase>((res) => { const r = indexedDB.open("aie-wallets"); r.onsuccess = () => res(r.result); });
    await new Promise<void>((res) => {
      const tx = db.transaction("data", "readwrite");
      tx.objectStore("data").put({ key: KEY, json: JSON.stringify({ v: 0, addrs: [], labels: [{ type: "xpub", ref: "@this-wallet", label: "Savings" }] }) });
      tx.oncomplete = () => res();
    });
    db.close();
    const old = (await loadSnapshot(KEY, ZPUB))!;
    expect(old.v).toBe(0);
    expect(old.labels).toEqual([{ type: "xpub", ref: ZPUB, label: "Savings" }]);
    expect(fullRescanReason(old, 20)).toBe("schema");
  });

  it("full rescan after 7 days or when the gap limit grows", () => {
    const s = snapshot();
    expect(fullRescanReason(s, 20)).toBeNull();
    expect(fullRescanReason(s, 300)).toBe("gap");
    expect(fullRescanReason({ ...s, fullScanAt: Date.now() - FULL_RESCAN_AFTER_MS - 1 }, 20)).toBe("age");
    // A quick refresh moves scannedAt, not fullScanAt
    expect(fullRescanReason({ ...s, scannedAt: Date.now(), fullScanAt: Date.now() - 8 * 86_400_000 }, 20)).toBe("age");
  });

  it("drops graph traces over the size cap, then refuses with a clear error", async () => {
    const big = "x".repeat(MAX_SNAPSHOT_BYTES);
    const s = snapshot();
    const trace = { tx: s.infos[0]!.txs[0]!, backward: [], forward: [], outspends: [], pad: big };
    await saveSnapshot(KEY, ZPUB, BASE, { ...s, traces: [["t", trace]] });
    expect((await loadSnapshot(KEY, ZPUB))!.traces).toEqual([]);
    const err = await saveSnapshot(KEY, ZPUB, BASE, { ...s, labels: [{ type: "tx", ref: "a", label: big }] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SavedWalletError);
    expect((err as SavedWalletError).code).toBe("tooLarge");
  }, 30_000);

  it("forget removes one wallet, clear removes all", async () => {
    const other = walletKey({ ...parsed, scriptType: "p2tr" }, BASE);
    await saveSnapshot(KEY, ZPUB, BASE, snapshot());
    await saveSnapshot(other, ZPUB, BASE, snapshot());
    await forgetWallet(KEY);
    expect(await loadSnapshot(KEY, ZPUB)).toBeNull();
    expect((await listSavedWallets()).map(m => m.key)).toEqual([other]);
    await clearSavedWallets();
    expect(await listSavedWallets()).toEqual([]);
  });

  describe("forget and clear durability", () => {
    it("a save started before a forget or a clear writes nothing", async () => {
      const epoch = savedEpoch(KEY);
      await forgetWallet(KEY);
      expect(await saveSnapshot(KEY, ZPUB, BASE, snapshot(), epoch)).toBe(false);
      expect(await loadSnapshot(KEY, ZPUB)).toBeNull();
      const epoch2 = savedEpoch(KEY);
      await clearSavedWallets();
      expect(await saveSnapshot(KEY, ZPUB, BASE, snapshot(), epoch2)).toBe(false);
      expect(await listSavedWallets()).toEqual([]);
      // A fresh epoch saves again
      expect(await saveSnapshot(KEY, ZPUB, BASE, snapshot(), savedEpoch(KEY))).toBe(true);
    });

    it("a forget from another tab drops this tab's pending saves and notifies", async () => {
      const seen: (string | null)[] = [];
      const off = onSavedWalletsChanged((k) => seen.push(k));
      const epoch = savedEpoch(KEY);
      const otherTab = new BroadcastChannel("aie-wallets");
      otherTab.postMessage({ type: "forget", key: KEY });
      await new Promise((r) => setTimeout(r, 50));
      otherTab.close();
      off();
      expect(seen).toEqual([KEY]);
      expect(savedEpoch(KEY)).not.toBe(epoch);
      expect(await saveSnapshot(KEY, ZPUB, BASE, snapshot(), epoch)).toBe(false);
    });

    it("an open connection lets another tab's delete through (versionchange)", async () => {
      await saveSnapshot(KEY, ZPUB, BASE, snapshot());
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.deleteDatabase("aie-wallets");
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error("blocked"));
      });
      expect(await loadSnapshot(KEY, ZPUB)).toBeNull();
    });

    it("clear reports a tab that keeps the database open instead of claiming success", async () => {
      await saveSnapshot(KEY, ZPUB, BASE, snapshot());
      // A connection without a versionchange handler (an old tab)
      const stuck = await new Promise<IDBDatabase>((res) => { const r = indexedDB.open("aie-wallets"); r.onsuccess = () => res(r.result); });
      await expect(clearSavedWallets()).rejects.toThrow("blocked");
      stuck.close();
    }, 15_000);
  });
  describe("sealed under the vault's data key", () => {
    const dekOf = async (kid: string): Promise<DataKey> => ({ key: (await newDataKey()).key, kid });
    /** The stored json of one record. */
    const rowOf = async (key: string) => (await exportSavedWallets()).find((e) => e.meta.key === key);
    const OTHER = walletKey({ ...parsed, scriptType: "p2tr" }, BASE);

    it("a sealed record round trips with the DEK", async () => {
      lock.on = true;
      const dek = await dekOf("k1");
      const s = snapshot();
      expect(await saveSnapshot(KEY, ZPUB, BASE, s, undefined, dek)).toBe(true);
      expect(await loadSnapshot(KEY, ZPUB, dek)).toEqual({ ...s, labels: [s.labels[0], s.labels[2]] });
      // Size and caps count the sealed string
      const row = (await rowOf(KEY))!;
      expect(row.meta.size).toBe(row.json.length);
      expect(JSON.parse(row.json)).toMatchObject({ format: "am-i-exposed-dek", kid: "k1" });
      // Script type and backend (its network) are sealed, not in the clear meta
      expect(row.meta).toEqual({ key: KEY, scannedAt: s.scannedAt, size: row.json.length });
      expect(await rawDump()).not.toContain("mempool.space");
    });

    it("the stored json holds no address of the snapshot", async () => {
      lock.on = true;
      await saveSnapshot(KEY, ZPUB, BASE, snapshot(), undefined, await dekOf("k1"));
      const raw = await rawDump();
      expect(raw).not.toContain(addr(0, 0));
      expect(raw).not.toContain(addr(1, 0));
    });

    it("lock on and no DEK: load returns null and save writes nothing", async () => {
      await saveSnapshot(KEY, ZPUB, BASE, snapshot());
      lock.on = true;
      const before = await rawDump();
      expect(await loadSnapshot(KEY, ZPUB)).toBeNull();
      expect(await saveSnapshot(OTHER, ZPUB, BASE, snapshot())).toBe(false);
      expect(await saveSnapshot(KEY, ZPUB, BASE, snapshot({ scannedAt: 1 }), undefined, null)).toBe(false);
      expect(await rawDump()).toBe(before);
    });

    it("a record sealed under another kid loads as null", async () => {
      lock.on = true;
      await saveSnapshot(KEY, ZPUB, BASE, snapshot(), undefined, await dekOf("k1"));
      expect(await loadSnapshot(KEY, ZPUB, await dekOf("k2"))).toBeNull();
      // Same kid, another key: the record does not open either
      expect(await loadSnapshot(KEY, ZPUB, await dekOf("k1"))).toBeNull();
    });

    it("a sealed record moved to another wallet's slot loads as null", async () => {
      lock.on = true;
      const dek = await dekOf("k1");
      await saveSnapshot(KEY, ZPUB, BASE, snapshot(), undefined, dek);
      const row = (await rowOf(KEY))!;
      const db = await new Promise<IDBDatabase>((res) => { const r = indexedDB.open("aie-wallets"); r.onsuccess = () => res(r.result); });
      await new Promise<void>((res) => {
        const tx = db.transaction("data", "readwrite");
        tx.objectStore("data").put({ key: OTHER, json: row.json });
        tx.oncomplete = () => res();
      });
      db.close();
      expect(await loadSnapshot(OTHER, ZPUB, dek)).toBeNull();
      expect(await loadSnapshot(KEY, ZPUB, dek)).not.toBeNull();
    });

    it("sealClearSnapshots then openSealedSnapshots restores the clear json", async () => {
      await saveSnapshot(KEY, ZPUB, BASE, snapshot());
      const clear = (await rowOf(KEY))!;
      const dek = await dekOf("k1");
      expect(await sealClearSnapshots(dek)).toBe(1);
      const sealed = (await rowOf(KEY))!;
      expect(sealed.json).not.toContain(addr(0, 0));
      expect(sealed.meta.size).toBe(sealed.json.length);
      expect(sealed.meta).not.toHaveProperty("scriptType");
      expect(sealed.meta).not.toHaveProperty("backend");
      lock.on = true;
      expect(await loadSnapshot(KEY, ZPUB, dek)).not.toBeNull();
      expect(await openSealedSnapshots(dek)).toBe(1);
      expect(await rowOf(KEY)).toEqual(clear);
    });

    it("sealClearSnapshots twice seals each record once", async () => {
      await saveSnapshot(KEY, ZPUB, BASE, snapshot());
      const dek = await dekOf("k1");
      expect(await sealClearSnapshots(dek)).toBe(1);
      const once = (await rowOf(KEY))!.json;
      expect(await sealClearSnapshots(dek)).toBe(0);
      expect((await rowOf(KEY))!.json).toBe(once);
      lock.on = true;
      expect(await loadSnapshot(KEY, ZPUB, dek)).not.toBeNull();
    });

    it("a clear save is dropped when the lock turns on before it lands", async () => {
      const pending = saveSnapshot(KEY, ZPUB, BASE, snapshot());
      lock.on = true;
      expect(await pending).toBe(false);
      lock.on = false;
      expect(await listSavedWallets()).toEqual([]);
      expect(await loadSnapshot(KEY, ZPUB)).toBeNull();
    });

    it("a sealed record serialized in another key order still counts as sealed", async () => {
      lock.on = true;
      await saveSnapshot(KEY, ZPUB, BASE, snapshot(), undefined, await dekOf("k1"));
      const { format, ...rest } = JSON.parse((await rowOf(KEY))!.json) as Record<string, unknown>;
      const db = await new Promise<IDBDatabase>((res) => { const r = indexedDB.open("aie-wallets"); r.onsuccess = () => res(r.result); });
      await new Promise<void>((res) => {
        const tx = db.transaction("data", "readwrite");
        tx.objectStore("data").put({ key: KEY, json: JSON.stringify({ ...rest, format }) });
        tx.oncomplete = () => res();
      });
      db.close();
      lock.on = false;
      // Not read as a clear (empty) snapshot, and forgotten with the sealed ones
      expect(await loadSnapshot(KEY, ZPUB)).toBeNull();
      expect(await sealClearSnapshots(await dekOf("k2"))).toBe(0);
      await forgetSealedSnapshots();
      expect(await listSavedWallets()).toEqual([]);
    });

    it("forgetSealedSnapshots deletes sealed data and meta, keeps clear ones", async () => {
      await saveSnapshot(KEY, ZPUB, BASE, snapshot());
      await sealClearSnapshots(await dekOf("k1"));
      await saveSnapshot(OTHER, ZPUB, BASE, snapshot());
      await forgetSealedSnapshots();
      expect((await listSavedWallets()).map((m) => m.key)).toEqual([OTHER]);
      expect((await exportSavedWallets()).map((e) => e.meta.key)).toEqual([OTHER]);
      const raw = await rawDump();
      expect(raw).not.toContain(KEY);
    });
  });
});

