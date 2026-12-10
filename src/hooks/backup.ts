"use client";

/**
 * Full backup: bookmarks, saved graphs and, when asked, saved wallet scans
 * and settings, as one version 2 file (sealed with a password by default).
 * Version 1 workspace files and older formats still import through
 * useBookmarks().importBookmarks.
 */

import { bookmarkStore, mergeBookmarks, mergeGraphs, walletsSkippedByLock, type Bookmark } from "./useBookmarks";
import { prepareWalletImport, undoAdoption, vaultStore } from "./walletVault";
import { savedGraphStore } from "./useSavedGraphs";
import { validateSavedGraph, type SavedGraph } from "@/lib/graph/saved-graph-types";
import { exportSavedWallets, importSavedWallets, SavedWalletError, type SavedWalletEntry } from "@/lib/wallet/saved-wallets";
import { sanitizeAnalysisSettings, saveAnalysisSettings } from "@/lib/analysis/settings";
import { normalizeBackendUrl } from "@/lib/api/normalize-api-url";
import { isStoredVault, type StoredVault } from "@/lib/backup/wallet-vault";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

/**
 * localStorage keys carried in a backup. "Also restore settings" restores all
 * but the custom API URL, which has its own opt-in (it decides where every
 * lookup is sent).
 */
export const SETTINGS_KEYS = ["analysis-settings", "ami-theme", "ami-language", "ami-network", "ami-custom-api-url"] as const;

export interface BackupPayload {
  version: 2;
  createdAt: number;
  bookmarks: Bookmark[];
  graphs: SavedGraph[];
  savedWallets?: SavedWalletEntry[];
  settings?: Record<string, string>;
  /** The wallet key lock's vault, carried as is (it is already sealed). */
  walletVault?: StoredVault;
}

export interface BackupOptions {
  includeWallets: boolean;
  includeSavedWallets: boolean;
  includeSettings: boolean;
  /** Restore only: write the file's custom API URL (never part of includeSettings) */
  includeCustomApi?: boolean;
}

const CUSTOM_API_KEY = "ami-custom-api-url";

/** The file's custom API URL, validated as the settings input does, or null. */
export function backupCustomApi(p: BackupPayload): string | null {
  const v = p.settings?.[CUSTOM_API_KEY];
  return v ? normalizeBackendUrl(v) : null;
}

export async function buildBackup(opts: BackupOptions): Promise<BackupPayload> {
  const payload: BackupPayload = {
    version: 2,
    createdAt: Date.now(),
    bookmarks: bookmarkStore.getSnapshot().filter((b) => opts.includeWallets || b.type !== "wallet"),
    graphs: savedGraphStore.getSnapshot(),
  };
  const vault = vaultStore.getSnapshot();
  if (opts.includeWallets && vault) payload.walletVault = vault;
  if (opts.includeSavedWallets) {
    const saved = await exportSavedWallets();
    if (saved.length > 0) payload.savedWallets = saved;
  }
  if (opts.includeSettings) {
    const settings: Record<string, string> = {};
    for (const k of SETTINGS_KEYS) {
      try {
        const v = localStorage.getItem(k);
        if (v !== null) settings[k] = v;
      } catch { /* private browsing */ }
    }
    payload.settings = settings;
  }
  return payload;
}

/** A version 2 backup, or null for anything else (v1 and legacy files go to importBookmarks). */
export function parseBackup(x: unknown): BackupPayload | null {
  if (typeof x !== "object" || x === null) return null;
  const o = x as Record<string, unknown>;
  if (o.version !== 2 || !Array.isArray(o.bookmarks) || !Array.isArray(o.graphs)) return null;
  const payload: BackupPayload = {
    version: 2,
    createdAt: typeof o.createdAt === "number" ? o.createdAt : 0,
    bookmarks: o.bookmarks as Bookmark[],
    graphs: o.graphs as SavedGraph[],
  };
  if (Array.isArray(o.savedWallets)) payload.savedWallets = o.savedWallets as SavedWalletEntry[];
  if (typeof o.settings === "object" && o.settings !== null && !Array.isArray(o.settings)) {
    payload.settings = Object.fromEntries(
      Object.entries(o.settings).filter((e): e is [string, string] => (SETTINGS_KEYS as readonly string[]).includes(e[0]) && typeof e[1] === "string"),
    );
  }
  if (isStoredVault(o.walletVault)) payload.walletVault = o.walletVault;
  return payload;
}

/** What a backup holds, for the summary shown before anything is written. */
export function summarizeBackup(p: BackupPayload) {
  const wallets = p.bookmarks.filter((b) => (b as Partial<Bookmark> | null)?.type === "wallet").length;
  return {
    bookmarks: p.bookmarks.length - wallets,
    wallets,
    graphs: p.graphs.filter(validateSavedGraph).length,
    savedWallets: p.savedWallets?.length ?? 0,
    settings: Object.keys(p.settings ?? {}).filter((k) => k !== CUSTOM_API_KEY).length,
    customApiHost: ((u) => (u ? new URL(u).host : null))(backupCustomApi(p)),
  };
}

export interface RestoreResult {
  bookmarks: number;
  graphs: number;
  savedWallets: number;
  settings: number;
  /** Wallet bookmarks left out because of the wallet lock (see walletsSkippedByLock) */
  skippedWallets: number;
  /** Locked wallets and saved scans the wallet lock left out (their vault did not open here, or this lock is locked): they rescan when connected again */
  skippedLocked: number;
  /**
   * Saved scans the wallet lock kept out, not counted above: "lockRestored" (clear scans,
   * the lock restored with this file keeps none in clear), "lockMissing" (sealed scans whose
   * lock was not restored), "locked" (this lock is locked: unlock and restore again)
   */
  skippedScans: number;
  skippedScansReason?: "lockRestored" | "lockMissing" | "locked";
  error?: "storage_full";
}

/**
 * Merge a backup into this browser: bookmarks and graphs keep the newer
 * savedAt, saved wallets the later scan; wallet bookmarks, saved wallet data
 * and settings only when asked. `backupPassword` opens the file's wallet
 * lock when this browser's data key does not (see prepareWalletImport).
 */
export async function restoreBackup(p: BackupPayload, opts: BackupOptions, backupPassword?: string): Promise<RestoreResult> {
  const out: RestoreResult = { bookmarks: 0, graphs: 0, savedWallets: 0, settings: 0, skippedWallets: 0, skippedLocked: 0, skippedScans: 0 };
  let adopted = false;
  const full = async (): Promise<RestoreResult> => {
    // A vault adopted by this restore goes again: no lock is left turned on by a restore that failed
    if (adopted && p.walletVault) await undoAdoption(p.walletVault);
    return { ...out, error: "storage_full" };
  };

  // Wallet lock first: the file's vault is adopted or merged before a placeholder or sealed scan lands without its key,
  // and it decides how saved scans are stored (sealed, opened or skipped, never in clear under a lock)
  const prep = await prepareWalletImport(opts.includeWallets ? p.bookmarks : [], p.walletVault, backupPassword);
  if (!prep) return full();
  adopted = prep.adopted;
  let skippedRecords = 0;
  if (opts.includeSavedWallets && p.savedWallets) {
    try {
      const r = await importSavedWallets(p.savedWallets, prep.records);
      out.savedWallets = r.written;
      skippedRecords = r.skipped;
    } catch (e) {
      if (e instanceof SavedWalletError) return full();
      throw e;
    }
  }

  const items = opts.includeWallets ? prep.items : p.bookmarks;
  const b = mergeBookmarks(items, opts.includeWallets, prep.acceptLocked, prep.lockOn);
  if (b === null) return full();
  out.bookmarks = b;
  adopted = false; // its locked bookmarks are stored now: the vault stays whatever fails later
  out.skippedWallets = walletsSkippedByLock(items, opts.includeWallets, prep.acceptLocked, prep.lockOn);
  if (prep.records.seal) {
    // Unlocked here: every scan skipped is a sealed one that did not open, like the locked wallets dropped.
    // ponytail: a scan cannot be matched to its bookmark without the key, so the larger count stands for the wallets
    out.skippedLocked = Math.max(prep.dropped, skippedRecords);
  } else {
    out.skippedLocked = prep.dropped;
    // Locked here: the bookmark message already tells to unlock first, so scans count only without it
    const covered = prep.lockOn && out.skippedWallets + prep.dropped > 0;
    if (skippedRecords > 0 && !covered) {
      out.skippedScans = skippedRecords;
      out.skippedScansReason = prep.lockOn ? "locked" : prep.adopted ? "lockRestored" : "lockMissing";
    }
  }
  const g = mergeGraphs(p.graphs);
  if (g === null) return full();
  out.graphs = g;

  const writes: [string, string][] = [];
  if (opts.includeSettings && p.settings) {
    for (const [k, v] of Object.entries(p.settings)) {
      if (k === "analysis-settings") {
        let parsed: unknown;
        try { parsed = JSON.parse(v); } catch { continue; }
        // Clamped and typed like the settings panel; saved through the module so open views pick it up at once
        saveAnalysisSettings(sanitizeAnalysisSettings(parsed));
        out.settings++;
      } else if (k !== CUSTOM_API_KEY && (SETTINGS_KEYS as readonly string[]).includes(k)) {
        writes.push([k, v]);
      }
    }
  }
  // Apps: the backend is set only through the backend window (choice, URL and proxy together)
  const api = opts.includeCustomApi && !IS_NATIVE ? backupCustomApi(p) : null;
  if (api) writes.push([CUSTOM_API_KEY, api]);
  for (const [k, v] of writes) {
    try { localStorage.setItem(k, v); } catch { return full(); }
    out.settings++;
  }
  return out;
}
