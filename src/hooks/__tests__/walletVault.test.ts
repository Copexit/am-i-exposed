// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import "fake-indexeddb/auto";
import { bookmarkStore, mergeBookmarks, type Bookmark } from "@/hooks/useBookmarks";
import { ZPUB } from "@/lib/wallet/__tests__/fake-chain";
import { DamagedVaultError, isStoredVault, parseVault, placeholderFor, unwrapPasswordWrap, VAULT_KEY, type VaultV2 } from "@/lib/backup/wallet-vault";
import { signalUnknownPasskey } from "@/lib/crypto/passkey";
import v1Fixture from "@/lib/backup/__tests__/v1-vault.json";
import * as saved from "@/lib/wallet/saved-wallets";
import { walletKey, type WalletSnapshot } from "@/lib/wallet/saved-wallets";
import { parseXpub } from "@/lib/bitcoin/descriptor";
import { WrongPasswordError } from "@/lib/crypto/envelope";
import { storage } from "@/lib/platform";
import { fingerprintStorageKey, primeAccountPath, primeFingerprint, sessionAccountPath, storedFingerprint, storeFingerprint } from "@/lib/wallet/fingerprint-memory";
import { getSigner, primeSigner, setSigner } from "@/lib/payjoin/signer";
import { walletId, walletKey as psbtWalletKey } from "@/lib/wallet/psbt-builder";
import { addr } from "@/lib/wallet/__tests__/fake-chain";
import {
  addPasskey, disableLock, enableLock, forgetLockedWallets, isUnlocked, lockNow, passkeys, removePasskey, resolveBookmarkInput, saveWalletBookmark, sealPassPending, snapshotDek,
  undoAdoption, unlock, unlockWithPasskey, updateVaultEntry, vaultEntry, vaultStore, walletBookmarkName, walletDisplay,
} from "../walletVault";
import { buildBackup, restoreBackup } from "../backup";

// Pass-through spies: the lock passes are checked to call the snapshot passes, in order
vi.mock("@/lib/wallet/saved-wallets", async (orig) => {
  const m = await orig<typeof import("@/lib/wallet/saved-wallets")>();
  return { ...m, sealClearSnapshots: vi.fn(m.sealClearSnapshots), openSealedSnapshots: vi.fn(m.openSealedSnapshots), forgetSealedSnapshots: vi.fn(m.forgetSealedSnapshots) };
});

// Runs while the stand-in passkey prompt is open (say Lock now)
const prompt = vi.hoisted(() => ({ during: null as (() => void) | null }));

// WebAuthn stand-in: each "passkey" is a fixed AES key, so the vault side is tested for real
vi.mock("@/lib/crypto/passkey", async (orig) => {
  const m = await orig<typeof import("@/lib/crypto/passkey")>();
  const env = await import("@/lib/crypto/envelope");
  const keks = new Map<string, CryptoKey>();
  let n = 0;
  return {
    ...m,
    createPasskeyWrap: vi.fn(async (raw: Uint8Array, kid: string, label: string) => {
      const credId = `cred-${++n}`;
      prompt.during?.();
      const kek = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      keks.set(credId, kek);
      const w = await env.wrapDataKey(raw, kek, env.wrapAad(kid, "passkey"));
      return { kind: "passkey", credId, prfSalt: btoa("s".repeat(32)), label, createdAt: 1, ...w };
    }),
    signalUnknownPasskey: vi.fn(async () => {}),
    // The user picks the last stored passkey
    unwrapWithPasskey: vi.fn(async (wraps: { credId: string; iv: string; wrapped: string }[], kid: string) => {
      const w = wraps.at(-1);
      if (!w) throw new m.PasskeyError("unavailable");
      return env.unwrapDataKey(w, keks.get(w.credId)!, env.wrapAad(kid, "passkey"));
    }),
  };
});

// PBKDF2 at 600k iterations per seal/open
vi.setConfig({ testTimeout: 30_000 });

const PW = "correct horse battery";
const TXID = "a".repeat(64);
const wallet = (input = ZPUB, savedAt = 5): Bookmark => ({ input, type: "wallet", grade: "C", score: 50, savedAt, scriptType: "p2wpkh", network: "mainnet", label: "Savings" });
const tx: Bookmark = { input: TXID, type: "txid", grade: "B", score: 70, savedAt: 4 };
const OPTS = { includeWallets: true, includeSavedWallets: false, includeSettings: false };

beforeEach(() => {
  localStorage.clear();
  bookmarkStore.remove();
  vaultStore.remove();
  lockNow();
});

describe("wallet key lock", () => {
  it("Lock now and Forgot password drop the fingerprints, paths and signer answers held in memory", async () => {
    const id = walletId(psbtWalletKey(ZPUB, "p2wpkh"));
    for (const forget of [lockNow, () => void forgetLockedWallets()]) {
      await enableLock(PW);
      primeFingerprint(ZPUB, "deadbeef");
      primeAccountPath(ZPUB, "m/84'/0'/1'");
      primeSigner(id, "trezor");
      forget();
      expect(storedFingerprint(ZPUB)).toBeNull();
      expect(sessionAccountPath(ZPUB)).toBeNull();
      expect(getSigner(id)).toBeNull();
      vaultStore.remove();
      lockNow();
    }
  });

  it("walletDisplay and walletBookmarkName: nothing of a locked wallet while locked, its vault entry once unlocked", async () => {
    bookmarkStore.set([wallet(), tx]);
    expect(walletBookmarkName(bookmarkStore.getSnapshot(), ZPUB)).toBe("Savings");
    expect(await enableLock(PW)).toBe(true);
    lockNow();
    const [w] = bookmarkStore.getSnapshot().filter((b) => b.type === "wallet");
    expect(walletDisplay(w!)).toEqual({ name: null, scriptType: null, network: null });
    expect(walletBookmarkName(bookmarkStore.getSnapshot(), ZPUB)).toBe("");
    await unlock(PW);
    expect(walletDisplay(w!)).toEqual({ name: "Savings", scriptType: "p2wpkh", network: "mainnet" });
    expect(walletBookmarkName(bookmarkStore.getSnapshot(), ZPUB)).toBe("Savings");
    expect(walletBookmarkName(bookmarkStore.getSnapshot(), TXID)).toBeUndefined();
  });

  it("enable: localStorage holds no raw key, only a placeholder distinct from walletKey", async () => {
    bookmarkStore.set([wallet(), tx]);
    expect(await enableLock(PW)).toBe(true);
    expect(JSON.stringify(localStorage)).not.toContain(ZPUB);
    const [w] = bookmarkStore.getSnapshot().filter((b) => b.type === "wallet");
    expect(w).toMatchObject({ input: placeholderFor(ZPUB), locked: true });
    // Name, script type and network moved into the vault
    expect(w).not.toHaveProperty("label");
    expect(w).not.toHaveProperty("scriptType");
    expect(vaultEntry(w!.input)).toMatchObject({ input: ZPUB, label: "Savings", scriptType: "p2wpkh", network: "mainnet" });
    expect(w!.input).toMatch(/^wallet-locked:[0-9a-f]{16}$/);
    expect(walletKey(parseXpub(ZPUB), "https://mempool.space/api")).not.toContain(w!.input.slice(14));
    expect(localStorage.getItem(VAULT_KEY)).toContain("am-i-exposed-vault");
  });

  it("enable drops a wallet's remembered fingerprint: none is kept beside a locked wallet", async () => {
    bookmarkStore.set([{ ...wallet(), fingerprint: "a1b2c3d4" }]);
    expect(await enableLock(PW)).toBe(true);
    expect(bookmarkStore.getSnapshot()[0]).not.toHaveProperty("fingerprint");
    expect(localStorage.getItem("bookmarks")).not.toContain("a1b2c3d4");
  });

  it("unlock resolves; a wrong password fails; lock now and a reload lock again", async () => {
    bookmarkStore.set([wallet()]);
    await enableLock(PW);
    lockNow();
    const [w] = bookmarkStore.getSnapshot();
    expect(resolveBookmarkInput(w!)).toBeNull();
    await expect(unlock("wrong password")).rejects.toBeInstanceOf(WrongPasswordError);
    expect(isUnlocked()).toBe(false);
    await unlock(PW);
    expect(resolveBookmarkInput(w!)).toBe(ZPUB);

    vi.resetModules();
    const fresh = await import("../walletVault");
    const { bookmarkStore: freshStore } = await import("@/hooks/useBookmarks");
    expect(fresh.isUnlocked()).toBe(false);
    expect(fresh.resolveBookmarkInput(freshStore.getSnapshot()[0]!)).toBeNull();
  });

  it("disable restores the plain keys and deletes the vault", async () => {
    bookmarkStore.set([wallet(), tx]);
    await enableLock(PW);
    await expect(disableLock("nope nope")).rejects.toBeInstanceOf(WrongPasswordError);
    expect(await disableLock(PW)).toBe(true);
    expect(localStorage.getItem(VAULT_KEY)).toBeNull();
    const w = bookmarkStore.getSnapshot().find((b) => b.type === "wallet");
    expect(w).toEqual(wallet());
  });

  it("forgot password removes the vault and only the locked wallets", async () => {
    bookmarkStore.set([{ ...wallet(placeholderFor(ZPUB)), locked: true }, tx]);
    localStorage.setItem(VAULT_KEY, JSON.stringify({ format: "am-i-exposed-sealed", v: 1, kdf: "PBKDF2-SHA256", iterations: 600000, salt: "", iv: "", gzip: true, ct: "" }));
    await forgetLockedWallets();
    expect(bookmarkStore.getSnapshot()).toEqual([tx]);
    expect(localStorage.getItem(VAULT_KEY)).toBeNull();
  });

  it("a new wallet bookmark goes into the vault while unlocked, and asks first while locked", async () => {
    await enableLock(PW);
    expect(await saveWalletBookmark(wallet())).toBe("ok");
    expect(JSON.stringify(localStorage)).not.toContain(ZPUB);
    const [w] = bookmarkStore.getSnapshot();
    expect(w?.locked).toBe(true);
    expect(resolveBookmarkInput(w!)).toBe(ZPUB);

    lockNow();
    bookmarkStore.set([]);
    expect(await saveWalletBookmark(wallet())).toBe("locked");
    expect(bookmarkStore.getSnapshot()).toEqual([]);
  });

  it("plain wallet imports are skipped while the lock is on, never stored in clear", async () => {
    await enableLock(PW);
    expect(mergeBookmarks([wallet()], true)).toBe(0);
    expect(JSON.stringify(localStorage)).not.toContain(ZPUB);
  });

  it("a backup carries the vault; restore adopts it, or merges it when the same password opens both", async () => {
    bookmarkStore.set([wallet()]);
    await enableLock(PW);
    const backup = await buildBackup(OPTS);
    expect(backup.walletVault).toBeDefined();
    expect(JSON.stringify(backup)).not.toContain(ZPUB);

    // Fresh browser, lock off: the vault comes as is
    localStorage.clear(); bookmarkStore.remove(); vaultStore.remove(); lockNow();
    let r = await restoreBackup(backup, OPTS);
    expect(r).toMatchObject({ bookmarks: 1, skippedWallets: 0 });
    await unlock(PW);
    expect(resolveBookmarkInput(bookmarkStore.getSnapshot()[0]!)).toBe(ZPUB);

    // Another vault with another password: its locked wallets are skipped, this vault is kept
    localStorage.clear(); bookmarkStore.remove(); vaultStore.remove(); lockNow();
    bookmarkStore.set([tx]);
    await enableLock("another password");
    const vaultBefore = localStorage.getItem(VAULT_KEY);
    r = await restoreBackup(backup, OPTS);
    expect(r).toMatchObject({ skippedWallets: 0, skippedLocked: 1 });
    expect(localStorage.getItem(VAULT_KEY)).toBe(vaultBefore);
    expect(bookmarkStore.getSnapshot()).toEqual([tx]);
  });

  describe("v2 vault", () => {
    const DESC = `wpkh(${ZPUB}/0/*)`;
    /** Storage as a v1 build left it: the v1 fixture (ZPUB and DESC under PW) and their locked bookmarks. */
    const seedV1 = () => {
      localStorage.setItem(VAULT_KEY, JSON.stringify(v1Fixture));
      bookmarkStore.set([{ ...wallet(placeholderFor(ZPUB)), locked: true }, { ...wallet(placeholderFor(DESC), 3), locked: true }, tx]);
    };
    const stored = () => JSON.parse(localStorage.getItem(VAULT_KEY)!) as { format: string; wraps: { legacy?: boolean; salt: string }[] };

    it("a v1 vault in storage migrates on the first unlock and the stored vault is v2", async () => {
      seedV1();
      await unlock(PW);
      expect(stored()).toMatchObject({ format: "am-i-exposed-vault", v: 2 });
      expect(stored().wraps[0]).toMatchObject({ kind: "password", legacy: true, salt: v1Fixture.salt, iterations: v1Fixture.iterations });
      expect(isUnlocked()).toBe(true);
      expect(bookmarkStore.getSnapshot().filter((b) => b.locked).map((b) => resolveBookmarkInput(b))).toEqual([ZPUB, DESC]);
      expect(JSON.stringify(localStorage)).not.toContain(ZPUB);

      // The migrated vault opens again with the same password, and a wrong one still fails
      lockNow();
      await expect(unlock("wrong password")).rejects.toBeInstanceOf(WrongPasswordError);
      await unlock(PW);
      expect(resolveBookmarkInput(bookmarkStore.getSnapshot()[0]!)).toBe(ZPUB);
    });

    it("two unlocks racing a migration end with one v2 vault and both tabs' bookmarks intact", async () => {
      seedV1();
      vi.resetModules();
      const tabB = await import("../walletVault");
      const { bookmarkStore: storeB } = await import("@/hooks/useBookmarks");
      // Tab B migrates and stores its v2 vault between tab A's seal and its compare-and-swap check
      const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
      let dekSeals = 0;
      const spy = vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (alg, key, data) => {
        const out = await encrypt(alg, key, data);
        const aad = (alg as AesGcmParams).additionalData;
        // seal 1: the migrated body inside openVault; seal 2: tab A's commit
        if (aad && new TextDecoder().decode(aad as Uint8Array).startsWith("ami-dek-v1|") && ++dekSeals === 2) {
          spy.mockRestore();
          await tabB.unlock(PW);
        }
        return out;
      });
      await unlock(PW);
      expect(dekSeals).toBe(2);
      expect(stored().format).toBe("am-i-exposed-vault");
      expect(stored().wraps).toHaveLength(1);
      expect(isUnlocked()).toBe(true);
      expect(tabB.isUnlocked()).toBe(true);
      for (const [resolve, list] of [[resolveBookmarkInput, bookmarkStore.getSnapshot()], [tabB.resolveBookmarkInput, storeB.getSnapshot()]] as const) {
        expect(list).toHaveLength(3);
        expect(list.filter((b) => b.locked).map((b) => resolve(b))).toEqual([ZPUB, DESC]);
      }
    });

    /** Run `f` on the n-th data-key seal (seal 1: the migrated body inside openVault; then each commit). */
    const onDekSeal = (f: (n: number) => void) => {
      const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
      let n = 0;
      return vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (alg, key, data) => {
        const out = await encrypt(alg, key, data);
        const aad = (alg as AesGcmParams).additionalData;
        if (aad && new TextDecoder().decode(aad as Uint8Array).startsWith("ami-dek-v1|")) f(++n);
        return out;
      });
    };

    it("Lock now pressed during the migration wins: the tab stays locked", async () => {
      seedV1();
      const spy = onDekSeal((n) => { if (n === 2) lockNow(); });
      await unlock(PW);
      spy.mockRestore();
      expect(isUnlocked()).toBe(false);
      expect(snapshotDek()).toBeNull();
      // The migration itself landed
      expect(stored().format).toBe("am-i-exposed-vault");
    });

    it("Lock now pressed while unlock derives the key wins", async () => {
      bookmarkStore.set([wallet()]);
      await enableLock(PW);
      lockNow();
      const u = unlock(PW);
      lockNow();
      await u;
      expect(isUnlocked()).toBe(false);
      expect(snapshotDek()).toBeNull();
    });

    it("a tab left on v1 (migration kept conflicting) hands out no data key; its next write stores v2", async () => {
      seedV1();
      // Each migration commit finds the bookmarks changed: three conflicts, unlock gives up on migrating
      const spy = onDekSeal((n) => { if (n >= 2) bookmarkStore.set([...bookmarkStore.getSnapshot().filter((b) => b.type !== "txid"), { ...tx, savedAt: n }]); });
      await unlock(PW);
      spy.mockRestore();
      expect(isUnlocked()).toBe(true);
      expect(stored().format).toBe("am-i-exposed-sealed");
      expect(snapshotDek()).toBeNull();
      expect(await saveWalletBookmark(wallet("xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj"))).toBe("ok");
      expect(stored()).toMatchObject({ format: "am-i-exposed-vault", v: 2 });
      expect(snapshotDek()).not.toBeNull();
    });

    it("another tab rewriting the vault drops this tab's unlocked state, data key included", async () => {
      bookmarkStore.set([wallet()]);
      await enableLock(PW);
      const mine = vaultStore.getSnapshot()!;
      expect(snapshotDek()).not.toBeNull();
      vaultStore.set(v1Fixture as never);
      expect(snapshotDek()).toBeNull();
      // Dropped, not only hidden: the same vault back does not unlock this tab again
      vaultStore.set(mine);
      expect(isUnlocked()).toBe(false);
      expect(snapshotDek()).toBeNull();
    });

    it.each<[string, (mine: object) => string | null]>([
      ["vault replaced by an older v1 vault", () => JSON.stringify(v1Fixture)],
      ["vault body changed", (mine) => JSON.stringify({ ...mine, body: "AAAA" })],
      ["wallets forgotten elsewhere", () => null],
    ])("%s: a storage event leaves this tab with no data key and locked", async (_n, next) => {
      bookmarkStore.set([wallet()]);
      await enableLock(PW);
      const mine = vaultStore.getSnapshot()!;
      expect(snapshotDek()).not.toBeNull();
      const raw = next(mine);
      if (raw === null) localStorage.removeItem(VAULT_KEY); else localStorage.setItem(VAULT_KEY, raw);
      window.dispatchEvent(new StorageEvent("storage", { key: VAULT_KEY, newValue: raw }));
      expect(snapshotDek()).toBeNull();
      expect(isUnlocked()).toBe(false);
    });

    it("another tab's migration of the same v1 vault (rotated data key) makes this tab stale", async () => {
      seedV1();
      await unlock(PW);
      const theirs = localStorage.getItem(VAULT_KEY)!; // the other tab's v2 vault and data key
      lockNow();
      seedV1();
      await unlock(PW); // this tab: its own migration, its own data key
      expect(snapshotDek()).not.toBeNull();
      expect(localStorage.getItem(VAULT_KEY)).not.toBe(theirs);
      localStorage.setItem(VAULT_KEY, theirs);
      window.dispatchEvent(new StorageEvent("storage", { key: VAULT_KEY, newValue: theirs }));
      expect(snapshotDek()).toBeNull();
      expect(isUnlocked()).toBe(false);
    });

    it("vaultEntry returns the entry while unlocked and null when locked", async () => {
      bookmarkStore.set([wallet()]);
      await enableLock(PW);
      const ph = placeholderFor(ZPUB);
      expect(vaultEntry(ph)).toEqual({ input: ZPUB, label: "Savings", scriptType: "p2wpkh", network: "mainnet" });
      expect(vaultEntry(placeholderFor(DESC))).toBeNull();
      lockNow();
      expect(vaultEntry(ph)).toBeNull();
    });

    it("updateVaultEntry stores a label in the sealed body", async () => {
      bookmarkStore.set([wallet()]);
      await enableLock(PW);
      const ph = placeholderFor(ZPUB);
      expect(await updateVaultEntry(ph, { label: "Cold storage" })).toBe("ok");
      expect(vaultEntry(ph)).toMatchObject({ input: ZPUB, label: "Cold storage" });
      expect(localStorage.getItem(VAULT_KEY)).not.toContain("Cold storage");
      expect(await updateVaultEntry(placeholderFor(DESC), { label: "x" })).toBe("ok"); // no such entry: nothing to do
      // Sealed, not only in memory: a fresh unlock reads it back
      lockNow();
      expect(await updateVaultEntry(ph, { label: "y" })).toBe("locked");
      await unlock(PW);
      expect(vaultEntry(ph)).toMatchObject({ input: ZPUB, label: "Cold storage" });
    });
  });

  describe("sealing pass (names, fingerprints, signer answers, saved scans)", () => {
    const BASE = "https://mempool.space/api";
    const SNAP_KEY = walletKey(parseXpub(ZPUB), BASE);
    const FP = "a1b2c3d4";
    const SID = walletId(psbtWalletKey(ZPUB, "p2wpkh"));
    const ADDRESS = addr(0, 0);
    const snap = (): WalletSnapshot => {
      const now = Date.now();
      return {
        v: saved.SNAPSHOT_VERSION, scannedAt: now, fullScanAt: now, gapLimit: 20, tipHeight: 1000, scriptType: "p2wpkh", lastUsed: { 0: 0, 1: -1 },
        infos: [{ derived: { path: "0/0", address: ADDRESS, isChange: false, index: 0 }, addressData: null, txs: [], utxos: [] }], traces: [], labels: [],
      };
    };
    /** Every json row of the saved-scan DB, raw. */
    const rows = async () => {
      const db = await new Promise<IDBDatabase>((res) => { const q = indexedDB.open("aie-wallets"); q.onsuccess = () => res(q.result); });
      const all = await new Promise<{ key: string; json: string }[]>((res) => { const q = db.transaction("data").objectStore("data").getAll(); q.onsuccess = () => res(q.result as { key: string; json: string }[]); });
      db.close();
      return all;
    };
    /** Clear state as the lock-off app leaves it: a named bookmark, a remembered fingerprint, a signer answer, a saved scan. */
    const seedClear = async () => {
      bookmarkStore.set([{ ...wallet(), snapshotKey: SNAP_KEY }]);
      storeFingerprint(ZPUB, FP);
      setSigner(SID, "coldcard");
      expect(await saved.saveSnapshot(SNAP_KEY, ZPUB, BASE, snap())).toBe(true);
    };
    const leaks = async () => {
      const ls = JSON.stringify(localStorage);
      const db = JSON.stringify(await rows());
      return ["Savings", FP, "coldcard", ADDRESS].filter((x) => ls.includes(x) || db.includes(x));
    };

    beforeEach(async () => {
      await saved.clearSavedWallets();
      vi.mocked(saved.sealClearSnapshots).mockClear();
      vi.mocked(saved.openSealedSnapshots).mockClear();
      vi.mocked(saved.forgetSealedSnapshots).mockClear();
    });

    it("enable seals names, fingerprints, signer answers and snapshots, and leaves none in clear", async () => {
      await seedClear();
      expect(await leaks()).toEqual(["Savings", FP, "coldcard", ADDRESS]);
      expect(await enableLock(PW)).toBe(true);
      expect(saved.sealClearSnapshots).toHaveBeenCalledTimes(1);
      expect(await leaks()).toEqual([]);
      expect(localStorage.getItem(fingerprintStorageKey(ZPUB))).toBeNull();
      expect(localStorage.getItem(`ami-signer-${SID}`)).toBeNull();
      expect(vaultEntry(placeholderFor(ZPUB))).toEqual({ input: ZPUB, label: "Savings", scriptType: "p2wpkh", network: "mainnet", fingerprint: FP, signer: "coldcard" });
      expect(getSigner(SID)).toBe("coldcard");
      expect(await saved.loadSnapshot(SNAP_KEY, ZPUB, snapshotDek())).toMatchObject({ infos: [{ derived: { address: ADDRESS } }] });
    });

    it("disable restores all of them in clear (scans opened before the vault goes)", async () => {
      await seedClear();
      await enableLock(PW);
      const openPass = vi.mocked(saved.openSealedSnapshots);
      const vaultAtOpen: (string | null)[] = [];
      openPass.mockImplementation(async (dek) => {
        vaultAtOpen.push(localStorage.getItem(VAULT_KEY));
        return (await vi.importActual<typeof import("@/lib/wallet/saved-wallets")>("@/lib/wallet/saved-wallets")).openSealedSnapshots(dek);
      });
      expect(await disableLock(PW)).toBe(true);
      openPass.mockImplementation((await vi.importActual<typeof import("@/lib/wallet/saved-wallets")>("@/lib/wallet/saved-wallets")).openSealedSnapshots);
      // First pass with the vault still stored; a second one once it is gone
      expect(vaultAtOpen[0]).not.toBeNull();
      expect(vaultAtOpen.at(-1)).toBeNull();
      expect(localStorage.getItem(VAULT_KEY)).toBeNull();
      expect(bookmarkStore.getSnapshot()).toEqual([{ ...wallet(), snapshotKey: SNAP_KEY, fingerprint: FP }]);
      expect(localStorage.getItem(`ami-signer-${SID}`)).toBe("coldcard");
      expect((await rows())[0]!.json).toContain(ADDRESS);
      expect(await saved.loadSnapshot(SNAP_KEY, ZPUB)).not.toBeNull();
    });

    it("disable: a sealed save landing after the first open pass is opened too", async () => {
      await seedClear();
      await enableLock(PW);
      const actual = await vi.importActual<typeof import("@/lib/wallet/saved-wallets")>("@/lib/wallet/saved-wallets");
      vi.mocked(saved.openSealedSnapshots).mockImplementationOnce(async (dek) => {
        const n = await actual.openSealedSnapshots(dek);
        // A running scan saves with the data key it took earlier
        expect(await actual.saveSnapshot(SNAP_KEY, ZPUB, BASE, snap(), undefined, dek)).toBe(true);
        expect((await rows())[0]!.json).not.toContain(ADDRESS);
        return n;
      });
      expect(await disableLock(PW)).toBe(true);
      expect((await rows())[0]!.json).toContain(ADDRESS);
    });

    it("disable failing after the scans were opened (storage full) keeps the lock and seals them again", async () => {
      await seedClear();
      await enableLock(PW);
      const set = storage.setItem.bind(storage);
      const spy = vi.spyOn(storage, "setItem").mockImplementation((k, v) => {
        if (k === "bookmarks") throw new DOMException("full", "QuotaExceededError");
        set(k, v);
      });
      expect(await disableLock(PW)).toBe(false);
      spy.mockRestore();
      expect(saved.openSealedSnapshots).toHaveBeenCalledTimes(1);
      expect(localStorage.getItem(VAULT_KEY)).not.toBeNull();
      expect(await leaks()).toEqual([]);
      expect(await saved.loadSnapshot(SNAP_KEY, ZPUB, snapshotDek())).toMatchObject({ infos: [{ derived: { address: ADDRESS } }] });
    });

    it("disable interrupted after the open pass (the re-seal fails too): the next unlock seals again", async () => {
      await seedClear();
      await enableLock(PW);
      const actual = await vi.importActual<typeof import("@/lib/wallet/saved-wallets")>("@/lib/wallet/saved-wallets");
      vi.mocked(saved.openSealedSnapshots).mockImplementationOnce(async (dek) => {
        await actual.openSealedSnapshots(dek);
        throw new Error("tab closing");
      });
      vi.mocked(saved.sealClearSnapshots).mockRejectedValueOnce(new Error("storage error"));
      await expect(disableLock(PW)).rejects.toThrow("tab closing");
      expect(localStorage.getItem(VAULT_KEY)).not.toBeNull();
      expect(await leaks()).toEqual([ADDRESS]);
      expect(sealPassPending()).toBe(true);
      lockNow();
      await unlock(PW);
      expect(await leaks()).toEqual([]);
      expect(sealPassPending()).toBe(false);
    });

    it("unlock resumes the pass when fingerprint or signer keys are still in storage (no pass marker)", async () => {
      await seedClear();
      await enableLock(PW);
      lockNow();
      localStorage.setItem("ami-signer-0123456789abcdef", "jade");
      expect(sealPassPending()).toBe(true);
      await unlock(PW);
      expect(localStorage.getItem("ami-signer-0123456789abcdef")).toBeNull();
      expect(getSigner("0123456789abcdef")).toBe("jade");
    });

    it("disable writes back the signer answer of a bare xpub without a bookmark", async () => {
      await seedClear();
      localStorage.setItem("ami-signer-fedcba9876543210", "keepkey");
      await enableLock(PW);
      expect(localStorage.getItem("ami-signer-fedcba9876543210")).toBeNull();
      expect(await disableLock(PW)).toBe(true);
      expect(localStorage.getItem("ami-signer-fedcba9876543210")).toBe("keepkey");
      expect(localStorage.getItem(`ami-signer-${SID}`)).toBe("coldcard");
    });

    it("forget deletes sealed snapshots and their meta", async () => {
      await seedClear();
      await enableLock(PW);
      lockNow();
      expect(await saved.listSavedWallets()).toHaveLength(1);
      await forgetLockedWallets();
      expect(saved.forgetSealedSnapshots).toHaveBeenCalledTimes(1);
      expect(await saved.listSavedWallets()).toEqual([]);
      expect(await rows()).toEqual([]);
    });

    it("unlock primes rememberedFingerprint and getSigner from the vault", async () => {
      await seedClear();
      await enableLock(PW);
      // A reload: fresh module memory
      vi.resetModules();
      const vault = await import("../walletVault");
      const { rememberedFingerprint } = await import("@/components/wallet/sign/build");
      const signer = await import("@/lib/payjoin/signer");
      expect(rememberedFingerprint(ZPUB)).toBeNull();
      expect(signer.getSigner(SID)).toBeNull();
      await vault.unlock(PW);
      expect(rememberedFingerprint(ZPUB)).toBe(FP);
      expect(signer.getSigner(SID)).toBe("coldcard");
    });

    it("interrupted pass: commit succeeds, the clear-key deletion throws; the next unlock finishes, every record sealed once and openable", async () => {
      await seedClear();
      const remove = storage.removeItem.bind(storage);
      let thrown = 0;
      const spy = vi.spyOn(storage, "removeItem").mockImplementation((k) => {
        if (thrown === 0 && (k.startsWith("ami-fingerprint-") || k.startsWith("ami-signer-"))) { thrown++; throw new Error("storage error"); }
        remove(k);
      });
      expect(await enableLock(PW)).toBe(true);
      spy.mockRestore();
      expect(thrown).toBe(1);
      // The vault holds everything already; clear copies are left until the next unlock
      expect(bookmarkStore.getSnapshot()[0]).not.toHaveProperty("label");
      expect(vaultEntry(placeholderFor(ZPUB))).toMatchObject({ label: "Savings", fingerprint: FP, signer: "coldcard" });
      expect(saved.sealClearSnapshots).not.toHaveBeenCalled();
      expect(sealPassPending()).toBe(true);
      lockNow();
      await unlock(PW);
      expect(sealPassPending()).toBe(false);
      expect(await leaks()).toEqual([]);
      expect(vaultEntry(placeholderFor(ZPUB))).toEqual({ input: ZPUB, label: "Savings", scriptType: "p2wpkh", network: "mainnet", fingerprint: FP, signer: "coldcard" });
      // Sealed once: it opens to the snapshot itself, not to another sealed record
      expect(await saved.loadSnapshot(SNAP_KEY, ZPUB, snapshotDek())).toMatchObject({ v: saved.SNAPSHOT_VERSION, infos: [{ derived: { address: ADDRESS } }] });
      expect(await disableLock(PW)).toBe(true);
      expect(await saved.loadSnapshot(SNAP_KEY, ZPUB)).toMatchObject({ infos: [{ derived: { address: ADDRESS } }] });
      expect(bookmarkStore.getSnapshot()[0]).toMatchObject({ input: ZPUB, label: "Savings", fingerprint: FP });
    });
  });

  describe("races (compare-and-swap)", () => {
    const B = "xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj";
    const allResolve = () => bookmarkStore.getSnapshot().every((b) => !b.locked || resolveBookmarkInput(b) !== null);

    it("two interleaved saves both land, each with its key", async () => {
      await enableLock(PW);
      const [r1, r2] = await Promise.all([saveWalletBookmark(wallet()), saveWalletBookmark(wallet(B))]);
      expect([r1, r2]).toEqual(["ok", "ok"]);
      expect(bookmarkStore.getSnapshot().map((b) => resolveBookmarkInput(b)).sort()).toEqual([B, ZPUB].sort());
      expect(JSON.stringify(localStorage)).not.toContain(B);
    });

    it("turning off while a save lands keeps both keys", async () => {
      bookmarkStore.set([wallet()]);
      await enableLock(PW);
      const off = disableLock(PW); // PBKDF2 runs while the save re-seals with the key
      expect(await saveWalletBookmark(wallet(B))).toBe("ok");
      expect(await off).toBe(true);
      expect(localStorage.getItem(VAULT_KEY)).toBeNull();
      expect(bookmarkStore.getSnapshot().map((b) => b.input).sort()).toEqual([B, ZPUB].sort());
    });

    it("an unlock racing a save opens the newer vault and loses nothing", async () => {
      bookmarkStore.set([wallet()]);
      await enableLock(PW);
      const u = unlock(PW); // still unlocked from enable: the save below lands while unlock derives
      expect(await saveWalletBookmark(wallet(B))).toBe("ok");
      await u;
      expect(isUnlocked()).toBe(true);
      expect(bookmarkStore.getSnapshot()).toHaveLength(2);
      expect(allResolve()).toBe(true);
    });

    it("two enables at once: one wins, the other changes nothing", async () => {
      bookmarkStore.set([wallet()]);
      const results = await Promise.all([enableLock(PW), enableLock("another password")]);
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(allResolve()).toBe(true);
    });

    it("never stores a locked bookmark without its key", async () => {
      await enableLock(PW);
      const before = JSON.stringify(localStorage);
      bookmarkStore.set([{ ...wallet(placeholderFor(B)), locked: true }]); // orphan (tampered)
      expect(await saveWalletBookmark(wallet())).toBe("failed");
      expect(localStorage.getItem(VAULT_KEY)).toBe(JSON.parse(before)[VAULT_KEY]);
      expect(await disableLock(PW)).toBe(false);
      expect(localStorage.getItem(VAULT_KEY)).not.toBeNull();
    });
  });

  describe("passkey wraps", () => {
    const stored = () => JSON.parse(localStorage.getItem(VAULT_KEY)!) as VaultV2;
    beforeEach(() => {
      prompt.during = null;
      vi.mocked(signalUnknownPasskey).mockClear();
    });

    it("passkeys() lists the stored passkeys while locked", async () => {
      await enableLock(PW);
      expect(await addPasskey(PW, "Laptop")).toBe("ok");
      lockNow();
      expect(passkeys()).toMatchObject([{ label: "Laptop", createdAt: 1 }]);
    });

    it("remove signals the credential as unused", async () => {
      await enableLock(PW);
      expect(await addPasskey(PW, "A")).toBe("ok");
      const [a] = passkeys();
      expect(signalUnknownPasskey).not.toHaveBeenCalled();
      expect(await removePasskey(a!.credId)).toBe("ok");
      expect(signalUnknownPasskey).toHaveBeenCalledWith(a!.credId);
    });

    it("turning the lock off, Forgot password and undoing an adoption signal every passkey as unknown", async () => {
      await enableLock(PW);
      expect(await addPasskey(PW, "A")).toBe("ok");
      let [a] = passkeys();
      expect(await disableLock(PW)).toBe(true);
      expect(signalUnknownPasskey).toHaveBeenCalledWith(a!.credId);

      vi.mocked(signalUnknownPasskey).mockClear();
      await enableLock(PW);
      expect(await addPasskey(PW, "B")).toBe("ok");
      [a] = passkeys();
      await forgetLockedWallets();
      expect(signalUnknownPasskey).toHaveBeenCalledWith(a!.credId);

      vi.mocked(signalUnknownPasskey).mockClear();
      await enableLock(PW);
      expect(await addPasskey(PW, "C")).toBe("ok");
      [a] = passkeys();
      await undoAdoption(vaultStore.getSnapshot()!);
      expect(signalUnknownPasskey).toHaveBeenCalledWith(a!.credId);
    });

    it("Lock now during the passkey prompt stores no wrap and signals the new credential", async () => {
      await enableLock(PW);
      const before = localStorage.getItem(VAULT_KEY);
      prompt.during = lockNow;
      expect(await addPasskey(PW, "A")).toBe("locked");
      expect(localStorage.getItem(VAULT_KEY)).toBe(before);
      expect(signalUnknownPasskey).toHaveBeenCalledTimes(1);
      expect(vi.mocked(signalUnknownPasskey).mock.calls[0]![0]).toMatch(/^cred-/);
    });

    it("unlock by passkey finishes a pending sealing pass", async () => {
      bookmarkStore.set([wallet()]);
      await enableLock(PW);
      expect(await addPasskey(PW, "A")).toBe("ok");
      lockNow();
      storage.setItem("ami-wallet-lock-pass", "1");
      vi.mocked(saved.sealClearSnapshots).mockClear();
      await unlockWithPasskey();
      expect(saved.sealClearSnapshots).toHaveBeenCalled();
      expect(sealPassPending()).toBe(false);
    });

    it("unwrapPasswordWrap: a malformed wrap is DamagedVaultError, a wrong password WrongPasswordError", async () => {
      await enableLock(PW);
      const v = stored();
      await expect(unwrapPasswordWrap(v, "wrong password")).rejects.toBeInstanceOf(WrongPasswordError);
      const bad = { ...v, wraps: v.wraps.map((w) => ({ ...w, iv: btoa("short") })) };
      await expect(unwrapPasswordWrap(bad, PW)).rejects.toBeInstanceOf(DamagedVaultError);
      const { raw } = await unwrapPasswordWrap(v, PW);
      expect(raw).toHaveLength(32);
      raw.fill(0);
    });

    it("add then unlock by passkey opens the same entries", async () => {
      bookmarkStore.set([wallet(), tx]);
      await enableLock(PW);
      expect(await addPasskey(PW, "Laptop")).toBe("ok");
      expect(passkeys()).toEqual([{ credId: expect.stringMatching(/^cred-/), label: "Laptop", createdAt: 1 }]);
      // The stored vault still passes the validator (reloaded as a fresh tab would)
      expect(isStoredVault(stored())).toBe(true);
      expect(parseVault(localStorage.getItem(VAULT_KEY)!)).not.toBeNull();
      expect(isUnlocked()).toBe(true); // the write keeps this tab unlocked
      lockNow();
      await unlockWithPasskey();
      expect(isUnlocked()).toBe(true);
      expect(vaultEntry(placeholderFor(ZPUB))).toMatchObject({ input: ZPUB, label: "Savings" });
    });

    it("unlock by passkey without a passkey wrap throws PasskeyError", async () => {
      await enableLock(PW);
      lockNow();
      await expect(unlockWithPasskey()).rejects.toMatchObject({ name: "PasskeyError" });
      expect(isUnlocked()).toBe(false);
    });

    it("remove deletes the wrap; the password still unlocks", async () => {
      bookmarkStore.set([wallet()]);
      await enableLock(PW);
      expect(await addPasskey(PW, "A")).toBe("ok");
      expect(await addPasskey(PW, "B")).toBe("ok");
      const [a, b] = passkeys();
      expect(await removePasskey(b!.credId)).toBe("ok");
      expect(passkeys().map((p) => p.credId)).toEqual([a!.credId]);
      expect(stored().wraps.filter((w) => w.kind === "password")).toHaveLength(1);
      expect(isStoredVault(stored())).toBe(true);
      expect(await removePasskey("no-such-cred")).toBe("failed");
      lockNow();
      await unlock(PW);
      expect(resolveBookmarkInput(bookmarkStore.getSnapshot()[0]!)).toBe(ZPUB);
    });

    it("adding keeps the legacy wrap", async () => {
      localStorage.setItem(VAULT_KEY, JSON.stringify(v1Fixture));
      bookmarkStore.set([{ ...wallet(placeholderFor(ZPUB)), locked: true }]);
      await unlock(PW); // migrates: the password wrap is legacy
      const pw = stored().wraps[0];
      expect(pw).toMatchObject({ kind: "password", legacy: true });
      expect(await addPasskey(PW, "Phone")).toBe("ok");
      expect(stored().wraps[0]).toEqual(pw);
      expect(await removePasskey(passkeys()[0]!.credId)).toBe("ok");
      expect(stored().wraps).toEqual([pw]);
    });

    it("a wrong password refuses to add", async () => {
      await enableLock(PW);
      const before = localStorage.getItem(VAULT_KEY);
      await expect(addPasskey("wrong password", "X")).rejects.toBeInstanceOf(WrongPasswordError);
      expect(localStorage.getItem(VAULT_KEY)).toBe(before);
      lockNow();
      expect(await addPasskey(PW, "X")).toBe("locked");
      expect(localStorage.getItem(VAULT_KEY)).toBe(before);
    });

    it("the body ciphertext is unchanged by add and remove", async () => {
      bookmarkStore.set([wallet()]);
      await enableLock(PW);
      const { body, kid } = stored();
      const pending = sealPassPending();
      expect(await addPasskey(PW, "A")).toBe("ok");
      expect(stored()).toMatchObject({ body, kid });
      expect(await removePasskey(passkeys()[0]!.credId)).toBe("ok");
      expect(stored()).toMatchObject({ body, kid });
      expect(sealPassPending()).toBe(pending);
    });
  });
});
