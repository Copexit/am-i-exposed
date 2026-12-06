/**
 * Wallet watch (roadmap 6.7), the light half: which saved wallets are watched,
 * their last-seen txids and alerts, the poll schedule and the generic
 * notification text. The analysis half (watch.ts) is loaded only for a check.
 *
 * Apps only: entries live in the encrypted store (namespace "wallet-watch"),
 * readable only once the app lock gate has opened it. An entry keeps the
 * wallet's key (xpub/descriptor) so it can be checked without the wallet view
 * open; it is deleted with the saved scan (forget, clear) or "Stop watching".
 */

import { nativeStore } from "@/lib/platform";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import { onSavedWalletsChanged } from "./saved-wallets";

export type AlertKind = "merge" | "toxic" | "reuse" | "dust";
/** Worst first: a notification about several names the worst one only when it is alone. */
export const ALERT_KINDS: readonly AlertKind[] = ["merge", "toxic", "reuse", "dust"];

export interface WatchAlert { kind: AlertKind; txid: string; at: number }

export interface WatchEntry {
  /** Hashed id of the wallet's saved scan when watching started (walletKey) */
  id: string;
  /** The key as scanned (xpub or descriptor) */
  input: string;
  /** Address type the saved scan used (a bare xpub's guess) */
  scriptType: ScriptType;
  network: BitcoinNetwork;
  /** Every txid of the wallet at the last check: anything else is new activity */
  seen: string[];
  checkedAt: number;
  /** Newest first, at most MAX_ALERTS */
  alerts: WatchAlert[];
}

export const MAX_ALERTS = 50;
/** Poll interval while the app runs (desktop, or Android while it is open), with jitter. */
export const WATCH_INTERVAL_MS = 10 * 60_000;
export const WATCH_JITTER_MS = 2 * 60_000;
/** A focus or "open" check is skipped when the last one is more recent than this. */
export const WATCH_MIN_GAP_MS = 60_000;

const NS = "wallet-watch";

let entries: Map<string, WatchEntry> | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
let snapshot: WatchEntry[] = [];

export function subscribeWatch(l: () => void): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}
/** Watched wallets (stable reference between changes, for useSyncExternalStore). */
export const watchedWallets = (): WatchEntry[] => snapshot;
const EMPTY: WatchEntry[] = [];
export const noWatchedWallets = (): WatchEntry[] => EMPTY;

function publish(): void {
  snapshot = entries ? [...entries.values()] : [];
  emit();
}

/** Load the entries once the store is open. Safe to call again. */
export async function loadWatch(): Promise<WatchEntry[]> {
  loading ??= nativeStore.getAll(NS).then((rows) => {
    entries = new Map(rows.map(([id, json]) => [id, JSON.parse(json) as WatchEntry]));
    // A forgotten or cleared saved scan stops its watch
    unsubscribeSaved = onSavedWalletsChanged((key) => {
      const ids = key === null ? [...(entries?.keys() ?? [])] : entries?.has(key) ? [key] : [];
      if (ids.length > 0) void writeEntries(ids.map((id): [string, null] => [id, null])).catch(() => {});
    });
    publish();
  });
  try {
    await loading;
  } catch (e) {
    loading = null;
    throw e;
  }
  return snapshot;
}
let loading: Promise<void> | null = null;
let unsubscribeSaved: (() => void) | null = null;

async function writeEntries(rows: [string, WatchEntry | null][]): Promise<void> {
  await loadWatch();
  for (const [id, e] of rows) {
    if (e) entries!.set(id, e);
    else entries!.delete(id);
  }
  publish();
  await nativeStore.write(NS, rows.map(([id, e]) => [id, e ? JSON.stringify(e) : null]));
}

export const saveWatchEntry = (e: WatchEntry) => writeEntries([[e.id, e]]);
export const removeWatchEntry = (id: string) => writeEntries([[id, null]]);
/** Update an entry only if it still exists (it may have been removed during a check). */
export function updateWatchEntry(id: string, f: (e: WatchEntry) => WatchEntry): Promise<void> {
  const cur = entries?.get(id);
  return cur ? saveWatchEntry(f(cur)) : Promise.resolve();
}

/** Delay before the next poll: the interval plus or minus the jitter. */
export function nextDelay(rand: () => number = Math.random): number {
  return Math.round(WATCH_INTERVAL_MS + (rand() * 2 - 1) * WATCH_JITTER_MS);
}

/**
 * Runs `run` after each nextDelay, and on poke() (app focus or open) unless a
 * run started less than WATCH_MIN_GAP_MS ago. Never two runs at once.
 */
export function startWatchLoop(run: () => Promise<void>, { now = Date.now, rand = Math.random }: { now?: () => number; rand?: () => number } = {}) {
  let last = -Infinity;
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const go = async () => {
    if (busy || stopped) return;
    busy = true;
    last = now();
    clearTimeout(timer);
    try {
      await run();
    } catch {
      // A failed check waits for the next turn
    } finally {
      busy = false;
      if (!stopped) timer = setTimeout(() => void go(), nextDelay(rand));
    }
  };
  timer = setTimeout(() => void go(), nextDelay(rand));
  return {
    poke: () => { if (now() - last >= WATCH_MIN_GAP_MS) void go(); },
    stop: () => { stopped = true; clearTimeout(timer); },
  };
}

type T = (key: string, opts: { defaultValue: string }) => string;

/** Generic text for each alert kind: never amounts, addresses, txids or wallet names (lock screens). */
export function alertText(kind: AlertKind, t: T): string {
  switch (kind) {
    case "merge": return t("native.watch.kind.merge", { defaultValue: "A saved wallet made a payment that merged coins from different clusters" });
    case "toxic": return t("native.watch.kind.toxic", { defaultValue: "A saved wallet spent CoinJoin change" });
    case "reuse": return t("native.watch.kind.reuse", { defaultValue: "A saved wallet received a payment that reuses an address" });
    case "dust": return t("native.watch.kind.dust", { defaultValue: "A saved wallet received a tiny amount that looks like a dust attack" });
  }
}

/** The OS notification for new alerts of one check (generic only, see alertText). */
export function notificationText(kinds: readonly AlertKind[], t: T): { title: string; body: string } {
  const distinct = ALERT_KINDS.filter((k) => kinds.includes(k));
  return {
    title: t("native.watch.notifyTitle", { defaultValue: "Privacy alert" }),
    body: distinct.length === 1 ? alertText(distinct[0]!, t) : t("native.watch.kind.several", { defaultValue: "A saved wallet has new privacy alerts" }),
  };
}

/** For tests */
export function _resetWatchForTest(): void {
  entries = null;
  loading = null;
  unsubscribeSaved?.();
  unsubscribeSaved = null;
  snapshot = [];
  listeners.clear();
}
