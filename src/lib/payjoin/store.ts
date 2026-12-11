/**
 * Payjoin session records (spec section 7). Losing one can mean coins locked for
 * nothing or a payment whose outcome is never learned, so:
 * - stored whatever the "Persist cache" setting, never cleared with the cache, not in the backup;
 * - `create` writes lock, progress and the used-mailbox mark in one transaction;
 * - every later change is one compare-and-set on `updatedAt`;
 * - reads that fail throw StoreUnavailable, never an empty list.
 *
 * Web: IndexedDB "aie-payjoin" (stores locks, progress, mailboxes, seen, given). One readwrite
 * transaction per change: IndexedDB runs transactions over the same stores one at a
 * time, across tabs too, so the compare and the write cannot be split.
 * Apps: nativeStore namespace "payjoin-sessions" (keys lock:<id>, progress:<id>,
 * mailbox:<hash>, rlock:<id>, rprogress:<id>, seen:<hash>, given:<walletId>:<address>);
 * the read-compare-write runs inside the store's write queue and ends in one store_write
 * (one SQLite transaction).
 *
 * Receive records (role "receive") share the stores on the web and use their own keys in
 * the apps; `open()` returns send records only, `openReceive()` receive records only. The
 * seen set (sha256 of Original outpoints) and the given-out addresses are permanent marks.
 *
 * No record holds the xpub, derivation paths or wallet labels: a record that looks
 * like it does is refused (text scan, and the proposal PSBT is decoded).
 * A row that fails to parse or a shape check is reported in `open().corrupt`, never
 * hides the other sessions; `discardCorrupt` is the only way to drop it.
 */
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import type { OwnInput } from "@/lib/payjoin/psbt";
import { RawPSBTV0 } from "@scure/btc-signer/psbt.js";
import { nativeStore, PAYJOIN_USED_KEY, storage, type RawStore } from "@/lib/platform";
import type { KeySourceName } from "@/lib/payjoin/receive/keys";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

const STATES = ["waiting", "proposal", "signed", "confirming", "paid-payjoin", "paid-fallback", "stopped", "expired"] as const;
const TERMINAL: readonly PayjoinLock["state"][] = ["paid-payjoin", "paid-fallback", "stopped", "expired"];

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
  /** Set before the first POST leaves: from then on the recipient may hold the original */
  attemptedAt?: number;
  /** With state "stopped": which stop. "not-sent" = ended before the first POST attempt (coins free) */
  stopKind?: "stop" | "watching" | "spent-elsewhere" | "not-sent";
  /** First chain check (while confirming, or spent elsewhere unconfirmed) that found the transaction nowhere */
  missedAt?: number;
  /** With stopKind "spent-elsewhere": the spending transaction, and whether it confirmed (only then are the coins free) */
  spentTxid?: string;
  spentConfirmed?: boolean;
  /** The library session ended (fatal engine error): Keep waiting is not offered */
  closed?: boolean;
}

export interface PayjoinProgress {      // protocol state, no xpub
  id: string; uri: string; relay: string;
  options: { feeContribution: number; changeIndex?: number; lockOutput: boolean; feeRate: number };
  /** Own inputs with their value, enough to rebuild signing metadata (rebuildMetadata) from the record alone */
  inputs: OwnInput[];
  changeIndex?: number;
  events: string[]; engineVersion: string;
  /** Received proposal as the engine returns it (base64 PSBT, no xpub or derivations). A rebuilt proposal is never stored. */
  proposal?: string;
  /** After Sign 2, until broadcast: the finalized raw transaction as hex, not a PSBT */
  signedPayjoin?: string;
}

// Spec section 7, verbatim, plus openedAt and keySource
/** Causes of a move to fallback (the sender's Original is broadcast). */
export type FallbackWhy =
  | "stopped" | "refused" | "no-coin" | "coin-spent" | "refresh-failed" | "script-type"
  | "sign-window" | "proposal-window" | "post-failed" | "unreachable" | "expired" | "other";

export interface ReceiveLock {           // no xpub, derivations or labels
  role: "receive"; id: string; network: BitcoinNetwork;
  walletId: string;               // psbt-builder reservation id, to find the wallet and its signer answer
  address: string; amount?: number;
  /** The session address's external index (nextReceiveAddress), so the signer sees it as this wallet's even past the scanned range */
  addressIndex?: number;
  directory: string; uri: string; mailboxHash: string;   // the URI is public (shown as QR); no secret in it
  state: "open" | "checking" | "contribute" | "sign" | "posting" | "posted" | "fallback" | "confirming"
       | "received-payjoin" | "received-plain" | "ended" | "expired";
  originalTx?: string; originalTxid?: string; senderOutpoints?: string[]; originalAt?: number;
  reservedOutpoint?: string; payjoinTxid?: string;        // unsigned-proposal txid, for display
  signDeadline?: number; postedAt?: number; proposalDeadline?: number;
  sent?: "original";              // written before the broadcast request
  watching?: string;              // while confirming: the Payjoin or Original txid the address history shows last
  paidBy?: string;                // the txid that confirmed first (Payjoin or Original)
  endKind?: "stopped" | "check-failed" | "unreachable" | "key-rejected";
  /** Why the session moved to fallback (the outcome screen's reason line); absent on records older than the field */
  fallbackWhy?: FallbackWhy;
  createdAt: number; expiresAt: number; updatedAt: number; seenAt?: number;
  /** When the session first answered (directory reachable, QR shown) */
  openedAt?: number;
  /** Which OHTTP key source the session opened with */
  keySource?: KeySourceName;
}
export interface ReceiveProgress {       // protocol state
  id: string; events: string[]; engineVersion: string;
  seenAnswer?: boolean[];         // cached per session
  toSign?: string;                // engine output, without own derivations
  maxFeeRate?: number;            // the fee rate ceiling the coin was contributed at (sat/vB): the sign screen's fee-share limit
}

const RECEIVE_STATES = [
  "open", "checking", "contribute", "sign", "posting", "posted", "fallback", "confirming",
  "received-payjoin", "received-plain", "ended", "expired",
] as const;
const RECEIVE_TERMINAL: readonly ReceiveLock["state"][] = ["received-payjoin", "received-plain", "ended", "expired"];

export type PayjoinRecord = { lock: PayjoinLock; progress: PayjoinProgress | null };
export type ReceiveRecord = { lock: ReceiveLock; progress: ReceiveProgress | null };
export type TransitionResult = { status: "ok"; updatedAt: number } | { status: "conflict" };
/** "seen": a seen hash was already marked (another session consumed that outpoint); nothing written. */
export type ReceiveTransitionResult = TransitionResult | { status: "seen" };

export interface PayjoinStore {
  /**
   * Every stored session. `corrupt` lists ids whose lock or progress is unreadable:
   * a bad lock leaves the session out of `records`, a bad progress returns the lock
   * with progress null. Throws StoreUnavailable when the store cannot be read at all.
   */
  open(): Promise<{ records: PayjoinRecord[]; corrupt: string[] }>;
  /** One atomic write: lock, progress (with the start events) and the used-mailbox mark. Rejects "mailbox-used", "session-exists". */
  create(s: { lock: PayjoinLock; progress: PayjoinProgress }): Promise<void>;
  /**
   * Compare-and-set on lock.updatedAt: "conflict" (nothing written) when the stored
   * lock is missing or has another updatedAt. The new updatedAt (returned) is
   * lockPatch.updatedAt, or max(now, expected + 1); it must be greater than expectedUpdatedAt.
   */
  transition(id: string, expectedUpdatedAt: number, lockPatch: Partial<PayjoinLock>, progressPatch?: Partial<PayjoinProgress>): Promise<TransitionResult>;
  /**
   * Deletes lock and progress; refused unless the state is terminal ("not-terminal") and lock.seenAt is set ("not-seen").
   * The mailbox mark stays, except for a not-sent session that never attempted a POST (cleared in the same write).
   */
  remove(id: string): Promise<void>;
  /**
   * Drops the unreadable rows of a session: only the progress when the lock is fine (the
   * lock keeps the coins locked and watched), lock and progress when the lock is corrupt.
   * The mailbox mark stays. Only for an id open() reported as corrupt and still corrupt ("not-corrupt").
   */
  discardCorrupt(id: string): Promise<void>;
  /** Throws StoreUnavailable when it cannot tell (never false on error). */
  isMailboxUsed(hash: string): Promise<boolean>;

  /** Every stored receive session, same contract as open(). */
  openReceive(): Promise<{ records: ReceiveRecord[]; corrupt: string[] }>;
  /** One atomic write: lock, progress and the given-out mark of the address. Rejects "address-given", "session-exists". */
  createReceive(s: { lock: ReceiveLock; progress: ReceiveProgress }): Promise<void>;
  /**
   * As transition(); `seenHashes` (sha256 of outpoints) are marked seen in the same write.
   * "seen" (nothing written) when any of them is already marked.
   */
  transitionReceive(
    id: string, expectedUpdatedAt: number, lockPatch: Partial<ReceiveLock>,
    progressPatch?: Partial<ReceiveProgress>, seenHashes?: string[],
  ): Promise<ReceiveTransitionResult>;
  /** Deletes lock and progress; refused unless terminal ("not-terminal") and seenAt set ("not-seen"). Seen and given marks stay. */
  removeReceive(id: string): Promise<void>;
  /** Throws StoreUnavailable when it cannot tell (never false on error). */
  isSeen(hash: string): Promise<boolean>;
  /** Every address ever handed out by a receive session of this wallet. Throws StoreUnavailable on error. */
  givenOut(walletId: string): Promise<Set<string>>;
}

/** The records cannot be read: IndexedDB failed or the apps' store is locked. Not "no sessions". */
export class StoreUnavailable extends Error {
  constructor(message = "Payjoin records unavailable", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StoreUnavailable";
  }
}

// ---------- Shape and key-data checks ----------

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;

function validLock(x: unknown, id: string): x is PayjoinLock {
  return isObj(x) && x.id === id && typeof x.updatedAt === "number" && (STATES as readonly unknown[]).includes(x.state)
    && Array.isArray(x.outpoints) && typeof x.originalTx === "string" && typeof x.mailboxHash === "string"
    && isObj(x.recipient) && typeof x.recipient.address === "string";
}

function validProgress(x: unknown, id: string): x is PayjoinProgress {
  return isObj(x) && x.id === id && typeof x.uri === "string" && Array.isArray(x.events) && Array.isArray(x.inputs);
}

function validReceiveLock(x: unknown, id: string): x is ReceiveLock {
  return isObj(x) && x.role === "receive" && x.id === id && typeof x.network === "string"
    && typeof x.createdAt === "number" && typeof x.expiresAt === "number" && typeof x.updatedAt === "number"
    && (RECEIVE_STATES as readonly unknown[]).includes(x.state) && typeof x.walletId === "string"
    && typeof x.address === "string" && typeof x.directory === "string" && typeof x.uri === "string"
    && typeof x.mailboxHash === "string";
}

function validReceiveProgress(x: unknown, id: string): x is ReceiveProgress {
  return isObj(x) && x.id === id && Array.isArray(x.events);
}

/** A row of the shared web stores that belongs to a receive session (a corrupt one included). */
const isReceiveRow = (x: unknown) => isObj(x) && x.role === "receive";

/** Validity checks of one record kind. */
interface Kind<L, P> {
  lock: (x: unknown, id: string) => x is L;
  progress: (x: unknown, id: string) => x is P;
  noKeyData: (lock: L, progress: P | null) => void;
  terminal: readonly unknown[];
}

/** Pairs rows by id; `undefined` progress = none stored. Rows failing a check are listed in `corrupt`. */
function assemble<L, P>(
  k: Kind<L, P>, locks: [string, unknown][], progress: Map<string, unknown>,
): { records: { lock: L; progress: P | null }[]; corrupt: string[] } {
  const records: { lock: L; progress: P | null }[] = [];
  const corrupt: string[] = [];
  for (const [id, lock] of locks) {
    if (!k.lock(lock, id)) {
      corrupt.push(id);
      continue;
    }
    const p = progress.get(id);
    const good = p !== undefined && k.progress(p, id);
    if (p !== undefined && !good) corrupt.push(id);
    records.push({ lock, progress: good ? p : null });
  }
  return { records, corrupt };
}

// An extended key anywhere; a derivation path ("m/84'/", or two apostrophe-hardened levels) outside the uri and the recipient's label
const XPUB = /[xyztuvXYZTUV]pub[1-9A-HJ-NP-Za-km-z]{100,}/;
const PATH = /\bm\/\d+['h]?\/|\d+'\/\d+'/;
const PSBT_MAGIC_HEX = "70736274ff";

function checkProposal(b64: string): void {
  let p: ReturnType<typeof RawPSBTV0.decode>;
  try {
    p = RawPSBTV0.decode(Uint8Array.from(atob(b64.trim()), (c) => c.charCodeAt(0)));
  } catch {
    throw new Error("proposal-not-psbt");
  }
  const has = (x?: readonly unknown[]) => !!x && x.length > 0;
  if (has(p.global.xpub) || [...p.inputs, ...p.outputs].some((i) => has(i.bip32Derivation) || has(i.tapBip32Derivation))) {
    throw new Error("record-has-key-data");
  }
}

function assertNoKeyData(lock: PayjoinLock, progress: PayjoinProgress | null): void {
  if (XPUB.test(JSON.stringify([lock, progress]))) throw new Error("record-has-key-data");
  const { recipient: { label: _label, ...recipient }, ...l } = lock;
  const p = progress ? (({ uri: _uri, ...rest }: PayjoinProgress) => rest)(progress) : null;
  if (PATH.test(JSON.stringify([{ ...l, recipient }, p]))) throw new Error("record-has-key-data");
  if (progress?.proposal !== undefined) checkProposal(progress.proposal);
  const signed = progress?.signedPayjoin;
  if (signed !== undefined && (!/^(?:[0-9a-f]{2})+$/i.test(signed) || signed.toLowerCase().startsWith(PSBT_MAGIC_HEX))) {
    throw new Error("signed-payjoin-not-raw-tx");
  }
}

function assertNoReceiveKeyData(lock: ReceiveLock, progress: ReceiveProgress | null): void {
  // toSign is base64 (could match the xpub or path text by chance): checkProposal decodes it instead
  const p = progress ? (({ toSign: _toSign, ...rest }: ReceiveProgress) => rest)(progress) : null;
  if (XPUB.test(JSON.stringify([lock, p]))) throw new Error("record-has-key-data");
  const { uri: _uri, ...l } = lock;
  if (PATH.test(JSON.stringify([l, p]))) throw new Error("record-has-key-data");
  if (progress?.toSign !== undefined) checkProposal(progress.toSign);
}

const SEND: Kind<PayjoinLock, PayjoinProgress> = { lock: validLock, progress: validProgress, noKeyData: assertNoKeyData, terminal: TERMINAL };
const RECEIVE: Kind<ReceiveLock, ReceiveProgress> = {
  lock: validReceiveLock, progress: validReceiveProgress, noKeyData: assertNoReceiveKeyData, terminal: RECEIVE_TERMINAL,
};

function patched<L extends { id: string; updatedAt: number }, P extends { id: string }>(
  k: Kind<L, P>, lock: unknown, progress: unknown, id: string, expected: number,
  lockPatch: Partial<L>, progressPatch?: Partial<P>,
): { lock: L; progress: P | null } | "conflict" {
  if (lock === undefined) return "conflict";
  if (!k.lock(lock, id)) throw new Error("corrupt");
  if (lock.updatedAt !== expected) return "conflict";
  const updatedAt = lockPatch.updatedAt ?? Math.max(Date.now(), expected + 1);
  if (!(updatedAt > expected)) throw new Error("updatedAt-not-newer");
  const next: L = { ...lock, ...lockPatch, id, updatedAt };
  let nextProgress: P | null = null;
  if (progressPatch) {
    if (progress === undefined) throw new Error("no-progress");
    if (!k.progress(progress, id)) throw new Error("corrupt");
    nextProgress = { ...progress, ...progressPatch, id };
  }
  k.noKeyData(next, nextProgress ?? (k.progress(progress, id) ? progress : null));
  return { lock: next, progress: nextProgress };
}

function checkNew<L extends { id: string }, P extends { id: string }>(k: Kind<L, P>, s: { lock: L; progress: P }): void {
  if (s.lock.id !== s.progress.id) throw new Error("id-mismatch");
  k.noKeyData(s.lock, s.progress);
}

function checkRemovable<L extends { state: string; seenAt?: number }, P>(k: Kind<L, P>, lock: unknown, id: string): lock is L {
  if (lock === undefined) return false;
  if (!k.lock(lock, id)) throw new Error("corrupt");
  if (!k.terminal.includes(lock.state)) throw new Error("not-terminal");
  if (lock.seenAt === undefined) throw new Error("not-seen");
  return true;
}

/** Ended before any POST was attempted: the recipient never saw the request used, so its mailbox mark goes with the records. */
const neverSent = (lock: PayjoinLock) => lock.stopKind === "not-sent" && lock.attemptedAt === undefined;

/** Ids open() reported as corrupt in this tab: the only ones discardCorrupt takes. */
const reportedCorrupt = new Set<string>();
function report<T extends { corrupt: string[] }>(r: T): T {
  for (const id of r.corrupt) reportedCorrupt.add(id);
  return r;
}
function checkDiscardable(id: string, lock: unknown, progress: unknown): void {
  if (!reportedCorrupt.has(id) || !assemble(SEND, lock === undefined ? [] : [[id, lock]], new Map([[id, progress]])).corrupt.includes(id)) {
    throw new Error("not-corrupt");
  }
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

/** Marks this device as one that used Payjoin (the provider opens the records at start-up only then). */
function markUsed(): void {
  try { storage.setItem(PAYJOIN_USED_KEY, "1"); } catch { /* storage unavailable: register() still opens the records */ }
}

// ---------- Web: IndexedDB ----------

const DB_NAME = "aie-payjoin";
const LOCKS = "locks";
const PROGRESS = "progress";
const MAILBOXES = "mailboxes";
const SEEN = "seen";
const GIVEN = "given";
const givenKey = (walletId: string, address: string) => `${walletId}:${address}`;
/** Addresses among given-out keys (`<walletId>:<address>`) of this wallet. */
function addressesOf(walletId: string, keys: string[]): Set<string> {
  const prefix = `${walletId}:`;
  return new Set(keys.filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes(":")).map((k) => k.slice(prefix.length)));
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const fail = (cause?: unknown) => reject(new StoreUnavailable("IndexedDB unavailable", { cause }));
    if (typeof indexedDB === "undefined" || indexedDB === null) return fail();
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, 2);
    } catch (e) {
      return fail(e);
    }
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains(LOCKS)) d.createObjectStore(LOCKS, { keyPath: "id" });
      if (!d.objectStoreNames.contains(PROGRESS)) d.createObjectStore(PROGRESS, { keyPath: "id" });
      if (!d.objectStoreNames.contains(MAILBOXES)) d.createObjectStore(MAILBOXES, { keyPath: "hash" });
      if (!d.objectStoreNames.contains(SEEN)) d.createObjectStore(SEEN, { keyPath: "hash" });
      if (!d.objectStoreNames.contains(GIVEN)) d.createObjectStore(GIVEN, { keyPath: "key" });
    };
    req.onsuccess = () => {
      const d = req.result;
      d.onversionchange = () => d.close();
      resolve(d);
    };
    req.onerror = () => fail(req.error);
    req.onblocked = () => fail(new Error("blocked"));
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

/** Lock and progress rows of one session, `undefined` when absent. */
async function webRows(tx: IDBTransaction, id: string): Promise<[unknown, unknown]> {
  return Promise.all([req(tx.objectStore(LOCKS).get(id)), req(tx.objectStore(PROGRESS).get(id))]);
}

/** Send or receive records of the shared stores. */
const webOpen = <L, P>(k: Kind<L, P>, receive: boolean) => inTx([LOCKS, PROGRESS], "readonly", async (tx) => {
  const [lockKeys, locks, progressKeys, progress] = await Promise.all([
    req(tx.objectStore(LOCKS).getAllKeys()), req(tx.objectStore(LOCKS).getAll()),
    req(tx.objectStore(PROGRESS).getAllKeys()), req(tx.objectStore(PROGRESS).getAll()),
  ]);
  return assemble(
    k,
    lockKeys.map((key, i): [string, unknown] => [String(key), locks[i]]).filter(([, l]) => isReceiveRow(l) === receive),
    new Map(progressKeys.map((key, i): [string, unknown] => [String(key), progress[i]])),
  );
}).catch(unavailable);

const sessionExists = (e: unknown) => {
  throw e instanceof DOMException && e.name === "ConstraintError" ? new Error("session-exists", { cause: e }) : e;
};

const webStore: PayjoinStore = {
  open: () => webOpen(SEND, false).then(report),

  create: async (s) => {
    checkNew(SEND, s);
    try {
      await inTx([LOCKS, PROGRESS, MAILBOXES], "readwrite", async (tx) => {
        const mailboxes = tx.objectStore(MAILBOXES);
        if (await req(mailboxes.getKey(s.lock.mailboxHash))) throw new Error("mailbox-used");
        if (await req(tx.objectStore(LOCKS).getKey(s.lock.id))) throw new Error("session-exists");
        // add, not put: an existing id or mark fails the transaction instead of overwriting
        tx.objectStore(LOCKS).add(s.lock);
        tx.objectStore(PROGRESS).add(s.progress);
        mailboxes.add({ hash: s.lock.mailboxHash });
      });
      markUsed();
    } catch (e) {
      sessionExists(e);
    }
  },

  transition: (id, expected, lockPatch, progressPatch) => serial(id, () =>
    inTx([LOCKS, PROGRESS], "readwrite", async (tx): Promise<TransitionResult> => {
      const [lock, progress] = await webRows(tx, id);
      const next = patched(SEND, lock, progress, id, expected, lockPatch, progressPatch);
      if (next === "conflict") return { status: "conflict" };
      tx.objectStore(LOCKS).put(next.lock);
      if (next.progress) tx.objectStore(PROGRESS).put(next.progress);
      return { status: "ok", updatedAt: next.lock.updatedAt };
    })),

  remove: (id) => serial(id, () =>
    inTx([LOCKS, PROGRESS, MAILBOXES], "readwrite", async (tx) => {
      const [lock] = await webRows(tx, id);
      if (!checkRemovable(SEND, lock, id)) return;
      tx.objectStore(LOCKS).delete(id);
      tx.objectStore(PROGRESS).delete(id);
      if (neverSent(lock)) tx.objectStore(MAILBOXES).delete(lock.mailboxHash);
    })),

  discardCorrupt: (id) => serial(id, () =>
    inTx([LOCKS, PROGRESS], "readwrite", async (tx) => {
      const [lock, progress] = await webRows(tx, id);
      checkDiscardable(id, lock, progress);
      if (!validLock(lock, id)) tx.objectStore(LOCKS).delete(id);
      tx.objectStore(PROGRESS).delete(id);
    })).then(() => { reportedCorrupt.delete(id); }),

  isMailboxUsed: (hash) => inTx([MAILBOXES], "readonly", async (tx) =>
    (await req(tx.objectStore(MAILBOXES).getKey(hash))) !== undefined,
  ).catch(unavailable),

  openReceive: () => webOpen(RECEIVE, true),

  createReceive: async (s) => {
    checkNew(RECEIVE, s);
    try {
      await inTx([LOCKS, PROGRESS, GIVEN], "readwrite", async (tx) => {
        if (await req(tx.objectStore(GIVEN).getKey(givenKey(s.lock.walletId, s.lock.address)))) throw new Error("address-given");
        if (await req(tx.objectStore(LOCKS).getKey(s.lock.id))) throw new Error("session-exists");
        tx.objectStore(LOCKS).add(s.lock);
        tx.objectStore(PROGRESS).add(s.progress);
        tx.objectStore(GIVEN).add({ key: givenKey(s.lock.walletId, s.lock.address) });
      });
      markUsed();
    } catch (e) {
      sessionExists(e);
    }
  },

  transitionReceive: (id, expected, lockPatch, progressPatch, seenHashes = []) => serial(id, () =>
    inTx([LOCKS, PROGRESS, SEEN], "readwrite", async (tx): Promise<ReceiveTransitionResult> => {
      const [lock, progress] = await webRows(tx, id);
      const next = patched(RECEIVE, lock, progress, id, expected, lockPatch, progressPatch);
      if (next === "conflict") return { status: "conflict" };
      // One at a time: a request left pending when a bad key throws would reject unhandled on abort
      for (const hash of seenHashes) if ((await req(tx.objectStore(SEEN).getKey(hash))) !== undefined) return { status: "seen" };
      tx.objectStore(LOCKS).put(next.lock);
      if (next.progress) tx.objectStore(PROGRESS).put(next.progress);
      for (const hash of seenHashes) tx.objectStore(SEEN).put({ hash });
      return { status: "ok", updatedAt: next.lock.updatedAt };
    })),

  removeReceive: (id) => serial(id, () =>
    inTx([LOCKS, PROGRESS], "readwrite", async (tx) => {
      const [lock] = await webRows(tx, id);
      if (!checkRemovable(RECEIVE, lock, id)) return;
      tx.objectStore(LOCKS).delete(id);
      tx.objectStore(PROGRESS).delete(id);
    })),

  isSeen: (hash) => inTx([SEEN], "readonly", async (tx) =>
    (await req(tx.objectStore(SEEN).getKey(hash))) !== undefined,
  ).catch(unavailable),

  givenOut: (walletId) => inTx([GIVEN], "readonly", async (tx) =>
    addressesOf(walletId, (await req(tx.objectStore(GIVEN).getAllKeys())).map(String)),
  ).catch(unavailable),
};

// ---------- Apps: nativeStore ----------

const NS = "payjoin-sessions";
const lockKey = (id: string) => `lock:${id}`;
const progressKey = (id: string) => `progress:${id}`;
const mailboxKey = (hash: string) => `mailbox:${hash}`;
const rlockKey = (id: string) => `rlock:${id}`;
const rprogressKey = (id: string) => `rprogress:${id}`;
const seenKey = (hash: string) => `seen:${hash}`;
const BAD = Symbol("unparseable");
/** A stored row: undefined when absent, BAD when not JSON. */
function parseRow(v: string | null | undefined): unknown {
  if (v === null || v === undefined) return undefined;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return BAD;
  }
}

const isLocked = (e: unknown) => e === "locked" || (e instanceof Error && e.message === "locked");

/** Reads: StoreUnavailable for anything that stops them. */
function readable<T>(fn: () => Promise<T>): Promise<T> {
  if (!nativeStore.isOpen()) return Promise.reject(new StoreUnavailable("store locked"));
  return fn().catch(unavailable);
}

/** Writes: StoreUnavailable while locked, other errors as they are. */
function writable<T>(fn: () => Promise<T>): Promise<T> {
  if (!nativeStore.isOpen()) return Promise.reject(new StoreUnavailable("store locked"));
  return fn().catch((e: unknown) => {
    throw isLocked(e) ? new StoreUnavailable("store locked", { cause: e }) : e;
  });
}

async function nativeRows(raw: RawStore, id: string, lk = lockKey, pk = progressKey): Promise<[unknown, unknown]> {
  return [parseRow(await raw.get(NS, lk(id))), parseRow(await raw.get(NS, pk(id)))];
}

/** Send (`lock:`/`progress:`) or receive (`rlock:`/`rprogress:`) records. */
const nativeOpen = <L, P>(k: Kind<L, P>, prefix: "" | "r") => readable(() => nativeStore.exclusive(async (raw) => {
  const locks: [string, unknown][] = [];
  const progress = new Map<string, unknown>();
  const lp = `${prefix}lock:`;
  const pp = `${prefix}progress:`;
  for (const [key, v] of await raw.getAll(NS)) {
    if (key.startsWith(lp)) locks.push([key.slice(lp.length), parseRow(v)]);
    else if (key.startsWith(pp)) progress.set(key.slice(pp.length), parseRow(v));
  }
  return assemble(k, locks, progress);
}));

const native: PayjoinStore = {
  open: () => nativeOpen(SEND, "").then(report),

  create: (s) => writable(async () => {
    checkNew(SEND, s);
    await nativeStore.exclusive(async (raw) => {
      if (await raw.get(NS, mailboxKey(s.lock.mailboxHash))) throw new Error("mailbox-used");
      if (await raw.get(NS, lockKey(s.lock.id))) throw new Error("session-exists");
      await raw.write(NS, [
        [lockKey(s.lock.id), JSON.stringify(s.lock)],
        [progressKey(s.lock.id), JSON.stringify(s.progress)],
        [mailboxKey(s.lock.mailboxHash), "1"],
      ]);
    });
    markUsed();
  }),

  transition: (id, expected, lockPatch, progressPatch) => writable(() => serial(id, () =>
    nativeStore.exclusive(async (raw): Promise<TransitionResult> => {
      const [lock, progress] = await nativeRows(raw, id);
      const next = patched(SEND, lock, progress, id, expected, lockPatch, progressPatch);
      if (next === "conflict") return { status: "conflict" };
      const entries: [string, string][] = [[lockKey(id), JSON.stringify(next.lock)]];
      if (next.progress) entries.push([progressKey(id), JSON.stringify(next.progress)]);
      await raw.write(NS, entries);
      return { status: "ok", updatedAt: next.lock.updatedAt };
    }))),

  remove: (id) => writable(() => serial(id, () =>
    nativeStore.exclusive(async (raw) => {
      const [lock] = await nativeRows(raw, id);
      if (!checkRemovable(SEND, lock, id)) return;
      await raw.write(NS, [[lockKey(id), null], [progressKey(id), null], ...(neverSent(lock) ? [[mailboxKey(lock.mailboxHash), null] as [string, null]] : [])]);
    }))),

  discardCorrupt: (id) => writable(() => serial(id, () =>
    nativeStore.exclusive(async (raw) => {
      const [lock, progress] = await nativeRows(raw, id);
      checkDiscardable(id, lock, progress);
      await raw.write(NS, validLock(lock, id) ? [[progressKey(id), null]] : [[lockKey(id), null], [progressKey(id), null]]);
    }))).then(() => { reportedCorrupt.delete(id); }),

  isMailboxUsed: (hash) => readable(() => nativeStore.exclusive(async (raw) => (await raw.get(NS, mailboxKey(hash))) !== null)),

  openReceive: () => nativeOpen(RECEIVE, "r"),

  createReceive: (s) => writable(async () => {
    checkNew(RECEIVE, s);
    await nativeStore.exclusive(async (raw) => {
      const given = `given:${givenKey(s.lock.walletId, s.lock.address)}`;
      if (await raw.get(NS, given)) throw new Error("address-given");
      if (await raw.get(NS, rlockKey(s.lock.id))) throw new Error("session-exists");
      await raw.write(NS, [
        [rlockKey(s.lock.id), JSON.stringify(s.lock)],
        [rprogressKey(s.lock.id), JSON.stringify(s.progress)],
        [given, "1"],
      ]);
    });
    markUsed();
  }),

  transitionReceive: (id, expected, lockPatch, progressPatch, seenHashes = []) => writable(() => serial(id, () =>
    nativeStore.exclusive(async (raw): Promise<ReceiveTransitionResult> => {
      const [lock, progress] = await nativeRows(raw, id, rlockKey, rprogressKey);
      const next = patched(RECEIVE, lock, progress, id, expected, lockPatch, progressPatch);
      if (next === "conflict") return { status: "conflict" };
      for (const hash of seenHashes) if ((await raw.get(NS, seenKey(hash))) !== null) return { status: "seen" };
      const entries: [string, string][] = [[rlockKey(id), JSON.stringify(next.lock)]];
      if (next.progress) entries.push([rprogressKey(id), JSON.stringify(next.progress)]);
      for (const hash of seenHashes) entries.push([seenKey(hash), "1"]);
      await raw.write(NS, entries);
      return { status: "ok", updatedAt: next.lock.updatedAt };
    }))),

  removeReceive: (id) => writable(() => serial(id, () =>
    nativeStore.exclusive(async (raw) => {
      const [lock] = await nativeRows(raw, id, rlockKey, rprogressKey);
      if (!checkRemovable(RECEIVE, lock, id)) return;
      await raw.write(NS, [[rlockKey(id), null], [rprogressKey(id), null]]);
    }))),

  isSeen: (hash) => readable(() => nativeStore.exclusive(async (raw) => (await raw.get(NS, seenKey(hash))) !== null)),

  givenOut: (walletId) => readable(() => nativeStore.exclusive(async (raw) =>
    addressesOf(walletId, (await raw.getAll(NS)).filter(([key]) => key.startsWith("given:")).map(([key]) => key.slice(6))))),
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
