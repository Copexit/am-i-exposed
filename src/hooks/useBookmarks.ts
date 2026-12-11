"use client";

import { useSyncExternalStore, useCallback, useEffect } from "react";
import { createLocalStorageStore } from "./createLocalStorageStore";
import { isLocalPayloadPrefix } from "@/lib/analysis/detect-input";
import { savedGraphStore } from "./useSavedGraphs";
import { validateSavedGraph } from "@/lib/graph/saved-graph-types";
import type { SavedGraph } from "@/lib/graph/saved-graph-types";
import { parseXpub } from "@/lib/bitcoin/descriptor";
import { downloadJson } from "@/lib/download";
import { isLockOn, isPlaceholder, placeholderFor } from "@/lib/backup/wallet-vault";
import { forgetFingerprint, storedFingerprint } from "@/lib/wallet/fingerprint-memory";

export interface Bookmark {
  /** txid, address, or (type "wallet") the raw xpub/descriptor, stored only after an explicit opt-in */
  input: string;
  type: "txid" | "address" | "wallet";
  grade: string;
  score: number;
  /** User label (a wallet bookmark's name) */
  label?: string;
  savedAt: number;
  /** Wallet only: address type, network (absent on a locked wallet: in its vault entry), and the hashed key of its saved scan */
  scriptType?: string;
  network?: string;
  snapshotKey?: string;
  /** Wallet only: `input` is a placeholder, the key is sealed in the wallet lock's vault */
  locked?: boolean;
  /** Wallet only: master fingerprint entered for a bare xpub (8 lowercase hex), for the PSBT signer */
  fingerprint?: string;
  /** Wallet only: account path confirmed at import for a key without origin, for the PSBT signer */
  accountPath?: string;
}

/** A wallet entry must carry a key that parses (checksum included), or a lock placeholder. */
function isValidWallet(b: Bookmark): boolean {
  if (b.snapshotKey !== undefined && !/^[0-9a-f]{64}$/.test(b.snapshotKey)) return false;
  // A locked entry's script type and network live in the vault
  if (b.locked === true) return isPlaceholder(b.input);
  if (typeof b.scriptType !== "string" || typeof b.network !== "string") return false;
  try {
    parseXpub(b.input);
    return true;
  } catch {
    return false;
  }
}

export function isValidBookmark(b: unknown): b is Bookmark {
  return (
    typeof b === "object" && b !== null &&
    typeof (b as Bookmark).input === "string" &&
    // Truncated PSBT entries saved by older versions (and imports of them) are dropped
    !isLocalPayloadPrefix((b as Bookmark).input) &&
    ((b as Bookmark).type === "txid" || (b as Bookmark).type === "address" ||
      ((b as Bookmark).type === "wallet" && isValidWallet(b as Bookmark))) &&
    typeof (b as Bookmark).grade === "string" &&
    typeof (b as Bookmark).score === "number" &&
    typeof (b as Bookmark).savedAt === "number"
  );
}

export const bookmarkStore = createLocalStorageStore<Bookmark[]>(
  "bookmarks",
  [],
  (raw) => {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isValidBookmark) : [];
  },
);
const store = bookmarkStore;

/** Whether `b` is the bookmark of `input` (a locked wallet matches through its placeholder). */
export function matchesInput(b: Bookmark, input: string): boolean {
  return b.input === input || (b.locked === true && b.input === placeholderFor(input));
}

/**
 * Whether a wallet entry may be merged: locked ones only with their vault
 * (`acceptLocked`), plain keys only while the lock is off (never stored in clear beside it).
 */
const walletAllowed = (b: Bookmark, acceptLocked: boolean, lockOn: boolean) => (b.locked === true ? acceptLocked : !lockOn);

/** Wallet entries an import would skip because of the wallet lock. */
export function walletsSkippedByLock(items: unknown[], includeWallets: boolean, acceptLocked = false, lockOn = isLockOn()): number {
  return includeWallets ? items.filter((b) => isValidBookmark(b) && b.type === "wallet" && !walletAllowed(b, acceptLocked, lockOn)).length : 0;
}

/** Valid wallet entries in a list (they carry raw keys). */
const countWallets = (items: unknown[]) => items.filter((b) => isValidBookmark(b) && b.type === "wallet").length;

/** Wallet bookmarks (raw xpubs) in an import file: the UI asks before importing them. */
export function walletsInImport(json: string): number {
  try {
    const parsed: unknown = JSON.parse(json);
    const items = Array.isArray(parsed) ? parsed : (parsed as { bookmarks?: unknown } | null)?.bookmarks;
    return Array.isArray(items) ? countWallets(items) : 0;
  } catch {
    return 0;
  }
}

/** Merge entries into storage. Returns the count merged, or null when the write failed. */
export function mergeBookmarks(items: unknown[], includeWallets: boolean, acceptLocked = false, lockOn = isLockOn()): number | null {
  // Labels are capped as when typed (40 characters); wallet keys only after a confirmation
  const valid = items.filter(isValidBookmark).filter((b) => b.type !== "wallet" || (includeWallets && walletAllowed(b, acceptLocked, lockOn))).map((b) => (typeof b.label === "string" ? { ...b, label: b.label.slice(0, 40) } : { ...b, label: undefined }));
  if (valid.length === 0) return 0;
  const existing = store.getSnapshot();
  const byInput = new Map(existing.map((b) => [b.input, b]));
  let count = 0;
  for (const entry of valid) {
    const cur = byInput.get(entry.input);
    if (!cur || entry.savedAt > cur.savedAt) {
      byInput.set(entry.input, entry);
      count++;
    }
  }
  const merged = Array.from(byInput.values()).sort((a, b) => b.savedAt - a.savedAt);
  return store.set(merged) ? count : null;
}

/** Merge entries into storage. Returns the count merged, or null when the write failed. */
export function mergeGraphs(items: unknown[]): number | null {
  const valid = items.filter(validateSavedGraph) as SavedGraph[];
  if (valid.length === 0) return 0;
  const existing = savedGraphStore.getSnapshot();
  const byId = new Map(existing.map((g) => [g.id, g]));
  let count = 0;
  for (const entry of valid) {
    const cur = byId.get(entry.id);
    if (!cur || entry.savedAt > cur.savedAt) {
      byId.set(entry.id, entry);
      count++;
    }
  }
  const merged = Array.from(byId.values()).sort((a, b) => b.savedAt - a.savedAt);
  return savedGraphStore.set(merged) ? count : null;
}

/** The master fingerprint on the wallet bookmark of `input`; null when there is no bookmark or none stored. */
export function bookmarkFingerprint(input: string): string | null {
  const fp = store.getSnapshot().find((b) => b.type === "wallet" && matchesInput(b, input))?.fingerprint;
  return typeof fp === "string" && /^[0-9a-f]{8}$/.test(fp) ? fp : null;
}

/**
 * A bare xpub's master fingerprint, remembered per wallet: while the wallet lock is on,
 * in session memory and on the wallet's vault entry (a locked bookmark); else on its
 * wallet bookmark when one exists, otherwise in the hashed fallback entry
 * (src/lib/wallet/fingerprint-memory.ts). `query` is the wallet as scanned.
 */
export function rememberedFingerprint(query: string): string | null {
  return bookmarkFingerprint(query) ?? storedFingerprint(query);
}

/** A removed wallet bookmark takes its remembered fingerprint's fallback entry with it. */
export function forgetWalletFingerprints(removed: readonly Bookmark[]): void {
  for (const b of removed) if (b.type === "wallet") forgetFingerprint(b.input);
}

/** Keeps a master fingerprint on the wallet bookmark of `input`; false when there is no such bookmark. */
export function setBookmarkFingerprint(input: string, fingerprint: string): boolean {
  const existing = store.getSnapshot();
  if (!existing.some((b) => b.type === "wallet" && matchesInput(b, input))) return false;
  return store.set(existing.map((b) => (b.type === "wallet" && matchesInput(b, input) ? { ...b, fingerprint } : b)));
}

/** The account path on the wallet bookmark of `input`; null when there is none. */
export function bookmarkAccountPath(input: string): string | null {
  const p = store.getSnapshot().find((b) => b.type === "wallet" && matchesInput(b, input))?.accountPath;
  return typeof p === "string" ? p : null;
}

/** Keeps an account path on the wallet bookmark of `input`; false when there is no such bookmark. */
export function setBookmarkAccountPath(input: string, accountPath: string): boolean {
  const existing = store.getSnapshot();
  if (!existing.some((b) => b.type === "wallet" && matchesInput(b, input))) return false;
  return store.set(existing.map((b) => (b.type === "wallet" && matchesInput(b, input) ? { ...b, accountPath } : b)));
}

export function useBookmarks() {
  // Remove entries the parser drops (truncated PSBTs saved by older versions) from storage
  useEffect(() => store.persistParsed(), []);

  const bookmarks = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getServerSnapshot,
  );

  const isBookmarked = useCallback(
    (input: string) => bookmarks.some((b) => matchesInput(b, input)),
    [bookmarks],
  );

  const addBookmark = useCallback(
    (bookmark: Omit<Bookmark, "savedAt">) => {
      const existing = store.getSnapshot();
      // Remove duplicate if exists
      const filtered = existing.filter((b) => b.input !== bookmark.input);
      const updated = [{ ...bookmark, savedAt: Date.now() }, ...filtered];
      store.set(updated);
    },
    [],
  );

  const removeBookmark = useCallback((input: string) => {
    const existing = store.getSnapshot();
    const updated = existing.filter((b) => !matchesInput(b, input));
    if (store.set(updated)) forgetWalletFingerprints(existing.filter((b) => matchesInput(b, input)));
  }, []);

  const updateLabel = useCallback((input: string, label: string) => {
    const existing = store.getSnapshot();
    const updated = existing.map((b) =>
      b.input === input ? { ...b, label: label || undefined } : b,
    );
    store.set(updated);
  }, []);

  const clearBookmarks = useCallback(() => {
    forgetWalletFingerprints(store.getSnapshot());
    store.remove();
  }, []);

  const removeWalletBookmarks = useCallback(() => {
    const existing = store.getSnapshot();
    if (store.set(existing.filter((b) => b.type !== "wallet"))) forgetWalletFingerprints(existing);
  }, []);

  /**
   * Export workspace (bookmarks + saved graphs) as a single JSON file. Wallet keys only when asked;
   * locked wallets never (without their vault they cannot be opened: the full backup carries both).
   */
  const exportBookmarks = useCallback(({ includeWallets = false }: { includeWallets?: boolean } = {}) => {
    const bookmarkData = store.getSnapshot().filter((b) => b.type !== "wallet" || (includeWallets && !b.locked));
    const graphData = savedGraphStore.getSnapshot();
    const workspace = { version: 1, bookmarks: bookmarkData, graphs: graphData };
    void downloadJson("am-i-exposed-workspace.json", JSON.stringify(workspace, null, 2));
  }, []);

  /**
   * Import workspace. Handles: workspace {bookmarks,graphs}, legacy bookmark array, legacy graph export.
   * Wallet bookmarks are skipped unless `includeWallets` (after the privacy confirmation).
   */
  const importBookmarks = useCallback(
    (json: string, { includeWallets = false }: { includeWallets?: boolean } = {}): { imported: number; error?: string; skippedWallets?: number } => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch {
        return { imported: 0, error: "invalid_json" };
      }

      let importedCount = 0;

      const storageFull = { imported: 0, error: "storage_full" };

      // Format 1: Legacy bookmark array
      if (Array.isArray(parsed)) {
        const count = mergeBookmarks(parsed, includeWallets);
        if (count === null) return storageFull;
        const skippedWallets = walletsSkippedByLock(parsed, includeWallets);
        if (skippedWallets > 0) return { imported: count, skippedWallets };
        if (count === 0) return { imported: 0, error: "no_valid_entries" };
        return { imported: count };
      }

      if (typeof parsed !== "object" || parsed === null) {
        return { imported: 0, error: "invalid_format" };
      }
      const obj = parsed as Record<string, unknown>;

      // Format 2: Workspace { version, bookmarks, graphs }
      let skippedWallets = 0;
      if (Array.isArray(obj.bookmarks)) {
        const count = mergeBookmarks(obj.bookmarks, includeWallets);
        if (count === null) return storageFull;
        importedCount += count;
        skippedWallets = walletsSkippedByLock(obj.bookmarks, includeWallets);
      }
      if (Array.isArray(obj.graphs)) {
        const count = mergeGraphs(obj.graphs);
        if (count === null) return storageFull;
        importedCount += count;
      }

      // Format 3: Legacy graph export { version, graphs } (no bookmarks field)
      if (importedCount === 0 && !Array.isArray(obj.bookmarks) && !Array.isArray(obj.graphs)) {
        return { imported: 0, error: "invalid_format" };
      }

      if (skippedWallets > 0) return { imported: importedCount, skippedWallets };
      if (importedCount === 0) return { imported: 0, error: "no_valid_entries" };
      return { imported: importedCount };
    },
    [],
  );

  return { bookmarks, isBookmarked, addBookmark, removeBookmark, updateLabel, clearBookmarks, removeWalletBookmarks, exportBookmarks, importBookmarks };
}
