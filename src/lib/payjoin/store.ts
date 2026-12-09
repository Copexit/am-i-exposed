/**
 * Payjoin session records (spec section 7). Losing one can mean coins locked for
 * nothing or a payment whose outcome is never learned, so:
 * - stored whatever the "Persist cache" setting, never cleared with the cache, not in the backup;
 * - `create` writes lock, progress and the used-mailbox mark in one transaction;
 * - every later change is one compare-and-set on `updatedAt`;
 * - reads that fail throw StoreUnavailable, never an empty list.
 *
 * Web: IndexedDB "aie-payjoin" (stores locks, progress, mailboxes). One readwrite
 * transaction per change: IndexedDB runs transactions over the same stores one at a
 * time, across tabs too, so the compare and the write cannot be split.
 * Apps: nativeStore namespace "payjoin-sessions" (keys lock:<id>, progress:<id>,
 * mailbox:<hash>); the read-compare-write runs inside the store's write queue and
 * ends in one store_write (one SQLite transaction).
 *
 * No record holds the xpub, derivation paths or wallet labels: a record that looks
 * like it does is refused.
 */
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import type { OwnInput } from "@/lib/payjoin/psbt";
import { nativeStore } from "@/lib/platform";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

export interface PayjoinLock {          // always stored, no xpub
  id: string; network: BitcoinNetwork;
  outpoints: string[];           // own inputs of the original
  recipient: { address: string; amount: number; label?: string };
  mailboxHash: string;           // SHA-256 of the pj mailbox id
  originalTx: string; originalTxid: string;   // signed fallback
  state: "waiting" | "proposal" | "signed" | "confirming" | "paid-payjoin" | "paid-fallback" | "stopped" | "expired";
  payjoinTxid?: string;
  createdAt: number; expiresAt: number; updatedAt: number;
  /** Set when the terminal outcome was displayed: only then can the records go */
  seenAt?: number;
  /** What was broadcast, set before the broadcast request */
  sent?: "original" | "payjoin";
}

export interface PayjoinProgress {      // protocol state, no xpub
  id: string; uri: string; relay: string;
  options: { feeContribution: number; changeIndex?: number; lockOutput: boolean; feeRate: number };
  /** Own inputs with their value, enough to rebuild signing metadata (rebuildMetadata) from the record alone */
  inputs: OwnInput[];
  changeIndex?: number;
  events: string[]; engineVersion: string;
  proposal?: string;             // received proposal (unsigned, without own metadata)
  signedPayjoin?: string;        // after Sign 2, until broadcast
}

export type PayjoinRecord = { lock: PayjoinLock; progress: PayjoinProgress | null };

export interface PayjoinStore {
  /** Every stored session. Throws StoreUnavailable when the records cannot be read (never [] on error). */
  open(): Promise<PayjoinRecord[]>;
  /** One atomic write: lock, progress (with the start events) and the used-mailbox mark. Rejects "mailbox-used". */
  create(s: { lock: PayjoinLock; progress: PayjoinProgress }): Promise<void>;
  /**
   * Compare-and-set on lock.updatedAt: "conflict" (nothing written) when the stored
   * lock is missing or has another updatedAt. The new updatedAt is lockPatch.updatedAt,
   * or max(now, expected + 1); it must be greater than expectedUpdatedAt.
   */
  transition(id: string, expectedUpdatedAt: number, lockPatch: Partial<PayjoinLock>, progressPatch?: Partial<PayjoinProgress>): Promise<"ok" | "conflict">;
  /** Deletes lock and progress; refused ("not-seen") unless lock.seenAt is set. The mailbox mark stays. */
  remove(id: string): Promise<void>;
  /** Throws StoreUnavailable when it cannot tell (never false on error). */
  isMailboxUsed(hash: string): Promise<boolean>;
}

/** The records cannot be read: IndexedDB failed or the apps' store is locked. Not "no sessions". */
export class StoreUnavailable extends Error {
  constructor(message = "Payjoin records unavailable", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StoreUnavailable";
  }
}

// An extended key or a derivation path ("m/84'/...") anywhere in a record
const KEY_DATA = /[xyztuvXYZTUV]pub[1-9A-HJ-NP-Za-km-z]{100,}|\bm\/\d+['h]?\//;

function assertNoKeyData(...records: unknown[]): void {
  if (KEY_DATA.test(JSON.stringify(records))) throw new Error("record-has-key-data");
}

function patched(
  lock: PayjoinLock | null, progress: PayjoinProgress | null, expected: number,
  lockPatch: Partial<PayjoinLock>, progressPatch?: Partial<PayjoinProgress>,
): { lock: PayjoinLock; progress: PayjoinProgress | null } | "conflict" {
  if (!lock || lock.updatedAt !== expected) return "conflict";
  const updatedAt = lockPatch.updatedAt ?? Math.max(Date.now(), expected + 1);
  if (!(updatedAt > expected)) throw new Error("updatedAt-not-newer");
  const next = { ...lock, ...lockPatch, id: lock.id, updatedAt };
  let nextProgress: PayjoinProgress | null = null;
  if (progressPatch) {
    if (!progress) throw new Error("no-progress");
    nextProgress = { ...progress, ...progressPatch, id: lock.id };
  }
  assertNoKeyData(next, nextProgress);
  return { lock: next, progress: nextProgress };
}

function checkNew(s: { lock: PayjoinLock; progress: PayjoinProgress }): void {
  if (s.lock.id !== s.progress.id) throw new Error("id-mismatch");
  assertNoKeyData(s.lock, s.progress);
}

/** One transition at a time per session in this tab. */
const queues = new Map<string, Promise<unknown>>();
function serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const p = (queues.get(id) ?? Promise.resolve()).then(fn);
  const tail = p.catch(() => {});
  queues.set(id, tail);
  void tail.then(() => { if (queues.get(id) === tail) queues.delete(id); });
  return p;
}

// ---------- Web: IndexedDB ----------

const DB_NAME = "aie-payjoin";
const LOCKS = "locks";
const PROGRESS = "progress";
const MAILBOXES = "mailboxes";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const fail = (cause?: unknown) => reject(new StoreUnavailable("IndexedDB unavailable", { cause }));
    if (typeof indexedDB === "undefined" || indexedDB === null) return fail();
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, 1);
    } catch (e) {
      return fail(e);
    }
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains(LOCKS)) d.createObjectStore(LOCKS, { keyPath: "id" });
      if (!d.objectStoreNames.contains(PROGRESS)) d.createObjectStore(PROGRESS, { keyPath: "id" });
      if (!d.objectStoreNames.contains(MAILBOXES)) d.createObjectStore(MAILBOXES, { keyPath: "hash" });
    };
    req.onsuccess = () => {
      const d = req.result;
      d.onversionchange = () => d.close();
      resolve(d);
    };
    req.onerror = () => fail(req.error);
  });
}

const req = <T>(r: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error ?? new Error("request failed"));
});

/** Runs `fn` in one transaction; resolves after it commits. A throw in `fn` aborts it (nothing written). */
async function inTx<T>(names: string[], mode: IDBTransactionMode, fn: (tx: IDBTransaction) => Promise<T>): Promise<T> {
  const d = await openDb();
  try {
    const tx = d.transaction(names, mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
    });
    let out: T;
    try {
      out = await fn(tx);
    } catch (e) {
      try { tx.abort(); } catch { /* already aborted */ }
      await done.catch(() => {});
      throw e;
    }
    await done;
    return out;
  } finally {
    d.close();
  }
}

const unavailable = (e: unknown) => {
  throw e instanceof StoreUnavailable ? e : new StoreUnavailable("Payjoin records unreadable", { cause: e });
};

const webStore: PayjoinStore = {
  open: () => inTx([LOCKS, PROGRESS], "readonly", async (tx) => {
    const [locks, progress] = await Promise.all([
      req(tx.objectStore(LOCKS).getAll() as IDBRequest<PayjoinLock[]>),
      req(tx.objectStore(PROGRESS).getAll() as IDBRequest<PayjoinProgress[]>),
    ]);
    return locks.map((lock) => ({ lock, progress: progress.find((p) => p.id === lock.id) ?? null }));
  }).catch(unavailable),

  create: async (s) => {
    checkNew(s);
    await inTx([LOCKS, PROGRESS, MAILBOXES], "readwrite", async (tx) => {
      const mailboxes = tx.objectStore(MAILBOXES);
      if (await req(mailboxes.getKey(s.lock.mailboxHash))) throw new Error("mailbox-used");
      // add, not put: an existing id or mark fails the transaction instead of overwriting
      tx.objectStore(LOCKS).add(s.lock);
      tx.objectStore(PROGRESS).add(s.progress);
      mailboxes.add({ hash: s.lock.mailboxHash });
    });
  },

  transition: (id, expected, lockPatch, progressPatch) => serial(id, () =>
    inTx([LOCKS, PROGRESS], "readwrite", async (tx) => {
      const [lock, progress] = await Promise.all([
        req(tx.objectStore(LOCKS).get(id) as IDBRequest<PayjoinLock | undefined>),
        req(tx.objectStore(PROGRESS).get(id) as IDBRequest<PayjoinProgress | undefined>),
      ]);
      const next = patched(lock ?? null, progress ?? null, expected, lockPatch, progressPatch);
      if (next === "conflict") return next;
      tx.objectStore(LOCKS).put(next.lock);
      if (next.progress) tx.objectStore(PROGRESS).put(next.progress);
      return "ok" as const;
    })),

  remove: (id) => serial(id, () =>
    inTx([LOCKS, PROGRESS], "readwrite", async (tx) => {
      const lock = await req(tx.objectStore(LOCKS).get(id) as IDBRequest<PayjoinLock | undefined>);
      if (!lock) return;
      if (lock.seenAt === undefined) throw new Error("not-seen");
      tx.objectStore(LOCKS).delete(id);
      tx.objectStore(PROGRESS).delete(id);
    })),

  isMailboxUsed: (hash) => inTx([MAILBOXES], "readonly", async (tx) =>
    (await req(tx.objectStore(MAILBOXES).getKey(hash))) !== undefined,
  ).catch(unavailable),
};

// ---------- Apps: nativeStore ----------

const NS = "payjoin-sessions";
const lockKey = (id: string) => `lock:${id}`;
const progressKey = (id: string) => `progress:${id}`;
const mailboxKey = (hash: string) => `mailbox:${hash}`;
const parse = <T>(v: string | null): T | null => (v === null ? null : (JSON.parse(v) as T));

function readable<T>(fn: () => Promise<T>): Promise<T> {
  if (!nativeStore.isOpen()) return Promise.reject(new StoreUnavailable("store locked"));
  return fn().catch(unavailable);
}

const native: PayjoinStore = {
  open: () => readable(() => nativeStore.exclusive(async (raw) => {
    const rows = new Map(await raw.getAll(NS));
    const out: PayjoinRecord[] = [];
    for (const [k, v] of rows) {
      if (!k.startsWith("lock:")) continue;
      const lock = JSON.parse(v) as PayjoinLock;
      out.push({ lock, progress: parse<PayjoinProgress>(rows.get(progressKey(lock.id)) ?? null) });
    }
    return out;
  })),

  create: async (s) => {
    checkNew(s);
    await nativeStore.exclusive(async (raw) => {
      if (await raw.get(NS, mailboxKey(s.lock.mailboxHash))) throw new Error("mailbox-used");
      if (await raw.get(NS, lockKey(s.lock.id))) throw new Error("session-exists");
      await raw.write(NS, [
        [lockKey(s.lock.id), JSON.stringify(s.lock)],
        [progressKey(s.lock.id), JSON.stringify(s.progress)],
        [mailboxKey(s.lock.mailboxHash), "1"],
      ]);
    });
  },

  transition: (id, expected, lockPatch, progressPatch) => serial(id, () =>
    nativeStore.exclusive(async (raw) => {
      const lock = parse<PayjoinLock>(await raw.get(NS, lockKey(id)));
      const progress = progressPatch ? parse<PayjoinProgress>(await raw.get(NS, progressKey(id))) : null;
      const next = patched(lock, progress, expected, lockPatch, progressPatch);
      if (next === "conflict") return next;
      const entries: [string, string][] = [[lockKey(id), JSON.stringify(next.lock)]];
      if (next.progress) entries.push([progressKey(id), JSON.stringify(next.progress)]);
      await raw.write(NS, entries);
      return "ok" as const;
    })),

  remove: (id) => serial(id, () =>
    nativeStore.exclusive(async (raw) => {
      const lock = parse<PayjoinLock>(await raw.get(NS, lockKey(id)));
      if (!lock) return;
      if (lock.seenAt === undefined) throw new Error("not-seen");
      await raw.write(NS, [[lockKey(id), null], [progressKey(id), null]]);
    })),

  isMailboxUsed: (hash) => readable(() => nativeStore.exclusive(async (raw) => (await raw.get(NS, mailboxKey(hash))) !== null)),
};

export function payjoinStore(): PayjoinStore {
  return IS_NATIVE ? native : webStore;
}

/** The browser keeps this site's storage under pressure (asked once if not yet). Always true in the apps. */
export async function storageIsPersistent(): Promise<boolean> {
  if (IS_NATIVE) return true;
  try {
    const s = navigator.storage;
    if (!s?.persisted || !s.persist) return false;
    return (await s.persisted()) || (await s.persist());
  } catch {
    return false;
  }
}
