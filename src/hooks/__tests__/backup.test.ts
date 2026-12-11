// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import "fake-indexeddb/auto";
import { bookmarkStore, type Bookmark } from "@/hooks/useBookmarks";
import { savedGraphStore } from "@/hooks/useSavedGraphs";
import type { SavedGraph } from "@/lib/graph/saved-graph-types";
import { clearSavedWallets, exportSavedWallets, loadSnapshot, saveSnapshot, walletKey, listSavedWallets, SNAPSHOT_VERSION, type WalletSnapshot } from "@/lib/wallet/saved-wallets";
import { MIN_ITERATIONS, derivePasswordKey, wrapAad, wrapDataKey } from "@/lib/crypto/envelope";
import { VAULT_KEY, placeholderFor, sealBody, type StoredVault, type VaultV2 } from "@/lib/backup/wallet-vault";
import v1Fixture from "@/lib/backup/__tests__/v1-vault.json";
import type { TFunction } from "i18next";
import { restoredMessage } from "@/components/settings/WorkspaceSettingsPanel";
import { skippedMessage } from "@/components/settings/WalletLockSettings";
import { backupNeedsPassword, enableLock, lockNow, resolveBookmarkInput, sealPassPending, snapshotDek, unlock, vaultEntry, vaultStore } from "../walletVault";
import { getAnalysisSettings, saveAnalysisSettings, DEFAULT_ANALYSIS_SETTINGS } from "@/lib/analysis/settings";
import { ZPUB, addr, parsed } from "@/lib/wallet/__tests__/fake-chain";
import { buildBackup, parseBackup, restoreBackup, summarizeBackup } from "../backup";

const ALL = { includeWallets: true, includeSavedWallets: true, includeSettings: true };
const TXID = "a".repeat(64);
const BASE = "https://mempool.space/api";

const txBookmark = (savedAt: number, label?: string): Bookmark => ({ input: TXID, type: "txid", grade: "B", score: 70, savedAt, label });
const walletBookmark: Bookmark = { input: ZPUB, type: "wallet", grade: "C", score: 50, savedAt: 5, scriptType: "p2wpkh", network: "mainnet" };
const graph = (savedAt: number, name = "g"): SavedGraph => ({
  id: "g1", name, savedAt, network: "mainnet", rootTxid: TXID, rootTxids: [TXID], nodes: [{ txid: TXID, depth: 0 }],
});
const snap = (scannedAt: number) => ({
  v: SNAPSHOT_VERSION, scannedAt, fullScanAt: scannedAt, gapLimit: 20, tipHeight: 1, scriptType: "p2wpkh" as const,
  lastUsed: { 0: -1, 1: -1 }, infos: [], traces: [], labels: [],
});

beforeEach(async () => {
  localStorage.clear();
  bookmarkStore.remove();
  savedGraphStore.remove();
  saveAnalysisSettings(DEFAULT_ANALYSIS_SETTINGS);
  await clearSavedWallets();
});

describe("full backup", () => {
  it("round trips bookmarks, graphs, saved wallets and settings", async () => {
    bookmarkStore.set([txBookmark(10, "rent"), walletBookmark]);
    savedGraphStore.set([graph(10)]);
    const key = walletKey(parsed, BASE);
    await saveSnapshot(key, ZPUB, BASE, snap(1000));
    saveAnalysisSettings({ ...DEFAULT_ANALYSIS_SETTINGS, maxDepth: 9 });
    localStorage.setItem("ami-theme", "light");

    const payload = parseBackup(JSON.parse(JSON.stringify(await buildBackup(ALL))));
    expect(payload).not.toBeNull();
    expect(summarizeBackup(payload!)).toEqual({ bookmarks: 1, wallets: 1, graphs: 1, savedWallets: 1, settings: 2, customApiHost: null });

    localStorage.clear();
    bookmarkStore.remove();
    savedGraphStore.remove();
    saveAnalysisSettings(DEFAULT_ANALYSIS_SETTINGS);
    await clearSavedWallets();

    const r = await restoreBackup(payload!, ALL);
    expect(r).toEqual({ bookmarks: 2, graphs: 1, savedWallets: 1, settings: 2, skippedWallets: 0, skippedLocked: 0, skippedScans: 0 });
    expect(bookmarkStore.getSnapshot().map((b) => b.input).sort()).toEqual([TXID, ZPUB].sort());
    expect(savedGraphStore.getSnapshot()[0]!.id).toBe("g1");
    expect((await listSavedWallets())[0]!.key).toBe(key);
    expect(getAnalysisSettings().maxDepth).toBe(9);
    expect(localStorage.getItem("ami-theme")).toBe("light");
  });

  it("merges by the newer savedAt / scannedAt", async () => {
    bookmarkStore.set([txBookmark(10, "old")]);
    savedGraphStore.set([graph(30, "local newer")]);
    const key = walletKey(parsed, BASE);
    await saveSnapshot(key, ZPUB, BASE, snap(1000));
    const [entry] = await exportSavedWallets();
    await saveSnapshot(key, ZPUB, BASE, snap(2000));

    const r = await restoreBackup(
      { version: 2, createdAt: 0, bookmarks: [txBookmark(20, "new")], graphs: [graph(20, "file older")], savedWallets: [entry!] },
      ALL,
    );
    expect(r).toMatchObject({ bookmarks: 1, graphs: 0, savedWallets: 0 });
    expect(bookmarkStore.getSnapshot()[0]!.label).toBe("new");
    expect(savedGraphStore.getSnapshot()[0]!.name).toBe("local newer");
    expect((await listSavedWallets())[0]!.scannedAt).toBe(2000);
  });

  it("leaves wallet bookmarks, saved wallets and settings out unless asked", async () => {
    bookmarkStore.set([txBookmark(10), walletBookmark]);
    await saveSnapshot(walletKey(parsed, BASE), ZPUB, BASE, snap(1000));
    localStorage.setItem("ami-theme", "light");
    const none = { includeWallets: false, includeSavedWallets: false, includeSettings: false };
    const built = await buildBackup(none);
    expect(JSON.stringify(built)).not.toContain(ZPUB);
    expect(built.savedWallets).toBeUndefined();
    expect(built.settings).toBeUndefined();

    const full = await buildBackup(ALL);
    localStorage.clear();
    bookmarkStore.remove();
    await clearSavedWallets();
    const r = await restoreBackup(full, none);
    expect(r).toEqual({ bookmarks: 1, graphs: 0, savedWallets: 0, settings: 0, skippedWallets: 0, skippedLocked: 0, skippedScans: 0 });
    expect(bookmarkStore.getSnapshot().some((b) => b.type === "wallet")).toBe(false);
    expect(await listSavedWallets()).toEqual([]);
    expect(localStorage.getItem("ami-theme")).toBeNull();
  });

  it("does not take v1 or legacy files (they go through importBookmarks)", () => {
    expect(parseBackup({ version: 1, bookmarks: [], graphs: [] })).toBeNull();
    expect(parseBackup([txBookmark(1)])).toBeNull();
  });

  it("restores the custom API URL only with its own opt-in, validated", async () => {
    const p = { version: 2 as const, createdAt: 0, bookmarks: [], graphs: [], settings: { "ami-custom-api-url": "https://node.example:3006/api/", "ami-theme": "dark" } };
    expect(summarizeBackup(p)).toMatchObject({ settings: 1, customApiHost: "node.example:3006" });
    expect(await restoreBackup(p, ALL)).toMatchObject({ settings: 1 });
    expect(localStorage.getItem("ami-custom-api-url")).toBeNull();
    await restoreBackup(p, { ...ALL, includeSettings: false, includeCustomApi: true });
    expect(localStorage.getItem("ami-custom-api-url")).toBe("https://node.example:3006/api");
    localStorage.clear();
    const bad = { ...p, settings: { "ami-custom-api-url": "javascript:alert(1)" } };
    expect(summarizeBackup(bad).customApiHost).toBeNull();
    await restoreBackup(bad, { ...ALL, includeCustomApi: true });
    expect(localStorage.getItem("ami-custom-api-url")).toBeNull();
  });

  it("sanitizes restored analysis settings", async () => {
    const hostile = JSON.stringify({ walletGapLimit: 1e9, maxDepth: -3, timeout: "x", enableCache: "false", extra: 1 });
    await restoreBackup({ version: 2, createdAt: 0, bookmarks: [], graphs: [], settings: { "analysis-settings": hostile } }, ALL);
    expect(getAnalysisSettings()).toEqual({ ...DEFAULT_ANALYSIS_SETTINGS, walletGapLimit: 1000, maxDepth: 1 });
    expect(JSON.parse(localStorage.getItem("analysis-settings")!)).not.toHaveProperty("extra");
  });

  it("ignores unknown settings keys", async () => {
    const r = await restoreBackup({ version: 2, createdAt: 0, bookmarks: [], graphs: [], settings: { "ami-theme": "dark", "other-key": "x" } }, ALL);
    expect(r.settings).toBe(1);
    expect(localStorage.getItem("other-key")).toBeNull();
  });
});

/** react-i18next's fallback: the default value with its placeholders filled. */
const t = ((key: string, opts?: Record<string, unknown>) =>
  String((opts?.defaultValue as string) ?? key).replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(opts?.[k]))) as unknown as TFunction;

describe("backups with the wallet lock", () => {
  vi.setConfig({ testTimeout: 60_000 });
  const PW = "device password";
  const FILE_PW = "backup password";
  const PH = placeholderFor(ZPUB);
  const KEY = walletKey(parsed, BASE);
  const ADDRESS = addr(0, 0);
  const SECRET_LABEL = "Savings";
  const OPTS = { includeWallets: true, includeSavedWallets: true, includeSettings: false };
  const lockedBookmark: Bookmark = { input: PH, type: "wallet", grade: "C", score: 50, savedAt: 5, locked: true };
  const scan = (): WalletSnapshot => ({
    ...snap(1000),
    infos: [{ derived: { path: "0/0", address: ADDRESS, isChange: false, index: 0 }, addressData: null, txs: [], utxos: [] }],
  });
  const b64 = (n: number) => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(n))));

  /** A v2 vault over a known raw data key (a test may re-wrap it, as a password change does). */
  async function vaultOf(raw: Uint8Array, kid: string, pw: string, legacy = false): Promise<VaultV2> {
    const salt = b64(16);
    const wrap = await wrapDataKey(raw, await derivePasswordKey(pw, salt, MIN_ITERATIONS), wrapAad(kid, "password"));
    const key = await crypto.subtle.importKey("raw", new Uint8Array(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    const empty: VaultV2 = {
      format: "am-i-exposed-vault", v: 2, kid, body: { iv: "", gzip: false, ct: "" },
      wraps: [{ kind: "password", kdf: "PBKDF2-SHA256", iterations: MIN_ITERATIONS, salt, ...wrap, ...(legacy ? { legacy: true as const } : {}) }],
    };
    return sealBody(empty, { [PH]: { input: ZPUB, label: SECRET_LABEL } }, { key, kid });
  }
  /** Password change: the same data key re-wrapped under a new password, the body untouched. */
  async function changePassword(v: VaultV2, raw: Uint8Array, pw: string): Promise<VaultV2> {
    return { ...v, wraps: (await vaultOf(raw, v.kid, pw)).wraps };
  }

  const reset = async () => {
    localStorage.clear();
    bookmarkStore.remove();
    vaultStore.remove();
    lockNow();
    await clearSavedWallets();
  };
  /** Every json row of the saved-scan DB, raw. */
  const rows = async () => {
    const db = await new Promise<IDBDatabase>((res) => { const q = indexedDB.open("aie-wallets"); q.onsuccess = () => res(q.result); });
    const all = await new Promise<{ key: string; json: string }[]>((res) => { const q = db.transaction("data").objectStore("data").getAll(); q.onsuccess = () => res(q.result as { key: string; json: string }[]); });
    db.close();
    return all;
  };
  const leaks = async () => {
    const ls = JSON.stringify(localStorage);
    const db = JSON.stringify(await rows());
    return [ZPUB, SECRET_LABEL, ADDRESS].filter((x) => ls.includes(x) || db.includes(x));
  };
  /** A backup of another device locked with FILE_PW: one locked wallet and its sealed scan. */
  async function otherDeviceBackup(snapshot: WalletSnapshot = scan()) {
    await reset();
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const vault = await vaultOf(raw, "other-device", FILE_PW);
    vaultStore.set(vault);
    bookmarkStore.set([lockedBookmark]);
    await unlock(FILE_PW);
    expect(await saveSnapshot(KEY, ZPUB, BASE, snapshot, undefined, snapshotDek())).toBe(true);
    const backup = JSON.parse(JSON.stringify(await buildBackup(OPTS))) as unknown;
    await reset();
    return parseBackup(backup)!;
  }
  /** This device: lock on with its own password, unlocked. */
  const lockedDevice = async () => {
    bookmarkStore.set([txBookmark(1)]);
    expect(await enableLock(PW)).toBe(true);
  };
  const opensHere = async () => {
    const b = bookmarkStore.getSnapshot().find((x) => x.type === "wallet")!;
    expect(resolveBookmarkInput(b)).toBe(ZPUB);
    expect(await loadSnapshot(KEY, ZPUB, snapshotDek())).toMatchObject({ infos: [{ derived: { address: ADDRESS } }] });
  };

  beforeEach(reset);

  it("lock off here: the file's vault is adopted and its sealed scans stored as is", async () => {
    const p = await otherDeviceBackup();
    const r = await restoreBackup(p, OPTS);
    expect(r).toMatchObject({ bookmarks: 1, savedWallets: 1, skippedLocked: 0 });
    expect(vaultStore.getSnapshot()).toEqual(p.walletVault);
    expect((await rows())[0]!.json).toBe(p.savedWallets![0]!.json);
    expect(await leaks()).toEqual([]);
    await unlock(FILE_PW);
    await opensHere();
  });

  it("unlocked here: the file's records open with the backup password and are sealed again under this device's key", async () => {
    const p = await otherDeviceBackup();
    await lockedDevice();
    const r = await restoreBackup(p, OPTS, FILE_PW);
    expect(r).toMatchObject({ bookmarks: 1, savedWallets: 1, skippedLocked: 0, skippedWallets: 0 });
    expect(await leaks()).toEqual([]);
    expect((await rows())[0]!.json).not.toBe(p.savedWallets![0]!.json);
    await opensHere();
    // This device's own password opens them after a reload
    lockNow();
    await unlock(PW);
    await opensHere();
  });

  it("unlocked here without the backup password, or with a wrong one: locked wallets and sealed scans are skipped and counted", async () => {
    const p = await otherDeviceBackup();
    await lockedDevice();
    const vaultBefore = localStorage.getItem(VAULT_KEY);
    expect(await backupNeedsPassword(p.walletVault)).toBe(true);
    for (const pw of [undefined, "wrong password"]) {
      const r = await restoreBackup(p, OPTS, pw);
      expect(r).toMatchObject({ bookmarks: 0, savedWallets: 0, skippedLocked: 1 });
      expect(localStorage.getItem(VAULT_KEY)).toBe(vaultBefore);
      expect(bookmarkStore.getSnapshot()).toEqual([txBookmark(1)]);
      expect(await rows()).toEqual([]);
    }
  });

  it("a backup made after the password changed still restores its records (opened with this device's key)", async () => {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const v1 = await vaultOf(raw, "this-device", PW, true);
    vaultStore.set(v1);
    bookmarkStore.set([lockedBookmark]);
    await unlock(PW);
    expect(await saveSnapshot(KEY, ZPUB, BASE, scan(), undefined, snapshotDek())).toBe(true);
    const p = parseBackup(JSON.parse(JSON.stringify(await buildBackup(OPTS))))!;
    // Password changed: the legacy wrap is gone, the data key is the same
    vaultStore.set(await changePassword(v1, raw, "new password"));
    lockNow();
    await unlock("new password");
    expect(vaultStore.getSnapshot()).not.toEqual(p.walletVault);
    bookmarkStore.set([]);
    await clearSavedWallets();

    expect(await backupNeedsPassword(p.walletVault)).toBe(false);
    const r = await restoreBackup(p, OPTS);
    expect(r).toMatchObject({ bookmarks: 1, savedWallets: 1, skippedLocked: 0 });
    await opensHere();
  });

  it("a v1 backup restores into a v2 device by its password, and is skipped and counted without it", async () => {
    // A v1 build's storage: the v1 fixture vault (ZPUB under its password) and the locked bookmark
    const V1_PW = "correct horse battery";
    localStorage.setItem(VAULT_KEY, JSON.stringify(v1Fixture));
    bookmarkStore.set([{ ...lockedBookmark, label: SECRET_LABEL }]);
    const p = parseBackup(JSON.parse(JSON.stringify(await buildBackup(OPTS))))!;
    expect(p.walletVault).toEqual(v1Fixture);
    // The device migrates to v2 (fresh data key), then loses the bookmark
    await unlock(V1_PW);
    expect(vaultStore.getSnapshot()).toMatchObject({ format: "am-i-exposed-vault" });
    bookmarkStore.set([txBookmark(1)]);
    // The next unlock drops the key no bookmark uses
    lockNow();
    await unlock(V1_PW);
    expect(vaultEntry(PH)).toBeNull();

    expect(await backupNeedsPassword(p.walletVault)).toBe(true);
    expect(await restoreBackup(p, OPTS)).toMatchObject({ bookmarks: 0, skippedLocked: 1 });
    const r = await restoreBackup(p, OPTS, V1_PW);
    expect(r).toMatchObject({ bookmarks: 1, skippedLocked: 0 });
    expect(resolveBookmarkInput(bookmarkStore.getSnapshot().find((b) => b.type === "wallet")!)).toBe(ZPUB);
    // The name moved into the vault, nothing about the wallet in clear
    expect(vaultEntry(PH)).toMatchObject({ input: ZPUB, label: SECRET_LABEL });
    expect(await leaks()).toEqual([]);
  });

  it("locked here: only records of this very vault are taken, and nothing is written in clear", async () => {
    const other = await otherDeviceBackup();
    // A lock-off backup: a plain wallet bookmark and a clear scan
    bookmarkStore.set([{ ...walletBookmark, label: SECRET_LABEL }]);
    await saveSnapshot(KEY, ZPUB, BASE, scan());
    const clear = parseBackup(JSON.parse(JSON.stringify(await buildBackup(OPTS))))!;
    await reset();
    // This device: its wallet and scan sealed, then locked
    bookmarkStore.set([{ ...walletBookmark, label: SECRET_LABEL }]);
    await saveSnapshot(KEY, ZPUB, BASE, scan());
    expect(await enableLock(PW)).toBe(true);
    const same = parseBackup(JSON.parse(JSON.stringify(await buildBackup(OPTS))))!;
    lockNow();
    await clearSavedWallets();

    expect(await backupNeedsPassword(other.walletVault)).toBe(false);
    // Each wallet counted once: the bookmark message (unlock first) covers its scan
    let r = await restoreBackup(other, OPTS, FILE_PW);
    expect(r).toMatchObject({ savedWallets: 0, skippedWallets: 1, skippedLocked: 0, skippedScans: 0 });
    expect(restoredMessage(t, r)).toBe("Restored 0 bookmarks and 0 graphs. " + skippedMessage(t, 1));
    r = await restoreBackup(clear, OPTS);
    expect(r).toMatchObject({ savedWallets: 0, skippedWallets: 1, skippedLocked: 0, skippedScans: 0 });
    // Scans alone: their own line, with the right reason
    r = await restoreBackup(other, { ...OPTS, includeWallets: false });
    expect(r).toMatchObject({ savedWallets: 0, skippedWallets: 0, skippedLocked: 0, skippedScans: 1, skippedScansReason: "locked" });
    expect(restoredMessage(t, r)).toBe("Restored 0 bookmarks and 0 graphs. 1 saved wallet scans were not restored while the wallet lock is locked. Unlock it and restore again.");
    expect(await rows()).toEqual([]);
    expect(await leaks()).toEqual([]);

    r = await restoreBackup(same, OPTS);
    expect(r).toMatchObject({ savedWallets: 1, skippedLocked: 0 });
    expect(await leaks()).toEqual([]);
    await unlock(PW);
    await opensHere();
  });

  it("a sealed scan over 64 KiB with its keys reordered is stored in canonical order and opens", async () => {
    // Random labels do not compress: the sealed record stays large
    const big = { ...scan(), labels: Array.from({ length: 40 }, (_, i) => ({ type: "tx" as const, ref: TXID, label: `${i}:${b64(2048)}` })) };
    const p = await otherDeviceBackup(big);
    const entry = p.savedWallets![0]!;
    const s = JSON.parse(entry.json) as Record<string, unknown>;
    const reordered = JSON.stringify(Object.fromEntries(Object.entries(s).reverse()));
    expect(reordered.length).toBeGreaterThan(64 * 1024);
    expect(reordered.startsWith('{"format"')).toBe(false);

    const r = await restoreBackup({ ...p, savedWallets: [{ ...entry, json: reordered }] }, OPTS);
    expect(r).toMatchObject({ savedWallets: 1 });
    expect((await rows())[0]!.json).toBe(entry.json);
    await unlock(FILE_PW);
    expect((await loadSnapshot(KEY, ZPUB, snapshotDek()))?.labels).toHaveLength(40);
  });

  it("lock off here: a v1 vault in the file is adopted and opens by its password", async () => {
    const p = { version: 2 as const, createdAt: 0, bookmarks: [lockedBookmark], graphs: [], walletVault: v1Fixture as StoredVault };
    expect(await restoreBackup(p, OPTS)).toMatchObject({ bookmarks: 1, skippedLocked: 0, skippedScans: 0 });
    expect(vaultStore.getSnapshot()).toEqual(v1Fixture);
    await unlock("correct horse battery");
    expect(resolveBookmarkInput(bookmarkStore.getSnapshot()[0]!)).toBe(ZPUB);
  });

  it("lock off here, wallets not restored: the file's sealed scans are skipped and counted with their reason", async () => {
    const p = await otherDeviceBackup();
    const r = await restoreBackup(p, { ...OPTS, includeWallets: false });
    expect(r).toMatchObject({ savedWallets: 0, skippedLocked: 0, skippedScans: 1, skippedScansReason: "lockMissing" });
    expect(restoredMessage(t, r)).toContain("1 encrypted saved wallet scans were not restored: their wallet lock was not restored.");
    expect(vaultStore.getSnapshot()).toBeNull();
    expect(await rows()).toEqual([]);
  });

  it("lock off here, vault adopted: the file's clear scans are skipped with their reason", async () => {
    const p = await otherDeviceBackup();
    const clearScan = { meta: { ...p.savedWallets![0]!.meta, key: "b".repeat(64) }, json: JSON.stringify({ v: SNAPSHOT_VERSION }) };
    const r = await restoreBackup({ ...p, savedWallets: [...p.savedWallets!, clearScan] }, OPTS);
    expect(r).toMatchObject({ savedWallets: 1, skippedLocked: 0, skippedScans: 1, skippedScansReason: "lockRestored" });
    expect((await rows()).map((x) => x.key)).toEqual([KEY]);
  });

  it("a restore that fails after adopting the file's vault leaves the lock off, with no sealed scan behind", async () => {
    const p = await otherDeviceBackup();
    const set = vi.spyOn(bookmarkStore, "set").mockReturnValue(false);
    try {
      expect(await restoreBackup(p, OPTS)).toMatchObject({ error: "storage_full" });
    } finally {
      set.mockRestore();
    }
    expect(vaultStore.getSnapshot()).toBeNull();
    expect(sealPassPending()).toBe(false);
    expect(await rows()).toEqual([]);
  });
});
