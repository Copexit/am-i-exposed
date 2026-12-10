// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import "fake-indexeddb/auto";
import { bookmarkStore, mergeBookmarks, type Bookmark } from "@/hooks/useBookmarks";
import { ZPUB } from "@/lib/wallet/__tests__/fake-chain";
import { placeholderFor, VAULT_KEY } from "@/lib/backup/wallet-vault";
import v1Fixture from "@/lib/backup/__tests__/v1-vault.json";
import { walletKey } from "@/lib/wallet/saved-wallets";
import { parseXpub } from "@/lib/bitcoin/descriptor";
import { WrongPasswordError } from "@/lib/crypto/envelope";
import {
  disableLock, enableLock, forgetLockedWallets, isUnlocked, lockNow, resolveBookmarkInput, saveWalletBookmark, snapshotDek, unlock, updateVaultEntry, vaultEntry,
  vaultStore,
} from "../walletVault";
import { buildBackup, restoreBackup } from "../backup";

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
  it("enable: localStorage holds no raw key, only a placeholder distinct from walletKey", async () => {
    bookmarkStore.set([wallet(), tx]);
    expect(await enableLock(PW)).toBe(true);
    expect(JSON.stringify(localStorage)).not.toContain(ZPUB);
    const [w] = bookmarkStore.getSnapshot().filter((b) => b.type === "wallet");
    expect(w).toMatchObject({ input: placeholderFor(ZPUB), locked: true, label: "Savings", scriptType: "p2wpkh" });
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

  it("forgot password removes the vault and only the locked wallets", () => {
    bookmarkStore.set([{ ...wallet(placeholderFor(ZPUB)), locked: true }, tx]);
    localStorage.setItem(VAULT_KEY, JSON.stringify({ format: "am-i-exposed-sealed", v: 1, kdf: "PBKDF2-SHA256", iterations: 600000, salt: "", iv: "", gzip: true, ct: "" }));
    forgetLockedWallets();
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
    expect(r.skippedWallets).toBe(1);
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
      expect(vaultEntry(ph)).toEqual({ input: ZPUB });
      expect(vaultEntry(placeholderFor(DESC))).toBeNull();
      lockNow();
      expect(vaultEntry(ph)).toBeNull();
    });

    it("updateVaultEntry stores a label in the sealed body", async () => {
      bookmarkStore.set([wallet()]);
      await enableLock(PW);
      const ph = placeholderFor(ZPUB);
      expect(await updateVaultEntry(ph, { label: "Cold storage" })).toBe("ok");
      expect(vaultEntry(ph)).toEqual({ input: ZPUB, label: "Cold storage" });
      expect(localStorage.getItem(VAULT_KEY)).not.toContain("Cold storage");
      expect(await updateVaultEntry(placeholderFor(DESC), { label: "x" })).toBe("ok"); // no such entry: nothing to do
      // Sealed, not only in memory: a fresh unlock reads it back
      lockNow();
      expect(await updateVaultEntry(ph, { label: "y" })).toBe("locked");
      await unlock(PW);
      expect(vaultEntry(ph)).toEqual({ input: ZPUB, label: "Cold storage" });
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
});
