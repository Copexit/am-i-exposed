"use client";

/**
 * Wallet key lock, bookmark side: moves wallet bookmark keys into the sealed
 * vault (`ami-wallet-vault`) and back, and holds this tab's unlocked copy.
 *
 * The unlocked state is module memory only: a reload locks again. It holds
 * the vault's non-extractable data key (never the password), so a save re-seals
 * without PBKDF2. A v1 vault migrates to v2 on its first unlock. The state is
 * tied to the stored vault it opened: when another tab rewrites the vault, this
 * tab counts as locked again.
 *
 * Every write is a compare-and-swap: after the (async) seal, the vault and the
 * bookmarks must still be what the write was computed from, else it is redone
 * from the fresh state. No write ever stores a locked bookmark without its key.
 */

import { useSyncExternalStore } from "react";
import { createLocalStorageStore } from "./createLocalStorageStore";
import { bookmarkStore, forgetWalletFingerprints, isValidBookmark, matchesInput, type Bookmark } from "./useBookmarks";
import {
  VAULT_KEY, isLockOn, newVault, openBody, openVault, parseVault, placeholderFor, sealBody,
  type StoredVault, type VaultEntries, type VaultEntry, type VaultV2,
} from "@/lib/backup/wallet-vault";
import type { DataKey } from "@/lib/crypto/envelope";

export const vaultStore = createLocalStorageStore<StoredVault | null>(VAULT_KEY, null, parseVault);

/** `vault` is the v2 vault the next write seals into; `raw` is the stored vault it opened (v1 until a migration lands). */
interface Unlocked { dek: DataKey; vault: VaultV2; entries: VaultEntries; raw: string }
let mem: Unlocked | null = null;
const listeners = new Set<() => void>();
const setMem = (m: Unlocked | null) => { mem = m; listeners.forEach((l) => l()); };
const subscribeMem = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

const rawOf = (v: StoredVault | null) => (v ? JSON.stringify(v) : "");
const vaultRaw = () => rawOf(vaultStore.getSnapshot());
/** The unlocked state, dropped (data key included) once another tab rewrote the vault it opened. */
const current = (): Unlocked | null => {
  if (mem && mem.raw !== vaultRaw()) {
    mem = null;
    // Deferred: current() may run while a component renders
    queueMicrotask(() => listeners.forEach((l) => l()));
  }
  return mem;
};
/** Bumped by Lock now: a write or unlock already running does not unlock again. */
let lockGen = 0;

export const isUnlocked = () => current() !== null;
export const lockNow = () => { lockGen++; setMem(null); };

/** The key to scan for a bookmark, or null while its wallet is locked. Never returns a placeholder. */
export function resolveBookmarkInput(b: Bookmark): string | null {
  return b.locked === true ? resolvePlaceholder(b.input) : b.input;
}

/** The key behind a placeholder (from a `#xpub=` hash), or null while locked or unknown. */
export const resolvePlaceholder = (ph: string): string | null => current()?.entries[ph]?.input ?? null;

/** The vault entry behind a placeholder (key, name, fingerprint, ...), or null while locked or unknown. */
export const vaultEntry = (ph: string): VaultEntry | null => current()?.entries[ph] ?? null;

/** The data key of the unlocked vault, or null while locked or before a v1 vault's migration is stored (never an unstored key). */
export const snapshotDek = (): DataKey | null => {
  const u = current();
  return u && u.raw === rawOf(u.vault) ? u.dek : null;
};

/** The placeholder to show in the URL for `input` when it is a locked bookmark, else null. */
export function lockedPlaceholder(input: string): string | null {
  const ph = placeholderFor(input);
  return bookmarkStore.getSnapshot().some((b) => b.locked === true && b.input === ph) ? ph : null;
}

type Result = "ok" | "conflict" | "failed";
interface Base { vault: string; bookmarks: string; list: Bookmark[] }
const readBase = (): Base => {
  const list = bookmarkStore.getSnapshot();
  return { vault: vaultRaw(), bookmarks: JSON.stringify(list), list };
};

/**
 * Seal `entries` (pruned to the locked bookmarks of `list` plus `keep`) as the
 * vault, then store `list` if it differs: only when nothing changed since `base`.
 */
async function commit(u: Unlocked, entries: VaultEntries, list: Bookmark[], base: Base, keep: VaultEntries = {}): Promise<Result> {
  const used = new Set(list.filter((b) => b.locked === true).map((b) => b.input).concat(Object.keys(keep)));
  const pruned = Object.fromEntries(Object.entries(entries).filter(([ph]) => used.has(ph)));
  // Never a locked bookmark without its key
  if (list.some((b) => b.locked === true && !Object.hasOwn(pruned, b.input))) return "failed";
  const gen = lockGen;
  const vault = await sealBody(u.vault, pruned, u.dek);
  // Synchronous from here: the checks and both writes cannot interleave with another write
  if (vaultRaw() !== base.vault || JSON.stringify(bookmarkStore.getSnapshot()) !== base.bookmarks) return "conflict";
  if (!vaultStore.set(vault)) return "failed";
  // Lock now pressed during the seal: the write lands, the tab stays locked
  if (gen === lockGen) setMem({ dek: u.dek, vault, entries: pruned, raw: rawOf(vault) });
  return JSON.stringify(list) === base.bookmarks || bookmarkStore.set(list) ? "ok" : "failed";
}

/** Plain wallet entries of `list` swapped for placeholders, and their keys. */
function lockWallets(list: Bookmark[]): { list: Bookmark[]; extra: VaultEntries } {
  const extra: VaultEntries = {};
  const byInput = new Map<string, Bookmark>();
  for (const b of list) {
    let e = b;
    if (b.type === "wallet" && b.locked !== true) {
      const ph = placeholderFor(b.input);
      extra[ph] = { input: b.input };
      // No fingerprint is kept beside a locked wallet (session memory only while the lock is on)
      const { fingerprint: _fingerprint, ...rest } = b;
      e = { ...rest, input: ph, locked: true };
    }
    const cur = byInput.get(e.input);
    if (!cur || e.savedAt > cur.savedAt) byInput.set(e.input, e);
  }
  return { list: [...byInput.values()].sort((a, b) => b.savedAt - a.savedAt), extra };
}

const sealInto = (u: Unlocked, list: Bookmark[], base: Base): Promise<Result> => {
  const locked = lockWallets(list);
  return commit(u, { ...u.entries, ...locked.extra }, locked.list, base);
};

/** Run a write against the unlocked state, redone from fresh state when another write landed meanwhile. */
async function withUnlocked(f: (u: Unlocked, base: Base) => Promise<Result>): Promise<"ok" | "locked" | "failed"> {
  for (let i = 0; i < 3; i++) {
    const u = current();
    if (!u) return "locked";
    const r = await f(u, readBase());
    if (r !== "conflict") return r;
  }
  return "failed";
}

/** Turn the lock on: every wallet bookmark's key moves into a new vault. Leaves this tab unlocked. */
export async function enableLock(password: string): Promise<boolean> {
  if (vaultStore.getSnapshot()) return false; // turned on meanwhile (another tab)
  const { vault, dek } = await newVault(password, {});
  for (let i = 0; i < 3; i++) {
    const base = readBase();
    if (base.vault) return false;
    const locked = lockWallets(base.list);
    const r = await commit({ dek, vault, entries: {}, raw: "" }, locked.extra, locked.list, base);
    if (r === "ok") return true;
    if (r === "failed") {
      // Roll back only a vault this call wrote
      if (mem && vaultRaw() === mem.raw) vaultStore.remove();
      setMem(null);
      return false;
    }
  }
  return false;
}

/**
 * Open the vault (throws WrongPasswordError / DamagedVaultError), then store a
 * v1 vault migrated to v2, lock any wallet stored in clear meanwhile and drop
 * keys no bookmark uses. When another tab rewrites the vault first (say it won
 * the migration), the vault it wrote is opened instead; when the write keeps
 * conflicting otherwise, the tab stays unlocked on the vault as found and the
 * next write or unlock migrates it.
 */
export async function unlock(password: string): Promise<void> {
  // Lock now pressed at any point of this unlock (an open, a retry) wins
  const gen = lockGen;
  for (let i = 0; i < 3; i++) {
    const stored = vaultStore.getSnapshot();
    if (!stored) return; // turned off meanwhile
    const { vault, dek, entries } = await openVault(stored, password);
    if (gen !== lockGen) return;
    if (vaultRaw() !== rawOf(stored)) continue; // rewritten while opening: open the new one
    setMem({ dek, vault, entries, raw: rawOf(stored) });
    const r = await withUnlocked((u, base) => {
      const needed = u.raw !== rawOf(u.vault) /* not yet stored as v2 */ ||
        base.list.some((b) => b.type === "wallet" && b.locked !== true) ||
        Object.keys(u.entries).some((ph) => !base.list.some((b) => b.input === ph));
      return needed ? sealInto(u, base.list, base) : Promise.resolve("ok");
    });
    // Rewritten by another tab meanwhile: open what it wrote. Lock now pressed meanwhile wins.
    if (r === "locked" && gen === lockGen && vaultRaw() !== rawOf(stored)) continue;
    return;
  }
  throw new Error("Wallet vault keeps changing");
}

/**
 * Turn the lock off (throws WrongPasswordError): keys go back into the
 * bookmarks first, then the vault is deleted. Refuses (false) when a locked
 * bookmark has no key, so nothing is dropped.
 */
export async function disableLock(password: string): Promise<boolean> {
  for (let i = 0; i < 3; i++) {
    const stored = vaultStore.getSnapshot();
    if (!stored) return true;
    const { entries } = await openVault(stored, password);
    // Synchronous from here
    if (vaultRaw() !== rawOf(stored)) continue;
    const list = bookmarkStore.getSnapshot();
    const byInput = new Map<string, Bookmark>();
    for (const b of list) {
      let e = b;
      if (b.locked === true) {
        const input = entries[b.input]?.input;
        if (input === undefined) return false;
        const { locked: _locked, ...rest } = b;
        e = { ...rest, input };
      }
      const cur = byInput.get(e.input);
      if (!cur || e.savedAt > cur.savedAt) byInput.set(e.input, e);
    }
    if (!bookmarkStore.set([...byInput.values()].sort((a, b) => b.savedAt - a.savedAt))) return false;
    vaultStore.remove();
    setMem(null);
    return true;
  }
  return false;
}

/** "Forgot password": delete the vault and every locked wallet bookmark. */
export function forgetLockedWallets(): void {
  const list = bookmarkStore.getSnapshot();
  forgetWalletFingerprints(list.filter((b) => b.locked === true));
  bookmarkStore.set(list.filter((b) => b.locked !== true));
  vaultStore.remove();
  setMem(null);
}

/**
 * Save a wallet bookmark: in clear while the lock is off, into the vault while
 * it is on and unlocked. Returns "locked" (nothing written) when it needs unlocking first.
 */
export async function saveWalletBookmark(bookmark: Omit<Bookmark, "savedAt">): Promise<"ok" | "locked" | "failed"> {
  const entry = { ...bookmark, savedAt: Date.now() };
  const withEntry = (list: Bookmark[]) => {
    // A re-save keeps the wallet's remembered fingerprint, in clear only (lockWallets drops it when sealing)
    const fingerprint = entry.fingerprint ?? list.find((b) => matchesInput(b, bookmark.input))?.fingerprint;
    return [fingerprint ? { ...entry, fingerprint } : entry, ...list.filter((b) => !matchesInput(b, bookmark.input))];
  };
  if (!isLockOn()) return bookmarkStore.set(withEntry(bookmarkStore.getSnapshot())) ? "ok" : "failed";
  return withUnlocked((u, base) => sealInto(u, withEntry(base.list), base));
}

/**
 * Restore side: what to merge from a backup's bookmarks under the wallet lock.
 * - Lock off: the file's vault is adopted as is (its locked wallets come with it).
 * - Lock on and unlocked here: the file's wallets are sealed into this vault (its
 *   locked ones only when the file's vault is this same lock, or their key is already here).
 * - Lock on and locked: only locked wallets of this very vault are taken.
 * Returns null when storage is full (or the vault kept changing).
 */
export async function prepareWalletImport(items: unknown[], fileVault?: StoredVault): Promise<
  { items: unknown[]; acceptLocked: boolean; lockOn: boolean; dropped: number } | null
> {
  const isLocked = (b: unknown): b is Bookmark => isValidBookmark(b) && b.type === "wallet" && b.locked === true;
  const hasLocked = items.some(isLocked);
  if (!isLockOn()) {
    if (!fileVault || !hasLocked) return { items, acceptLocked: false, lockOn: false, dropped: 0 };
    return vaultStore.set(fileVault) ? { items, acceptLocked: true, lockOn: false, dropped: 0 } : null;
  }
  const same = !!fileVault && rawOf(fileVault) === vaultRaw();
  if (!current()) return { items, acceptLocked: same, lockOn: true, dropped: 0 };

  let out: unknown[] = items;
  let dropped = 0;
  const r = await withUnlocked(async (u, base) => {
    let fileEntries: VaultEntries = {};
    // Only a v2 file under this same data key opens with it; from a v1 file or another lock, locked wallets are skipped
    if (fileVault && hasLocked && !same && fileVault.format === "am-i-exposed-vault") {
      try { fileEntries = await openBody(fileVault, u.dek); } catch { /* another lock: its locked wallets are skipped */ }
    }
    const extra: VaultEntries = {};
    dropped = 0;
    out = items.flatMap((b): unknown[] => {
      if (!isValidBookmark(b) || b.type !== "wallet") return [b];
      if (b.locked === true) {
        const key = fileEntries[b.input] ?? u.entries[b.input];
        if (key === undefined) { dropped++; return []; }
        extra[b.input] = key;
        return [b];
      }
      const ph = placeholderFor(b.input);
      extra[ph] = { input: b.input };
      const { fingerprint: _fingerprint, ...rest } = b;
      return [{ ...rest, input: ph, locked: true }];
    });
    if (Object.keys(extra).length === 0) return "ok";
    return commit(u, { ...u.entries, ...extra }, base.list, base, extra);
  });
  return r === "ok" ? { items: out, acceptLocked: true, lockOn: true, dropped } : null;
}

/** Change a vault entry's fields (never its key); "ok" without a write when there is no such entry. */
export function updateVaultEntry(ph: string, patch: Omit<Partial<VaultEntry>, "input">): Promise<"ok" | "locked" | "failed"> {
  return withUnlocked((u, base) => {
    const e = u.entries[ph];
    return e ? commit(u, { ...u.entries, [ph]: { ...e, ...patch, input: e.input } }, base.list, base) : Promise.resolve("ok");
  });
}

/** Lock status for the UI: on = a vault is stored, unlocked = opened in this tab. */
export function useWalletLock(): { on: boolean; unlocked: boolean } {
  const env = useSyncExternalStore(vaultStore.subscribe, vaultStore.getSnapshot, vaultStore.getServerSnapshot);
  const m = useSyncExternalStore(subscribeMem, () => mem, () => null);
  return { on: env !== null, unlocked: m !== null && m.raw === rawOf(env) };
}
