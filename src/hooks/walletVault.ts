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
 *
 * With the lock on, nothing about a locked wallet stays in clear: its name,
 * script type, network, fingerprint and signer answer live on its vault entry,
 * its saved scan is sealed with the data key (sealAllClearRecords).
 */

import { useMemo, useSyncExternalStore } from "react";
import { createLocalStorageStore } from "./createLocalStorageStore";
import { bookmarkStore, forgetWalletFingerprints, isValidBookmark, matchesInput, type Bookmark } from "./useBookmarks";
import {
  DamagedVaultError, VAULT_KEY, isLockOn, newVault, openBody, openVault, parseVault, placeholderFor, sealBody, unwrapPasswordWrap,
  type PasskeyWrap, type StoredVault, type VaultEntries, type VaultEntry, type VaultV2,
} from "@/lib/backup/wallet-vault";
import { PasskeyError, createPasskeyWrap, signalUnknownPasskey, unwrapWithPasskey } from "@/lib/crypto/passkey";
import type { DataKey } from "@/lib/crypto/envelope";
import { storage } from "@/lib/platform";
import { parseXpub, type ScriptType } from "@/lib/bitcoin/descriptor";
import { FINGERPRINT_PREFIX, clearFingerprintMemory, fingerprintStorageKey, primeAccountPath, primeFingerprint } from "@/lib/wallet/fingerprint-memory";
import { SIGNER_DEVICES, SIGNER_PREFIX, clearSignerMemory, primeSigner, storeSignerMemory } from "@/lib/payjoin/signer";
import { isFingerprint, walletId, walletKey } from "@/lib/wallet/psbt-builder";
import { forgetSealedSnapshots, openSealedSnapshots, sealClearSnapshots, type RecordImport } from "@/lib/wallet/saved-wallets";

export const vaultStore = createLocalStorageStore<StoredVault | null>(VAULT_KEY, null, parseVault);

/** `vault` is the v2 vault the next write seals into; `raw` is the stored vault it opened (v1 until a migration lands). */
interface Unlocked { dek: DataKey; vault: VaultV2; entries: VaultEntries; raw: string }
let mem: Unlocked | null = null;
const listeners = new Set<() => void>();
const setMem = (m: Unlocked | null) => {
  mem = m;
  if (m) prime(m.entries);
  listeners.forEach((l) => l());
};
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
/** Counts as locked: the vault's fingerprints, paths and signer answers leave memory too. */
export const lockNow = () => { lockGen++; sessionWallets.clear(); clearFingerprintMemory(); clearSignerMemory(); setMem(null); };

/** The vault goes (lock off, Forgot password, adoption undone): its passkeys are signalled as unknown first. */
function removeVault(): void {
  for (const p of passkeys()) void signalUnknownPasskey(p.credId);
  vaultStore.remove();
}

/** The key to scan for a bookmark, or null while its wallet is locked. Never returns a placeholder. */
export function resolveBookmarkInput(b: Bookmark): string | null {
  return b.locked === true ? (current()?.entries[b.input]?.input ?? null) : b.input;
}

/**
 * Wallets scanned in this tab, by placeholder: a `#xpub=` hash holds the
 * placeholder, never the key. Module memory only: a reload or Lock now forgets them.
 */
const sessionWallets = new Map<string, string>();

/** Remembers `input` for this tab and returns the placeholder to put in the URL. A locked bookmark's key stays in the vault only (Lock now must hold). */
export function rememberSessionWallet(input: string): string {
  const ph = placeholderFor(input);
  if (!bookmarkStore.getSnapshot().some((b) => b.locked === true && b.input === ph)) sessionWallets.set(ph, input);
  return ph;
}

/** The key behind a saved wallet's placeholder: the unlocked vault, else a clear wallet bookmark. Null for a wallet only this tab knows. */
export function savedWalletKey(ph: string): string | null {
  return current()?.entries[ph]?.input
    ?? bookmarkStore.getSnapshot().find((b) => b.type === "wallet" && b.locked !== true && placeholderFor(b.input) === ph)?.input
    ?? null;
}

/** The key behind a placeholder (from a `#xpub=` hash): a saved wallet or one scanned in this tab; null while locked or unknown. */
export const resolvePlaceholder = (ph: string): string | null => savedWalletKey(ph) ?? sessionWallets.get(ph) ?? null;

/** The vault entry behind a placeholder (key, name, fingerprint, ...), or null while locked or unknown. */
export const vaultEntry = (ph: string): VaultEntry | null => current()?.entries[ph] ?? null;

/** What the UI may show of a bookmark: a locked one's fields from its vault entry while unlocked, nothing while locked. */
export function walletDisplay(b: Bookmark): { name: string | null; scriptType: string | null; network: string | null } {
  const f = b.locked === true ? current()?.entries[b.input] : b;
  return { name: f?.label || null, scriptType: f?.scriptType ?? null, network: f?.network ?? null };
}

/** The name ("" when unnamed or locked) of the wallet bookmark for `input`, or undefined when it is not bookmarked. */
export function walletBookmarkName(bookmarks: readonly Bookmark[], input: string): string | undefined {
  const b = bookmarks.find((x) => x.type === "wallet" && matchesInput(x, input));
  return b && (walletDisplay(b).name ?? "");
}

/** The data key of the unlocked vault, or null while locked or before a v1 vault's migration is stored (never an unstored key). */
export const snapshotDek = (): DataKey | null => {
  const u = current();
  return u && u.raw === rawOf(u.vault) ? u.dek : null;
};

/** The signer-answer id of an entry's wallet; null without a script type or for a key the PSBT builder does not take. */
function signerIdOf(e: VaultEntry): string | null {
  if (!e.scriptType) return null;
  try {
    return walletId(walletKey(e.input, e.scriptType as ScriptType));
  } catch {
    return null;
  }
}

/** The vault's fingerprints and signer answers into session memory: rememberedFingerprint and getSigner read them as before. */
function prime(entries: VaultEntries): void {
  for (const e of Object.values(entries)) {
    if (e.fingerprint) primeFingerprint(e.input, e.fingerprint);
    if (e.accountPath) primeAccountPath(e.input, e.accountPath);
    const id = e.signer ? signerIdOf(e) : null;
    if (id && e.signer) primeSigner(id, e.signer);
  }
}

const defined = <T extends object>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/** A locked bookmark's clear fields (name, script type, network, fingerprint, account path) moved onto its vault entry. */
function sealFields(b: Bookmark, e: VaultEntry): { b: Bookmark; e: VaultEntry } {
  const { label, scriptType, network, fingerprint, accountPath, ...rest } = b;
  return { b: rest, e: { ...e, ...defined({ label, scriptType, network, fingerprint, accountPath }) } };
}

/** The bookmark of an entry's wallet in clear again (lock off): key and fields back from the entry. */
function openFields(b: Bookmark, e: VaultEntry): Bookmark {
  let scriptType = e.scriptType ?? b.scriptType;
  let network = e.network ?? b.network;
  if (scriptType === undefined || network === undefined) {
    // A plain wallet bookmark needs both: taken from the key itself
    try {
      const p = parseXpub(e.input);
      scriptType ??= p.scriptType;
      network ??= p.network;
    } catch { /* an unparsable key is not a valid plain bookmark either way */ }
  }
  return { ...b, input: e.input, ...defined({ label: e.label ?? b.label, scriptType, network, fingerprint: e.fingerprint ?? b.fingerprint, accountPath: e.accountPath ?? b.accountPath }) };
}

const hasClearFields = (b: Bookmark) =>
  b.locked === true && (b.label !== undefined || b.scriptType !== undefined || b.network !== undefined || b.fingerprint !== undefined || b.accountPath !== undefined);

/** Set while a sealing pass (or a turn-off that opened scans) is unfinished: the next unlock seals again. */
const PASS_KEY = "ami-wallet-lock-pass";
const isClearKey = (k: string) => k.startsWith(FINGERPRINT_PREFIX) || k.startsWith(SIGNER_PREFIX);

/** Records may still be in clear beside the lock: a pass left unfinished, or fingerprint/signer keys in storage. */
export function sealPassPending(): boolean {
  try {
    return storage.getItem(PASS_KEY) !== null || storage.keys().some(isClearKey);
  } catch {
    return false;
  }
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
  return store(u, await sealBody(u.vault, pruned, u.dek), pruned, list, base, gen);
}

/** The compare-and-swap write of a sealed `vault` (whose body holds `entries`) and `list`. Synchronous: the checks and both writes cannot interleave with another write. */
function store(u: Unlocked, vault: VaultV2, entries: VaultEntries, list: Bookmark[], base: Base, gen: number): Result {
  if (vaultRaw() !== base.vault || JSON.stringify(bookmarkStore.getSnapshot()) !== base.bookmarks) return "conflict";
  if (!vaultStore.set(vault)) return "failed";
  // Lock now pressed during the seal: the write lands, the tab stays locked
  if (gen === lockGen) setMem({ dek: u.dek, vault, entries, raw: rawOf(vault) });
  return JSON.stringify(list) === base.bookmarks || bookmarkStore.set(list) ? "ok" : "failed";
}

/** Rewrite the stored v2 vault's wraps (null refuses); body, kid and bookmarks untouched. */
function setWraps(f: (v: VaultV2) => VaultV2["wraps"] | null): Promise<"ok" | "locked" | "failed"> {
  return withUnlocked((u, base) => {
    // A v1 vault not yet stored migrated has no wraps to change
    const wraps = u.raw === rawOf(u.vault) ? f(u.vault) : null;
    return Promise.resolve(wraps ? store(u, { ...u.vault, wraps }, u.entries, base.list, base, lockGen) : "failed");
  });
}

/**
 * Plain wallet entries of `list` swapped for placeholders, their keys added to
 * `entries`; every locked bookmark's clear fields move onto its entry.
 */
function lockWallets(list: Bookmark[], entries: VaultEntries): { list: Bookmark[]; entries: VaultEntries } {
  const out = { ...entries };
  const byInput = new Map<string, Bookmark>();
  for (const b of list) {
    let e = b;
    if (b.type === "wallet") {
      const ph = b.locked === true ? b.input : placeholderFor(b.input);
      const prev = b.locked === true ? out[ph] : { ...out[ph], input: b.input };
      // A locked bookmark without its key stays as it is: commit refuses it
      if (prev) {
        const sealed = sealFields({ ...b, input: ph, locked: true }, prev);
        out[ph] = sealed.e;
        e = sealed.b;
      }
    }
    const cur = byInput.get(e.input);
    if (!cur || e.savedAt > cur.savedAt) byInput.set(e.input, e);
  }
  return { list: [...byInput.values()].sort((a, b) => b.savedAt - a.savedAt), entries: out };
}

const sealInto = (u: Unlocked, list: Bookmark[], base: Base): Promise<Result> => {
  const locked = lockWallets(list, u.entries);
  return commit(u, locked.entries, locked.list, base);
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

/**
 * Seal every record still in clear (idempotent), in this order:
 * 1. entries: each locked bookmark's name, script type and network, each
 *    `ami-fingerprint-<id>` of an entry's placeholder and each `ami-signer-<walletId>`
 *    of an entry's wallet move onto the entry;
 * 2. the vault and the stripped bookmarks are committed (compare-and-swap);
 * 3. the moved clear keys are deleted (the others go to session memory first);
 * 4. clear saved scans are sealed with the data key.
 * A failure at any step leaves every wallet readable (the vault is written before
 * any clear copy goes) and PASS_KEY set, so the next unlock runs the pass again.
 */
export async function sealAllClearRecords(): Promise<"ok" | "locked" | "failed"> {
  try {
    storage.setItem(PASS_KEY, "1");
    let moved = new Set<string>();
    const r = await withUnlocked((u, base) => {
      moved = new Set();
      const { list, entries } = lockWallets(base.list, u.entries);
      for (const [ph, e] of Object.entries(entries)) {
        const fk = fingerprintStorageKey(ph);
        const fp = storage.getItem(fk);
        if (fp !== null) moved.add(fk);
        if (!e.fingerprint && fp && isFingerprint(fp)) entries[ph] = { ...entries[ph]!, fingerprint: fp };
        const id = signerIdOf(e);
        const sk = id === null ? null : SIGNER_PREFIX + id;
        const sv = sk === null ? null : storage.getItem(sk);
        if (sk === null || sv === null) continue;
        moved.add(sk);
        const d = SIGNER_DEVICES.find((x) => x === sv);
        if (!e.signer && d) entries[ph] = { ...entries[ph]!, signer: d };
      }
      return commit(u, entries, list, base);
    });
    if (r !== "ok") return r;
    for (const k of storage.keys().filter(isClearKey)) {
      const v = storage.getItem(k);
      if (v !== null && !moved.has(k)) {
        if (k.startsWith(FINGERPRINT_PREFIX)) {
          if (isFingerprint(v)) primeFingerprint(`wallet-locked:${k.slice(FINGERPRINT_PREFIX.length)}`, v);
        } else {
          const d = SIGNER_DEVICES.find((x) => x === v);
          if (d) primeSigner(k.slice(SIGNER_PREFIX.length), d);
        }
      }
      storage.removeItem(k);
    }
    const dek = snapshotDek();
    if (!dek) return "locked";
    await sealClearSnapshots(dek);
    storage.removeItem(PASS_KEY);
    return "ok";
  } catch {
    return "failed";
  }
}

/**
 * Turn the lock on: every wallet bookmark's key moves into a new vault, then
 * every clear record is sealed. Leaves this tab unlocked. True once the vault is
 * stored (a sealing pass that fails midway is finished by the next unlock).
 */
export async function enableLock(password: string): Promise<boolean> {
  if (vaultStore.getSnapshot()) return false; // turned on meanwhile (another tab)
  const { vault, dek } = await newVault(password, {});
  for (let i = 0; i < 3; i++) {
    const base = readBase();
    if (base.vault) return false;
    const locked = lockWallets(base.list, {});
    const r = await commit({ dek, vault, entries: {}, raw: "" }, locked.entries, locked.list, base);
    if (r === "ok") {
      await sealAllClearRecords();
      return true;
    }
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
 * next write or unlock migrates it. After a migration, or a sealing pass left
 * unfinished, every clear record is sealed (sealAllClearRecords).
 */
export function unlock(password: string): Promise<void> {
  return unlockWith((stored) => openVault(stored, password));
}

/**
 * Unlock with one of the vault's passkeys, then as unlock(). Throws PasskeyError
 * (no passkey wrap, cancelled, no PRF result, bad tag): the caller falls back to
 * the password. A body that does not open under the unwrapped key is DamagedVaultError.
 */
export function unlockWithPasskey(): Promise<void> {
  let dek: DataKey | null = null; // a retry after another tab's rewrite reuses it: no second prompt
  return unlockWith(async (stored) => {
    if (stored.format !== "am-i-exposed-vault") throw new PasskeyError("unavailable");
    if (dek?.kid !== stored.kid) {
      const wraps = stored.wraps.filter((w): w is PasskeyWrap => w.kind === "passkey");
      dek = { key: await unwrapWithPasskey(wraps, stored.kid), kid: stored.kid };
    }
    const entries = await openBody(stored, dek).catch(() => { throw new DamagedVaultError(); });
    return { vault: stored, dek, entries, migrated: false };
  });
}

async function unlockWith(open: (stored: StoredVault) => Promise<{ vault: VaultV2; dek: DataKey; entries: VaultEntries; migrated: boolean }>): Promise<void> {
  // Lock now pressed at any point of this unlock (an open, a retry) wins
  const gen = lockGen;
  for (let i = 0; i < 3; i++) {
    const stored = vaultStore.getSnapshot();
    if (!stored) return; // turned off meanwhile
    const { vault, dek, entries, migrated } = await open(stored);
    if (gen !== lockGen) return;
    if (vaultRaw() !== rawOf(stored)) continue; // rewritten while opening: open the new one
    setMem({ dek, vault, entries, raw: rawOf(stored) });
    const r = await withUnlocked((u, base) => {
      const needed = u.raw !== rawOf(u.vault) /* not yet stored as v2 */ ||
        base.list.some((b) => b.type === "wallet" && b.locked !== true) || base.list.some(hasClearFields) ||
        Object.keys(u.entries).some((ph) => !base.list.some((b) => b.input === ph));
      return needed ? sealInto(u, base.list, base) : Promise.resolve("ok");
    });
    // Rewritten by another tab meanwhile: open what it wrote. Lock now pressed meanwhile wins.
    if (r === "locked" && gen === lockGen && vaultRaw() !== rawOf(stored)) continue;
    if (r === "ok" && (migrated || sealPassPending())) await sealAllClearRecords();
    return;
  }
  throw new Error("Wallet vault keeps changing");
}

/**
 * Turn the lock off (throws WrongPasswordError): sealed saved scans are opened
 * first, then keys, names, script types, networks and fingerprints go back into
 * the bookmarks and signer answers back to storage, then the vault is deleted.
 * Refuses (false) when a locked bookmark has no key or the scans cannot be
 * opened, so nothing is dropped; scans already opened are sealed again then.
 */
export async function disableLock(password: string): Promise<boolean> {
  let opened: DataKey | null = null;
  const hadPass = storage.getItem(PASS_KEY) !== null;
  // The lock stays on: nothing opened stays in clear (else PASS_KEY stays and the next unlock seals)
  const refuse = async () => {
    if (!opened) return false;
    try {
      await sealClearSnapshots(opened);
      if (!hadPass) storage.removeItem(PASS_KEY);
    } catch { /* PASS_KEY stays set */ }
    return false;
  };
  for (let i = 0; i < 3; i++) {
    try {
      const stored = vaultStore.getSnapshot();
      if (!stored) return true;
      const { entries, dek, migrated } = await openVault(stored, password);
      if (vaultRaw() !== rawOf(stored)) continue; // rewritten while opening: open the new one
      if (bookmarkStore.getSnapshot().some((b) => b.locked === true && entries[b.input] === undefined)) return await refuse();
      // A v1 vault's fresh data key sealed nothing
      if (!migrated) {
        // Set before any scan is opened: a tab closed before the vault goes is sealed again at the next unlock
        storage.setItem(PASS_KEY, "1");
        opened = dek;
        await openSealedSnapshots(dek);
      }
      // Synchronous from here
      if (vaultRaw() !== rawOf(stored)) continue;
      const list = bookmarkStore.getSnapshot();
      const byInput = new Map<string, Bookmark>();
      for (const b of list) {
        let e = b;
        if (b.locked === true) {
          const entry = entries[b.input];
          if (entry === undefined) return await refuse();
          const { locked: _locked, ...rest } = b;
          e = openFields(rest, entry);
          const id = entry.signer ? signerIdOf(entry) : null;
          if (id && entry.signer) primeSigner(id, entry.signer);
        }
        const cur = byInput.get(e.input);
        if (!cur || e.savedAt > cur.savedAt) byInput.set(e.input, e);
      }
      if (!bookmarkStore.set([...byInput.values()].sort((a, b) => b.savedAt - a.savedAt))) return await refuse();
      removeVault();
      setMem(null);
      // The lock is off now: every signer answer in memory (vault entries, bare xpubs) is stored
      storeSignerMemory();
      storage.removeItem(PASS_KEY);
      // A sealed save that took the data key before the vault went may have landed after the first
      // pass: opened here. None lands after this one (saveSnapshot refuses a sealed write once the
      // lock is off). Narrow window left: this pass failing (or the tab closing during it) leaves such
      // a record sealed under a key that is gone; that wallet then rescans (its BIP329 labels are lost).
      if (!migrated) await openSealedSnapshots(dek).catch(() => 0);
      return true;
    } catch (e) {
      // A throw after scans were opened (a retry's WrongPassword or DamagedVault included): sealed again
      await refuse();
      throw e;
    }
  }
  return refuse();
}

/** "Forgot password": delete the vault, every locked wallet bookmark and every sealed saved scan. */
export async function forgetLockedWallets(): Promise<void> {
  const list = bookmarkStore.getSnapshot();
  forgetWalletFingerprints(list.filter((b) => b.locked === true));
  bookmarkStore.set(list.filter((b) => b.locked !== true));
  removeVault();
  clearFingerprintMemory();
  clearSignerMemory();
  setMem(null);
  storage.removeItem(PASS_KEY);
  await forgetSealedSnapshots().catch(() => {});
}

/**
 * Save a wallet bookmark: in clear while the lock is off, into the vault while
 * it is on and unlocked. Returns "locked" (nothing written) when it needs unlocking first.
 */
export async function saveWalletBookmark(bookmark: Omit<Bookmark, "savedAt">): Promise<"ok" | "locked" | "failed"> {
  const entry = { ...bookmark, savedAt: Date.now() };
  const withEntry = (list: Bookmark[]) => {
    // A re-save keeps the wallet's remembered fingerprint and path (lockWallets moves them onto the vault entry when sealing)
    const old = list.find((b) => matchesInput(b, bookmark.input));
    const kept = defined({ fingerprint: entry.fingerprint ?? old?.fingerprint, accountPath: entry.accountPath ?? old?.accountPath });
    return [{ ...entry, ...kept }, ...list.filter((b) => !matchesInput(b, bookmark.input))];
  };
  if (!isLockOn()) return bookmarkStore.set(withEntry(bookmarkStore.getSnapshot())) ? "ok" : "failed";
  return withUnlocked((u, base) => sealInto(u, withEntry(base.list), base));
}

/**
 * A backup's vault opened here, by decrypting (its kid is never the test): with
 * this device's data key first (the same lock, a password changed since
 * included), else with the backup's password (v2: its wrap gives the backup's
 * data key; v1: opened by password). Returns its entries and the keys its
 * sealed records may be under; null when it does not open.
 */
async function openFileVault(dek: DataKey, v: StoredVault, password?: string): Promise<{ entries: VaultEntries; keys: CryptoKey[] } | null> {
  if (v.format === "am-i-exposed-vault") {
    try {
      return { entries: await openBody(v, { key: dek.key, kid: v.kid }), keys: [dek.key] };
    } catch { /* another data key */ }
  }
  if (!password) return null;
  try {
    const o = await openVault(v, password);
    // A v1 vault sealed no records: the fresh data key of its migration opens nothing
    return { entries: o.entries, keys: o.migrated ? [dek.key] : [dek.key, o.dek.key] };
  } catch {
    return null; // wrong password or damaged: its locked wallets and sealed scans are skipped
  }
}

/** The restore dialog asks for the backup's lock password: unlocked here, and the file's vault does not open with this data key. */
export async function backupNeedsPassword(fileVault?: StoredVault): Promise<boolean> {
  const u = current();
  return !!fileVault && !!u && (await openFileVault(u.dek, fileVault)) === null;
}

/**
 * Restore side: what to merge from a backup's bookmarks under the wallet lock,
 * and how its saved scans are stored (`records`, for importSavedWallets).
 * - Lock off: the file's vault is adopted as is, with its locked wallets and
 *   sealed scans (its clear scans are skipped: the lock is on from then on).
 * - Lock on and unlocked here: the file's wallets and scans are sealed into this
 *   vault; its locked ones and sealed scans only when its vault opens here
 *   (openFileVault), else they are skipped and counted (`dropped`).
 * - Lock on and locked: only locked wallets and sealed scans of this very vault
 *   (stored vault equal) are taken; nothing is written in clear.
 * Returns null when storage is full (or the vault kept changing).
 */
export async function prepareWalletImport(items: unknown[], fileVault?: StoredVault, backupPassword?: string): Promise<
  { items: unknown[]; acceptLocked: boolean; lockOn: boolean; adopted: boolean; dropped: number; records: RecordImport } | null
> {
  const isLocked = (b: unknown): b is Bookmark => isValidBookmark(b) && b.type === "wallet" && b.locked === true;
  const hasLocked = items.some(isLocked);
  const none: RecordImport = { open: [], seal: null, keepSealed: false, clear: false };
  if (!isLockOn()) {
    if (!fileVault || !hasLocked) return { items, acceptLocked: false, lockOn: false, adopted: false, dropped: 0, records: { ...none, clear: true } };
    if (!vaultStore.set(fileVault)) return null;
    // This browser's own wallets and scans still in clear are sealed at the first unlock
    try { storage.setItem(PASS_KEY, "1"); } catch { /* unlock still locks the plain bookmarks */ }
    return { items, acceptLocked: true, lockOn: false, adopted: true, dropped: 0, records: { ...none, keepSealed: true } };
  }
  const same = !!fileVault && rawOf(fileVault) === vaultRaw();
  const start = current();
  if (!start) return { items, acceptLocked: same, lockOn: true, adopted: false, dropped: 0, records: { ...none, keepSealed: same } };

  const file = fileVault ? await openFileVault(start.dek, fileVault, backupPassword) : null;
  const fileEntries = file?.entries ?? {};
  let out: unknown[] = items;
  let dropped = 0;
  const r = await withUnlocked(async (u, base) => {
    const extra: VaultEntries = {};
    dropped = 0;
    out = items.flatMap((b): unknown[] => {
      if (!isValidBookmark(b) || b.type !== "wallet") return [b];
      if (b.locked === true) {
        const key = fileEntries[b.input] ?? u.entries[b.input];
        if (key === undefined) { dropped++; return []; }
        const sealed = sealFields(b, key);
        extra[b.input] = sealed.e;
        return [sealed.b];
      }
      const ph = placeholderFor(b.input);
      const sealed = sealFields({ ...b, input: ph, locked: true }, { ...u.entries[ph], input: b.input });
      extra[ph] = sealed.e;
      return [sealed.b];
    });
    if (Object.keys(extra).length === 0) return "ok";
    return commit(u, { ...u.entries, ...extra }, base.list, base, extra);
  });
  if (r !== "ok") return null;
  // No stored data key (a v1 vault not yet migrated): scans are skipped, never written in clear
  const dek = snapshotDek();
  const records = dek ? { ...none, open: file?.keys ?? [start.dek.key], seal: dek } : none;
  return { items: out, acceptLocked: true, lockOn: true, adopted: false, dropped, records };
}

/**
 * A restore that adopted `vault` (prepareWalletImport, lock off) failed before its
 * bookmarks were stored: the lock is off again, as before, and the sealed scans
 * stored with it go (the lock was off: no other sealed scan opens here either).
 */
export async function undoAdoption(vault: StoredVault): Promise<void> {
  if (vaultRaw() !== rawOf(vault)) return; // changed since (another tab): left as is
  removeVault();
  setMem(null);
  try { storage.removeItem(PASS_KEY); } catch { /* nothing to seal without a vault */ }
  await forgetSealedSnapshots().catch(() => {});
}

/** Change a vault entry's fields (never its key); "ok" without a write when there is no such entry. */
export function updateVaultEntry(ph: string, patch: Omit<Partial<VaultEntry>, "input">): Promise<"ok" | "locked" | "failed"> {
  return withUnlocked((u, base) => {
    const e = u.entries[ph];
    return e ? commit(u, { ...u.entries, [ph]: { ...e, ...patch, input: e.input } }, base.list, base) : Promise.resolve("ok");
  });
}

/** The stored vault's passkeys (readable while locked: the unlock prompt offers them). */
export function passkeys(v: StoredVault | null = vaultStore.getSnapshot()): { credId: string; label: string; createdAt: number }[] {
  if (v?.format !== "am-i-exposed-vault") return [];
  return v.wraps.flatMap((w) => (w.kind === "passkey" ? [{ credId: w.credId, label: w.label, createdAt: w.createdAt }] : []));
}

/**
 * Add a passkey wrap of the data key (unlocked tab only). The password decrypts the
 * raw data key once (throws WrongPasswordError, nothing written); it is zero-filled
 * once wrapped. "no-prf": the passkey's password manager lacks PRF, no wrap stored.
 */
export async function addPasskey(password: string, label: string): Promise<"ok" | "no-prf" | "locked" | "failed"> {
  const u = current();
  if (!u) return "locked";
  if (u.raw !== rawOf(u.vault)) return "failed"; // v1 not yet stored migrated
  const { kid } = u.vault;
  const { raw } = await unwrapPasswordWrap(u.vault, password);
  let wrap: PasskeyWrap;
  try {
    wrap = await createPasskeyWrap(raw, kid, label);
  } catch (e) {
    return e instanceof PasskeyError && e.code === "no-prf" ? "no-prf" : "failed";
  } finally {
    raw.fill(0);
  }
  const r = await setWraps((v) => (v.kid === kid ? [...v.wraps, wrap] : null));
  // Not stored (Lock now, the vault changed): the new credential is useless
  if (r !== "ok") await signalUnknownPasskey(wrap.credId);
  return r;
}

/** Remove one passkey's wrap (unlocked tab only), then signal the credential as unused; the password wrap always stays. "failed" when locked or no such passkey. */
export async function removePasskey(credId: string): Promise<"ok" | "failed"> {
  const r = await setWraps((v) => {
    const wraps = v.wraps.filter((w) => w.kind !== "passkey" || w.credId !== credId);
    return wraps.length < v.wraps.length ? wraps : null;
  });
  if (r !== "ok") return "failed";
  await signalUnknownPasskey(credId);
  return "ok";
}

/** passkeys() for React: a new list only when the stored vault changes. */
export function usePasskeys(): ReturnType<typeof passkeys> {
  const v = useSyncExternalStore(vaultStore.subscribe, vaultStore.getSnapshot, vaultStore.getServerSnapshot);
  return useMemo(() => passkeys(v), [v]);
}

/** Lock status for the UI: on = a vault is stored, unlocked = opened in this tab. */
export function useWalletLock(): { on: boolean; unlocked: boolean } {
  const env = useSyncExternalStore(vaultStore.subscribe, vaultStore.getSnapshot, vaultStore.getServerSnapshot);
  const m = useSyncExternalStore(subscribeMem, () => mem, () => null);
  return { on: env !== null, unlocked: m !== null && m.raw === rawOf(env) };
}
