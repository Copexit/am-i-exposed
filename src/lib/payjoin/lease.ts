/**
 * One tab drives a Payjoin session; the others mirror it (spec section 7, "Two tabs").
 * Web Locks when available (released by the browser when the tab goes), else a
 * localStorage lease { tab, until } refreshed every 10 s that expires after 30 s.
 * BroadcastChannel "aie-payjoin" carries the holder's state and the other tabs' actions.
 */
import type { PayjoinLock, ReceiveLock } from "./store";
import type { PjScreen } from "./machine";
import type { RxScreen } from "./receive/machine";

export const LEASE_REFRESH_MS = 10_000;
export const LEASE_TTL_MS = 30_000;
const TAB = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : String(Math.random()).slice(2);
const leaseKey = (id: string) => `aie-payjoin-lease:${id}`;
/** Leases this tab holds: a second acquire in the same tab is refused too */
const held = new Set<string>();

export interface Lease { release(): void }

function webLock(id: string, onLost: () => void): Promise<Lease | null> {
  return new Promise((resolve) => {
    let release = () => {};
    navigator.locks.request(`aie-payjoin:${id}`, { ifAvailable: true }, (lock) => {
      if (!lock) {
        resolve(null);
        return;
      }
      held.add(id);
      return new Promise<void>((done) => {
        release = () => { held.delete(id); done(); };
        resolve({ release: () => release() });
      });
    }).catch(() => {
      // Stolen or the lock manager went away
      if (held.delete(id)) onLost();
      resolve(null);
    });
  });
}

function readLease(id: string): { tab: string; until: number } | null {
  try {
    const v = JSON.parse(localStorage.getItem(leaseKey(id)) ?? "null") as { tab?: unknown; until?: unknown } | null;
    return v && typeof v.tab === "string" && typeof v.until === "number" ? { tab: v.tab, until: v.until } : null;
  } catch {
    return null;
  }
}

async function storageLease(id: string, onLost: () => void): Promise<Lease | null> {
  const cur = readLease(id);
  if (cur && cur.tab !== TAB && cur.until > Date.now()) return null;
  const write = () => localStorage.setItem(leaseKey(id), JSON.stringify({ tab: TAB, until: Date.now() + LEASE_TTL_MS }));
  try {
    write();
  } catch {
    return null;
  }
  // Two tabs that both saw a free lease both write: a random pause, then the last writer wins
  await new Promise((r) => setTimeout(r, 20 + Math.random() * 60));
  if (readLease(id)?.tab !== TAB || held.has(id)) return null;
  held.add(id);
  const timer = setInterval(() => {
    if (readLease(id)?.tab !== TAB) {
      clearInterval(timer);
      held.delete(id);
      onLost();
      return;
    }
    try { write(); } catch { /* retried at the next tick; the lease lasts 30 s */ }
  }, LEASE_REFRESH_MS);
  return {
    release() {
      clearInterval(timer);
      held.delete(id);
      if (readLease(id)?.tab === TAB) localStorage.removeItem(leaseKey(id));
    },
  };
}

/** The right to drive session `id` in this tab, or null when another holder (tab or caller) has it. */
export async function acquireLease(id: string, onLost: () => void): Promise<Lease | null> {
  if (held.has(id)) return null;
  // navigator.locks is missing in older browsers and insecure contexts, whatever the DOM types say
  if (typeof navigator !== "undefined" && (navigator as { locks?: LockManager }).locks) return webLock(id, onLost);
  return storageLease(id, onLost);
}

export type ChannelMsg =
  | { type: "state"; id: string; lock: PayjoinLock; screen: PjScreen }
  /** A receive session's stored state (any tab may write it: the newest updatedAt wins) */
  | { type: "rx-state"; id: string; lock: ReceiveLock; screen: RxScreen }
  | { type: "removed"; id: string }
  /** A tab wrote to the session: the holder runs its next cycle now */
  | { type: "wake"; id: string };

/** The tabs' channel, or null where BroadcastChannel is missing. Each call opens its own end. */
export function openChannel(onMessage: (m: ChannelMsg) => void): { post(m: ChannelMsg): void; close(): void } | null {
  if (typeof BroadcastChannel === "undefined") return null;
  const ch = new BroadcastChannel("aie-payjoin");
  ch.onmessage = (ev: MessageEvent<ChannelMsg>) => onMessage(ev.data);
  let closed = false;
  // A call that started before close (StrictMode remount) must not fail after its store write succeeded.
  return { post: (m) => { if (!closed) ch.postMessage(m); }, close: () => { closed = true; ch.close(); } };
}
