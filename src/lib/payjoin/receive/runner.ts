/**
 * Drives one Payjoin receive session (spec sections 2 to 5, 7, 8): polls the directory
 * through a relay picked per request, checks the Original, contributes one coin, hands
 * the proposal to the signer (`submitSigned` takes the signed copy back), posts it,
 * watches the session address and broadcasts the Original whenever the Payjoin cannot
 * happen. Every change is one compare-and-set of the machine's patch
 * (store.transitionReceive); on "conflict" the record is reloaded and the event
 * evaluated again, as in the send runner.
 *
 * Privacy: the backend is asked only for the session address's history, the wallet
 * refresh (own addresses), the fee estimate and, on fallback, the Original's broadcast,
 * always on the session's network. Never a lookup of the Original's or the Payjoin's
 * txid or of the sender's coins: outcomes are read from the address history.
 */
import * as btc from "@scure/btc-signer";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import { addressScript } from "@/lib/api/electrum";
import type { MempoolTransaction, MempoolUtxo } from "@/lib/api/types";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import type { WalletKey } from "@/lib/wallet/psbt-builder";
import type { relayPost as RelayPost } from "../engine";
import { PayjoinEngineError } from "../engine-error";
import { lockedOutpoints } from "../plans";
import { stripForPayjoin } from "../psbt";
import { customRelay, pickRelay } from "../relays";
import type { PayjoinStore, ReceiveLock, ReceiveProgress, ReceiveRecord } from "../store";
import { GAP_WARN, MAX_OPEN_RECEIVE, receiveAddressOnNetwork, unusedGivenRun } from "./address";
import { answerChecks, outpointHash } from "./checks";
import { feeCeiling, majorityType, pickCandidates } from "./coins";
import type { ReceiveEngine } from "./engine";
import { DIRECTORIES, type KeySourceName } from "./keys";
import { SESSION_SECS, stepReceive, TERMINAL, type RxEvent } from "./machine";
import type { Candidate, Contributed, RecvCreated, RecvProcessed } from "./types";

export interface ReceiveDeps {
  engine: ReceiveEngine;
  store: PayjoinStore;
  relayPost: typeof RelayPost;
  keys: { order: KeySourceName[]; get(directory: string, s: KeySourceName): Promise<string | null> };
  /** The session address's history (the request a wallet refresh makes): the only chain data read. */
  addressTxs(network: BitcoinNetwork, address: string): Promise<MempoolTransaction[]>;
  /**
   * A fresh refresh of the wallet's own address data (derived range plus lookahead), with
   * its key and frozen coins; null when the wallet is not loaded or the refresh failed.
   */
  refreshWallet(walletId: string, network: BitcoinNetwork): Promise<{ utxos: MempoolUtxo[]; infos: WalletAddressInfo[]; key: WalletKey; frozen: ReadonlySet<string> } | null>;
  broadcast(network: BitcoinNetwork, hex: string): Promise<"ok" | "rejected" | "error">;
  fastest(network: BitcoinNetwork): Promise<number | null>;
  /** Stored with a new session (the shared ENGINE_VERSION, the send engine's version()). */
  engineVersion(): Promise<string>;
  now(): number;
  sleep(ms: number): Promise<void>;
  visible(): boolean;
  random(): number;
  /** Every stored change of a session (the record as written): the UI's signal. */
  onChange?(rec: ReceiveRecord): void;
}

const BACKOFF_MIN_MS = 2_000;
const BACKOFF_MAX_MS = 60_000;
/** Address watch while posted, fallback, confirming (and the other working states) */
const WATCH_MS = 30_000;
/** Address watch while open */
const WATCH_OPEN_MS = 60_000;
const HIDDEN_MS = 10_000;
/** Failures before the first gateway answer after which the servers count as unreachable */
const CONNECT_TRIES = 3;
/** Failed proposal posts after which the Original is broadcast */
const POST_TRIES = 5;
const ERROR_POST_TRIES = 3;
const RAW = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true } as const;

/** The relay for one request: never run by the directory's operator; `exclude`: the relay that just failed. */
export const pickReceiveRelay = (directory: string, exclude: readonly string[], random: () => number): string =>
  pickRelay(directory, customRelay(), exclude, random);

export async function loadReceive(store: PayjoinStore, id: string): Promise<ReceiveRecord | null> {
  return (await store.openReceive()).records.find((r) => r.lock.id === id) ?? null;
}

function untilAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

type More = { lock?: Partial<ReceiveLock>; progress?: Partial<ReceiveProgress>; seen?: string[] };

/**
 * Writes the machine's patch for `e` plus `more(record)` in one compare-and-set; on conflict
 * reloads and evaluates both again. The record as stored (the same object when nothing was
 * written), null when gone, "seen" when one of `more.seen` was already marked (nothing written).
 */
async function commit(
  { store, onChange }: Pick<ReceiveDeps, "store" | "onChange">, id: string, rec: ReceiveRecord | null, e: RxEvent | null, now: number,
  more?: (r: ReceiveRecord) => More | undefined,
): Promise<ReceiveRecord | "seen" | null> {
  for (let tries = 0; tries < 10; tries++) {
    rec ??= await loadReceive(store, id);
    if (!rec) return null;
    const m = more?.(rec);
    const lockPatch = { ...(e ? stepReceive(rec.lock, e, now).lock : {}), ...m?.lock };
    const progressPatch = rec.progress && m?.progress && Object.keys(m.progress).length > 0 ? m.progress : undefined;
    const seen = m?.seen ?? [];
    if (Object.keys(lockPatch).length === 0 && !progressPatch && seen.length === 0) return rec;
    const r = await store.transitionReceive(id, rec.lock.updatedAt, lockPatch, progressPatch, seen);
    if (r.status === "ok") {
      const next = {
        lock: { ...rec.lock, ...lockPatch, updatedAt: r.updatedAt },
        progress: rec.progress && progressPatch ? { ...rec.progress, ...progressPatch } : rec.progress,
      };
      onChange?.(next);
      return next;
    }
    if (r.status === "seen") return "seen";
    rec = null;
  }
  throw new Error("payjoin-transition-contended");
}

/** The record's events plus `evs`, as a progress patch. */
const withEvents = (r: ReceiveRecord, evs: readonly string[]): Partial<ReceiveProgress> =>
  evs.length > 0 && r.progress ? { events: [...r.progress.events, ...evs] } : {};

const outpoint = (v: { txid: string; vout: number }) => `${v.txid}:${v.vout}`;
const b64ToBytes = (s: string) => Uint8Array.from(atob(s.trim()), (c) => c.charCodeAt(0));
const txidOf = (hex: string) => btc.Transaction.fromRaw(hexToBytes(hex), RAW).id;

/**
 * The txid the proposal gets once signed (for display and as a second Payjoin marker): txids
 * exclude witnesses but not scriptSigs, so the sender's scriptSigs come from the Original and
 * a nested-segwit own input gets its redeem script push. "" when unreadable.
 */
function proposalTxid(toSignB64: string, originalTx: string, own: Candidate | undefined): string {
  try {
    const orig = btc.Transaction.fromRaw(hexToBytes(originalTx), RAW);
    const sigs = new Map<string, Uint8Array | undefined>();
    for (let i = 0; i < orig.inputsLength; i++) {
      const x = orig.getInput(i);
      sigs.set(`${bytesToHex(x.txid!)}:${x.index}`, x.finalScriptSig);
    }
    const tx = btc.Transaction.fromPSBT(b64ToBytes(toSignB64), RAW);
    for (let i = 0; i < tx.inputsLength; i++) {
      const x = tx.getInput(i);
      const op = `${bytesToHex(x.txid!)}:${x.index}`;
      const sig = sigs.get(op) ?? (op === own?.outpoint && own.redeemScriptHex ? btc.Script.encode([hexToBytes(own.redeemScriptHex)]) : undefined);
      if (sig?.length) tx.updateInput(i, { finalScriptSig: sig }, true);
    }
    return tx.id;
  } catch {
    return "";
  }
}

/**
 * The session address as a wallet address for the checks, so an Original paying an address
 * past the scanned range still counts as paying the wallet.
 * ponytail: index unknown here (the lock keeps the address only); answerChecks reads only the address and its txs.
 */
const sessionInfo = (address: string, txs: MempoolTransaction[]): WalletAddressInfo =>
  ({ derived: { path: "0/?", address, isChange: false, index: -1 }, addressData: null, txs, utxos: [] });

// ---------- Wake-ups (a signed copy or a Stop does not wait for the next cycle) ----------

const wakers = new Map<string, () => void>();
/** The relay request in flight per session: a Stop aborts it. */
const inflight = new Map<string, AbortController>();

/**
 * Sessions this process moved to posting (submitSigned) and those whose proposal it may have
 * sent. A posting found at start-up is kept only when this process stored it and sent nothing
 * yet (a runner restarted after the app was hidden, the signed copy landing first); one from
 * an earlier process, or after a send, is never re-sent.
 */
const signedHere = new Set<string>();
const proposalSent = new Set<string>();

/** The signed proposal's post per session, settled once its result is stored: a hide on Android lets this one request finish. */
const posting = new Map<string, Promise<void>>();
export const postInFlight = (id: string): Promise<void> | undefined => posting.get(id);

/** Ends the running session's current sleep. */
export const wakeReceive = (id: string) => wakers.get(id)?.();

/** After a Stop (written here or in another tab): the request in flight is cut, then the runner wakes to read it. */
export function cutReceive(id: string): void {
  inflight.get(id)?.abort();
  wakeReceive(id);
}

function nap(id: string, deps: ReceiveDeps, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = () => {
      if (wakers.get(id) === done) wakers.delete(id);
      signal.removeEventListener("abort", done);
      resolve();
    };
    wakers.set(id, done);
    signal.addEventListener("abort", done, { once: true });
    deps.sleep(ms).then(done, done);
  });
}

// ---------- Start, user actions ----------

/**
 * Opens a session: the address is checked against the network before the engine sees it,
 * the directory is random from the built-in list, key sources are tried in order (a key
 * config the engine cannot decode moves to the next). Stored before the QR may show;
 * the runner's first gateway answer sets openedAt.
 */
export async function startReceive(
  p: { walletId: string; network: BitcoinNetwork; address: string; amount?: number; addressIndex?: number }, deps: ReceiveDeps,
): Promise<string> {
  if (!receiveAddressOnNetwork(p.address, p.network)) throw new Error("address-wrong-network");
  const open = (await deps.store.openReceive()).records.filter((r) => r.lock.walletId === p.walletId && !TERMINAL.includes(r.lock.state));
  if (open.length >= MAX_OPEN_RECEIVE) throw new Error("too-many-sessions");
  const directory = DIRECTORIES[Math.min(DIRECTORIES.length - 1, Math.floor(deps.random() * DIRECTORIES.length))]!;
  const engineVersion = await deps.engineVersion();
  for (const source of deps.keys.order) {
    const keys = await deps.keys.get(directory, source).catch(() => null);
    if (!keys) continue;
    const id = crypto.randomUUID();
    let created: RecvCreated;
    try {
      created = await deps.engine.recvCreate(id, { address: p.address, directory, ohttpKeysB64: keys, expirySecs: SESSION_SECS, amountSat: p.amount });
    } catch {
      continue;
    }
    const now = deps.now();
    await deps.store.createReceive({
      lock: {
        role: "receive", id, network: p.network, walletId: p.walletId, address: p.address,
        ...(p.amount !== undefined ? { amount: p.amount } : {}),
        ...(p.addressIndex !== undefined ? { addressIndex: p.addressIndex } : {}),
        directory, uri: created.uri, mailboxHash: created.mailboxHash, state: "open", keySource: source,
        createdAt: now, expiresAt: created.expiresAt * 1000, updatedAt: now,
      },
      progress: { id, events: created.events, engineVersion },
    });
    return id;
  }
  throw new Error("no-ohttp-keys");
}

/** Stop from the UI (`why`: the sign screen ended it, "refused" or "other"): the machine decides (the Original goes out when one is held); the runner wakes to act on it. */
export async function stopReceive(id: string, deps: Pick<ReceiveDeps, "store" | "onChange" | "now">, why?: "refused" | "other"): Promise<ReceiveRecord | null> {
  const r = await commit(deps, id, null, why ? { t: "stop", why } : { t: "stop" }, deps.now());
  // A long poll or post in flight is cut: nothing more leaves after a Stop
  cutReceive(id);
  return r === "seen" ? null : r;
}

/**
 * The signed copy from the signer (already checked by checkReceiveSign: to_sign plus the own
 * input's final scripts). Within the signature window it is finalized in the engine and the
 * FinalizedProposal events are stored with the move to posting, before the runner posts it.
 * After the window it is never finalized nor posted: the machine moves to fallback and the
 * runner checks the address, then broadcasts the Original (Review Focus 1).
 */
export async function submitSigned(id: string, finalizedB64: string, deps: ReceiveDeps): Promise<ReceiveRecord | null> {
  const rec = await loadReceive(deps.store, id);
  if (!rec || rec.lock.state !== "sign") return rec;
  let evs: string[] = [];
  if (rec.lock.signDeadline !== undefined && deps.now() < rec.lock.signDeadline) {
    try {
      evs = await deps.engine.recvFinalize(id, finalizedB64);
    } catch (e) {
      // The engine lost the session (restart): resume from the stored events, once
      if (!(e instanceof PayjoinEngineError && e.kind === "unknown-session") || !rec.progress) throw e;
      await deps.engine.recvResume(id, rec.progress.events);
      evs = await deps.engine.recvFinalize(id, finalizedB64);
    }
  }
  const r = await commit(deps, id, rec, { t: "signed" }, deps.now(), (x) => ({ progress: withEvents(x, evs) }));
  if (r && r !== "seen" && r.lock.state === "posting") signedHere.add(id);
  wakeReceive(id);
  return r === "seen" ? null : r;
}

/** Unused given-out addresses in a row from freshly refreshed wallet data (never a stale snapshot); null when the refresh failed. */
export async function receiveGap(
  walletId: string, network: BitcoinNetwork, deps: Pick<ReceiveDeps, "refreshWallet" | "store">,
): Promise<{ run: number; warn: boolean } | null> {
  const w = await deps.refreshWallet(walletId, network).catch(() => null);
  if (!w) return null;
  const run = unusedGivenRun(w.infos, await deps.store.givenOut(walletId));
  return { run, warn: run >= GAP_WARN };
}

// ---------- The runner ----------

/**
 * The session's life in this process. Ends at a terminal state, when the records are gone,
 * or when `signal` aborts. Directory polls only while open and visible; the address watch
 * runs in every state (60 s while open, else 30 s, and before every broadcast).
 */
export async function runReceive(id: string, deps: ReceiveDeps, signal: AbortSignal): Promise<void> {
  const { store, engine } = deps;
  /**
   * How many stored events this process's engine session reflects: null until resumed. Another
   * tab (or submitSigned) can store events from its own engine; a different count resumes again.
   */
  let engineAt: number | null = null;
  let fallbackHex: string | null = null;
  let lastWatch = -Infinity;
  let lastTxs: MempoolTransaction[] = [];
  let backoff = 0;
  let fails = 0;
  let exclude: string[] = [];
  let keyRejectedBy: string | null = null;
  let startup = true;

  const call = <T>(p: Promise<T>) => untilAbort(p, signal);
  /** A backend request: never sent once the run is aborting (an abort means nothing more goes out). */
  const net = <T>(send: () => Promise<T>) => (signal.aborted ? Promise.reject(new DOMException("aborted", "AbortError")) : call(send()));
  const save = async (rec: ReceiveRecord | null, e: RxEvent | null, more?: (r: ReceiveRecord) => More | undefined) => {
    // Events this engine produced and the write stored keep engineAt in step (the write's last evaluation counts)
    let delta = 0;
    const out = await commit(deps, id, rec, e, deps.now(), more && ((r) => {
      const m = more(r);
      delta = m?.progress?.events && r.progress ? m.progress.events.length - r.progress.events.length : 0;
      return m;
    }));
    if (out && out !== "seen" && engineAt !== null) engineAt += delta;
    return out;
  };
  const sleep = (ms: number) => nap(id, deps, ms, signal);
  const ok = () => { fails = 0; backoff = 0; };
  const clearWatching = (r: ReceiveRecord): Partial<ReceiveLock> => (r.lock.watching !== undefined ? { watching: undefined } : {});
  /** A failure that came back as a value, rethrown only when the run is aborting. */
  const orNull = (e: unknown) => { if (signal.aborted) throw e; return null; };

  /** The engine session from the stored events, once per run (again after it was lost); an event when it cannot be had. */
  async function ensureEngine(rec: ReceiveRecord): Promise<RxEvent | null> {
    if (!rec.progress) return engineAt === null ? { t: "replay-failed" } : null;
    if (engineAt === rec.progress.events.length) return null;
    try {
      const st = await call(engine.recvResume(id, rec.progress.events));
      engineAt = rec.progress.events.length;
      fallbackHex = st.fallbackTxHex ?? fallbackHex;
      return st.state === "expired" || st.state === "closed" ? { t: "replay-failed" } : null;
    } catch (e) {
      if (e instanceof PayjoinEngineError && e.kind === "replay") return { t: "replay-failed" };
      throw e;
    }
  }

  /** Transient failure: unreachable or post-failed after a few, else backoff. */
  async function failed(rec: ReceiveRecord): Promise<void> {
    fails++;
    const { state, openedAt } = rec.lock;
    if (state === "open" && openedAt === undefined && fails >= CONNECT_TRIES) {
      fails = 0;
      await save(null, { t: "unreachable" });
      return;
    }
    if (state === "posting" && fails >= POST_TRIES) {
      fails = 0;
      await save(null, { t: "post-failed" });
      return;
    }
    backoff = backoff ? Math.min(backoff * 2, BACKOFF_MAX_MS) : BACKOFF_MIN_MS;
    await sleep(backoff);
  }

  /**
   * One read of the session address's history. With an Original, only transactions spending a
   * sender outpoint count (Review Focus 4: another payment to the address decides nothing);
   * before one, any payment to the address. The confirmed one wins, else the newest.
   * undefined when the history could not be read.
   */
  async function chainEvent(lock: ReceiveLock): Promise<RxEvent | null | undefined> {
    let txs: MempoolTransaction[];
    try {
      txs = await net(() => deps.addressTxs(lock.network, lock.address));
    } catch (e) {
      return orNull(e) ?? undefined;
    }
    lastTxs = txs;
    const ops = new Set(lock.senderOutpoints ?? []);
    const script = bytesToHex(addressScript(lock.address));
    const relevant = ops.size > 0
      ? txs.filter((tx) => tx.vin.some((v) => ops.has(outpoint(v))))
      : txs.filter((tx) => tx.vout.some((o) => o.scriptpubkey.toLowerCase() === script));
    const tx = relevant.find((x) => x.status.confirmed) ?? relevant[0];
    if (!tx) return lock.state === "confirming" && lock.watching !== undefined ? { t: "dropped" } : null;
    // Signed by this wallet over the reserved coin: the Payjoin (the stored payjoinTxid too, after a resume)
    const payjoin = (lock.reservedOutpoint !== undefined && tx.vin.some((v) => outpoint(v) === lock.reservedOutpoint))
      || (!!lock.payjoinTxid && tx.txid === lock.payjoinTxid);
    const kind = payjoin ? "payjoin" : ops.size === 0 ? "plain" : tx.txid === lock.originalTxid ? "fallback" : "unrecognized";
    return { t: "seen-tx", txid: tx.txid, kind, confirmed: tx.status.confirmed };
  }

  /** Before the first cycle: a request is never re-sent after a restart, and a coin spent meanwhile is released. */
  async function startUp(rec: ReceiveRecord): Promise<void> {
    let r: ReceiveRecord | "seen" | null = rec;
    if (rec.lock.state === "posting" && (!signedHere.has(id) || proposalSent.has(id))) r = await save(rec, { t: "post-failed" });
    if (!r || r === "seen") return;
    const reserved = r.lock.reservedOutpoint;
    if (reserved === undefined || TERMINAL.includes(r.lock.state)) return;
    const w = await net(() => deps.refreshWallet(r.lock.walletId, r.lock.network)).catch(orNull);
    if (!w || w.utxos.some((u) => outpoint(u) === reserved)) return;
    const txs = await net(() => deps.addressTxs(r.lock.network, r.lock.address)).catch(orNull);
    // Not spent by the Payjoin (which pays the session address): spent elsewhere
    if (!txs || txs.some((tx) => tx.vin.some((v) => outpoint(v) === reserved))) return;
    await save(r, { t: "no-payjoin", reason: "coin-spent" }, (x) => (x.lock.reservedOutpoint === reserved ? { lock: { reservedOutpoint: undefined } } : undefined));
  }

  /** A key rejection counts once a second relay returns it too; then the next key source, else the end. */
  async function keyRejected(rec: ReceiveRecord, relay: string): Promise<void> {
    if (keyRejectedBy === null) {
      keyRejectedBy = relay;
      exclude = [relay];
      return; // retried at once on another relay
    }
    keyRejectedBy = null;
    exclude = [];
    if (rec.lock.state === "open" && (await recreate(rec))) return;
    await save(rec, { t: "key-rejected" });
  }

  /** The session again with the next key source's keys: a new mailbox and URI, the QR waits for the gateway again. */
  async function recreate(rec: ReceiveRecord): Promise<boolean> {
    const { lock } = rec;
    const at = lock.keySource === undefined ? -1 : deps.keys.order.indexOf(lock.keySource);
    for (const source of at < 0 ? [] : deps.keys.order.slice(at + 1)) {
      const keys = await net(() => deps.keys.get(lock.directory, source)).catch(orNull);
      if (!keys) continue;
      const created = await call(engine.recvCreate(id, {
        address: lock.address, directory: lock.directory, ohttpKeysB64: keys,
        expirySecs: Math.max(1, Math.ceil((lock.expiresAt - deps.now()) / 1000)), amountSat: lock.amount,
      })).catch(orNull);
      if (!created) continue;
      await save(rec, null, (r) => (r.lock.state !== "open" ? undefined : {
        lock: { uri: created.uri, mailboxHash: created.mailboxHash, keySource: source, expiresAt: created.expiresAt * 1000, openedAt: undefined },
        progress: { events: created.events },
      }));
      // The engine holds the new session: its events are the stored ones
      engineAt = created.events.length;
      return true;
    }
    return false;
  }

  /**
   * One request through `relay`: the engine's reading of the answer, or null when a Stop cut it
   * (the next cycle reads the stopped record). A relay that threw is left out of the next pick.
   */
  async function exchange(relay: string): Promise<{ p: RecvProcessed; fast: boolean } | null> {
    const cut = new AbortController();
    const onAbort = () => cut.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    inflight.set(id, cut);
    try {
      // A Stop written before the request registered found nothing to cut: read it back now
      const now = await call(loadReceive(store, id));
      if (!now || now.lock.endKind === "stopped" || TERMINAL.includes(now.lock.state)) return null;
      const req = await call(engine.recvNextRequest(id, relay));
      const t0 = deps.now();
      const res = await untilAbort(deps.relayPost(req, cut.signal), cut.signal);
      const p = await call(engine.recvProcessResponse(id, req.reqId, res.status, res.bodyB64));
      return { p, fast: deps.now() - t0 < 1000 };
    } catch (e) {
      if (cut.signal.aborted && !signal.aborted) return null;
      exclude = [relay];
      throw e;
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (inflight.get(id) === cut) inflight.delete(id);
    }
  }

  async function poll(rec: ReceiveRecord): Promise<void> {
    if (!deps.visible()) return sleep(HIDDEN_MS);
    const ev = await ensureEngine(rec);
    if (ev) { await save(rec, ev); return; }
    const relay = pickReceiveRelay(rec.lock.directory, exclude, deps.random);
    const x = await exchange(relay);
    if (!x) return;
    const { p, fast } = x;
    if (p.outcome === "key-rejected") return keyRejected(rec, relay);
    keyRejectedBy = null;
    const evs = (r: ReceiveRecord): More => ({ progress: withEvents(r, p.eventsAppended) });
    if (p.outcome === "waiting") {
      ok();
      exclude = [];
      await save(rec, { t: "opened" }, evs);
      // The mailroom long-polls (~30 s): polls go back to back. ponytail: a relay that answers at once gets 1 s between polls
      if (fast) await sleep(1000);
      return;
    }
    if (p.outcome === "original") {
      const o = await call(engine.recvOriginal(id));
      ok();
      exclude = [];
      // One write before any check: the Original, its outpoints, the signature deadline and the events
      await save(rec, { t: "original", originalTx: o.fallbackTxHex, originalTxid: txidOf(o.fallbackTxHex), senderOutpoints: o.inputs.map((i) => i.outpoint) }, evs);
      return;
    }
    // The library closed the session (directory error that is not transient)
    if (p.outcome === "fatal") { await save(rec, { t: "unreachable" }, evs); return; }
    exclude = [relay];
    if (p.eventsAppended.length > 0) await save(rec, null, evs);
    await failed(rec);
  }

  async function check(rec: ReceiveRecord): Promise<void> {
    const ev = await ensureEngine(rec);
    if (ev) { await save(rec, ev); return; }
    const o = await call(engine.recvOriginal(id));
    // No wallet data, no answer (an empty one would say "not owned"): retried until the signature window ends
    const w = await net(() => deps.refreshWallet(rec.lock.walletId, rec.lock.network));
    if (!w) return failed(rec);
    const infos = w.infos.some((i) => i.derived.address === rec.lock.address) ? w.infos : [...w.infos, sessionInfo(rec.lock.address, lastTxs)];
    // A seen-set error, thrown or rejected, answers "seen" (fails the check)
    const isSeen = (h: string) => { try { return store.isSeen(h); } catch (e) { return Promise.reject(e); } };
    const cached = rec.progress?.seenAnswer;
    const answers = await answerChecks(o, { infos, utxos: new Set(w.utxos.map(outpoint)) }, isSeen, cached);
    if (cached?.length !== o.inputs.length) {
      // The marks and the cached answer in one write, before the answer is applied; a resumed session reuses the answer
      const marks = o.inputs.filter((_, i) => !answers.seen[i]).map((i) => outpointHash(i.outpoint));
      const r = await save(rec, null, () => ({ progress: { seenAnswer: answers.seen }, seen: marks }));
      // Gone, or another session marked one of them since the read (answered again next cycle)
      // Or moved on meanwhile (Stop, sign window over): the answer is no longer applied
      if (r === null || r === "seen" || r.lock.state !== "checking") return;
      rec = r;
    }
    const c = await call(engine.recvCheck(id, answers));
    if (c.state === "wants-outputs") {
      ok();
      await save(rec, { t: "checked" }, (r) => ({ lock: clearWatching(r), progress: withEvents(r, c.eventsAppended) }));
      return;
    }
    // A probing or replayed Original: the error reply goes to the sender, the Original never out
    const posted = await postError(rec);
    await save(rec, { t: "check-failed" }, (r) => ({ lock: clearWatching(r), progress: withEvents(r, [...c.eventsAppended, ...posted]) }));
  }

  /**
   * Posts the error reply, a few relays at most; the events it produced. The sender falls back on its own if none gets through.
   * Each try goes through exchange, which reads the record again: a Stop between replies ends the tries.
   */
  async function postError(rec: ReceiveRecord): Promise<string[]> {
    const evs: string[] = [];
    for (let i = 0; i < ERROR_POST_TRIES; i++) {
      const relay = pickReceiveRelay(rec.lock.directory, exclude, deps.random);
      const x = await exchange(relay).catch(orNull);
      if (!x) break;
      evs.push(...x.p.eventsAppended);
      if (x.p.outcome !== "transient" && x.p.outcome !== "key-rejected") break;
      exclude = [relay];
    }
    return evs;
  }

  /** No Payjoin: the engine session is cancelled (best effort; the record holds the Original) and the machine moves to fallback. */
  async function giveUp(rec: ReceiveRecord, reason: string): Promise<void> {
    const c = await call(engine.recvCancel(id)).catch(orNull);
    if (c?.fallbackTxHex) fallbackHex = c.fallbackTxHex;
    await save(rec, { t: "no-payjoin", reason }, (r) => ({ progress: withEvents(r, c?.eventsAppended ?? []) }));
  }

  async function contribute(rec: ReceiveRecord): Promise<void> {
    const ev = await ensureEngine(rec);
    if (ev) { await save(rec, ev); return; }
    const { lock } = rec;
    // Candidates only from freshly refreshed coin data: a coin spent since the last scan is never offered
    const w = await net(() => deps.refreshWallet(lock.walletId, lock.network)).catch(orNull);
    if (!w) return giveUp(rec, "refresh-failed");
    const o = await call(engine.recvOriginal(id));
    const senderType = majorityType(o);
    if (senderType !== w.key.scriptType) return giveUp(rec, "script-type");
    const maxFeeRate = feeCeiling(await net(() => deps.fastest(lock.network)).catch(orNull));
    const [sends, receives] = await Promise.all([store.open(), store.openReceive()]);
    const script = bytesToHex(addressScript(lock.address));
    const candidates = pickCandidates({
      utxos: w.utxos, walletType: w.key.scriptType, senderType, frozen: w.frozen,
      locked: lockedOutpoints(sends.records, receives.records.filter((r) => r.lock.id !== id)),
      originalOutpoints: new Set(o.inputs.map((i) => i.outpoint)),
      payment: o.outputs.filter((x) => x.scriptHex.toLowerCase() === script).reduce((s, x) => s + x.value, 0),
      maxFeeRate, key: w.key, infos: w.infos,
    });
    if (candidates.length === 0) return giveUp(rec, "no-coin");
    let c: Contributed;
    try {
      c = await call(engine.recvContribute(id, candidates, maxFeeRate));
    } catch (e) {
      if (e instanceof PayjoinEngineError && e.kind === "no-payjoin") return giveUp(rec, e.message);
      throw e;
    }
    // The library keeps the sender's keypaths until finalize: never stored
    const toSign = stripForPayjoin(c.toSignB64);
    ok();
    const payjoinTxid = proposalTxid(toSign, lock.originalTx ?? "", candidates.find((x) => x.outpoint === c.chosen));
    await save(rec, { t: "contributed", outpoint: c.chosen, payjoinTxid }, (r) => ({ progress: { ...withEvents(r, c.eventsAppended), toSign, maxFeeRate } }));
  }

  async function post(rec: ReceiveRecord): Promise<void> {
    const ev = await ensureEngine(rec);
    if (ev) { await save(rec, ev); return; }
    const relay = pickReceiveRelay(rec.lock.directory, exclude, deps.random);
    let x: Awaited<ReturnType<typeof exchange>>;
    proposalSent.add(id);
    let settle!: () => void;
    posting.set(id, new Promise<void>((r) => { settle = r; }));
    try {
      try {
        x = await exchange(relay);
      } catch (e) {
        // Signed proposal over the size limit: cancel and broadcast the Original, never retried
        if (e instanceof PayjoinEngineError && e.kind === "no-payjoin") return giveUp(rec, e.message);
        throw e;
      }
      if (!x) return;
      const { p } = x;
      if (p.outcome === "key-rejected") return keyRejected(rec, relay);
      keyRejectedBy = null;
      const evs = (r: ReceiveRecord): More => ({ progress: withEvents(r, p.eventsAppended) });
      if (p.outcome === "posted") { ok(); await save(rec, { t: "posted" }, evs); return; }
      if (p.outcome === "fallback" || p.outcome === "fatal") { await save(rec, { t: "post-failed" }, evs); return; }
      exclude = [relay];
      if (p.eventsAppended.length > 0) await save(rec, null, evs);
    } finally {
      posting.delete(id);
      settle();
    }
    await failed(rec);
  }

  /** Called right after an address check found nothing: `sent` is already stored (the move to fallback wrote it). */
  async function broadcastOriginal(rec: ReceiveRecord): Promise<void> {
    const { lock } = rec;
    const hex = lock.originalTx ?? fallbackHex;
    const res = hex ? await net(() => deps.broadcast(lock.network, hex)).catch((e: unknown) => orNull(e) ?? "error" as const) : "rejected";
    if (res === "ok") {
      ok();
      if ((await save(rec, { t: "broadcast", txid: lock.originalTxid ?? txidOf(hex!) })) === rec) await sleep(WATCH_MS);
      return;
    }
    if (res === "rejected") {
      // Rejected: the address history decides (already paid), else nothing was received
      const e = await chainEvent(lock);
      if (e !== undefined) { await save(rec, e ?? { t: "broadcast-rejected" }); return; }
    }
    await failed(rec);
  }

  /** Sleep in waiting states: to the next watch or the nearest deadline. */
  function idle(lock: ReceiveLock): Promise<void> {
    const t = deps.now();
    const due = [lock.signDeadline, lock.proposalDeadline, lock.expiresAt].filter((x): x is number => x !== undefined && x > t);
    return sleep(Math.max(1000, Math.min(WATCH_MS, ...due.map((x) => x - t))));
  }

  while (!signal.aborted) {
    const rec = await loadReceive(store, id).catch(orNull);
    if (signal.aborted) return;
    if (rec && TERMINAL.includes(rec.lock.state)) return;
    try {
      if (!rec) {
        // Gone, or the store could not be read: stop only when it is really gone
        if ((await store.openReceive()).records.every((r) => r.lock.id !== id)) return;
        continue;
      }
      if (startup) {
        startup = false;
        await startUp(rec);
        continue;
      }
      // The address first: overdue timers fire after a chain check (and every broadcast follows one)
      const { state } = rec.lock;
      if (state === "fallback" || deps.now() - lastWatch >= (state === "open" ? WATCH_OPEN_MS : WATCH_MS)) {
        lastWatch = deps.now();
        const e = await chainEvent(rec.lock);
        if (e && (await save(rec, e)) !== rec) continue;
        if (state === "fallback" && e === undefined) { await failed(rec); continue; }
      }
      if ((await save(rec, { t: "tick" })) !== rec) continue;
      switch (state) {
        case "open": await poll(rec); break;
        case "checking": await check(rec); break;
        case "contribute": await contribute(rec); break;
        case "posting": await post(rec); break;
        case "fallback": await broadcastOriginal(rec); break;
        default: await idle(rec.lock);
      }
    } catch (err) {
      if (signal.aborted) return;
      // The engine lost its memory (restart, worker trap): resume on the next cycle
      if (err instanceof PayjoinEngineError && err.kind === "unknown-session") engineAt = null;
      if (rec) await failed(rec);
      else await sleep(BACKOFF_MAX_MS);
    }
  }
}
