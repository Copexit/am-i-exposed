/**
 * Drives one Payjoin session: chain watch, then (while waiting) one relay request.
 * Every change goes through store.transition with the last updatedAt; on "conflict"
 * the record is reloaded and the event evaluated again on it, so two writers (a
 * Stop from the UI, a proposal from the relay) never lose each other's data.
 */
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import type { MempoolOutspend } from "@/lib/api/types";
import type { PayjoinEngine, relayPost as RelayPost } from "./engine";
import { PayjoinEngineError } from "./engine-error";
import { screenOf, step, type PjEvent, type PjScreen } from "./machine";
import { payjoinTxidOf, stripForPayjoin } from "./psbt";
import { nextRelayFor } from "./relays";
import type { PayjoinLock, PayjoinProgress, PayjoinRecord, PayjoinStore } from "./store";


export interface RunnerDeps {
  engine: PayjoinEngine;
  store: PayjoinStore;
  relayPost: typeof RelayPost;
  outspends: (network: BitcoinNetwork, txid: string) => Promise<MempoolOutspend[]>;
  txStatus: (network: BitcoinNetwork, txid: string) => Promise<"not-found" | "error" | "confirmed" | "mempool">;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  visible: () => boolean;
  /** The relay after `current` failed, for the session's URI (relays.ts nextRelayFor by default) */
  nextRelay?: (current: string, uri: string) => string;
}

export type SessionView = { lock: PayjoinLock; screen: PjScreen };

const BACKOFF_MIN_MS = 2_000;
const BACKOFF_MAX_MS = 60_000;
/** Sleep between cycles when nothing is polled (watch only) */
export const WATCH_MS = 60_000;
/** The chain is checked at most this often while the relay is polled */
const WATCH_MIN_MS = 30_000;
const HIDDEN_MS = 10_000;
const TERMINAL: readonly PayjoinLock["state"][] = ["paid-payjoin", "paid-fallback", "stopped", "expired"];

/** `p`, or a rejection as soon as `signal` aborts: an engine call or relay request that never returns cannot keep the loop (and its lease) alive. */
function untilAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export async function loadRecord(store: PayjoinStore, id: string): Promise<PayjoinRecord | null> {
  return (await store.open()).records.find((r) => r.lock.id === id) ?? null;
}

export const sessionView = (r: PayjoinRecord): SessionView => ({ lock: r.lock, screen: screenOf(r.lock, r.progress !== null) });

/** What an event stores beside the lock: the proposal without key data, the finalized Payjoin. */
function progressFor(e: PjEvent | null): Partial<PayjoinProgress> | undefined {
  if (e?.t === "proposal") return { proposal: stripForPayjoin(e.psbt) };
  if (e?.t === "signed") return { signedPayjoin: e.tx };
  return undefined;
}

/**
 * Writes `e` (lock patch from the machine) and `extra(progress)` in one compare-and-set.
 * On conflict reloads and evaluates again. Returns the record as stored, or null when gone.
 */
async function commit(
  store: PayjoinStore, id: string, rec: PayjoinRecord | null, e: PjEvent | null, now: number,
  extra?: (p: PayjoinProgress) => Partial<PayjoinProgress>,
): Promise<PayjoinRecord | null> {
  for (let tries = 0; tries < 10; tries++) {
    rec ??= await loadRecord(store, id);
    if (!rec) return null;
    const lockPatch = e ? step(rec.lock, e, now).lock : {};
    const own = progressFor(e);
    const more = extra && rec.progress ? extra(rec.progress) : undefined;
    const progressPatch = own || more ? { ...own, ...more } : undefined;
    if (Object.keys(lockPatch).length === 0 && !progressPatch) return rec;
    if (progressPatch && !rec.progress) return rec; // nothing to attach it to; the lock-only path stops the session
    const r = await store.transition(id, rec.lock.updatedAt, lockPatch, progressPatch);
    if (r.status === "ok") {
      return {
        lock: { ...rec.lock, ...lockPatch, updatedAt: r.updatedAt },
        progress: rec.progress && progressPatch ? { ...rec.progress, ...progressPatch } : rec.progress,
      };
    }
    rec = null;
  }
  throw new Error("payjoin-transition-contended");
}

/** Applies a user action (or any event) to the stored session. `rec` may be stale: conflicts re-evaluate. */
export async function applyEvent(store: PayjoinStore, id: string, e: PjEvent, now: number, rec?: PayjoinRecord): Promise<(SessionView & { progress: PayjoinProgress | null }) | null> {
  const out = await commit(store, id, rec ?? null, e, now);
  return out && { ...sessionView(out), progress: out.progress };
}

export type Spend = { by: "original" | "payjoin" | "other"; confirmed: boolean; txid: string };

/**
 * Outspends of every own outpoint (one call per parent tx). Null when the backend did not answer, undefined when nothing is spent.
 * `proposal` (the stored one): before payjoinTxid is saved, a spend by the proposal's txid is the Payjoin, not "elsewhere".
 */
export async function findSpend(deps: Pick<RunnerDeps, "outspends">, lock: PayjoinLock, proposal?: string): Promise<Spend | null | undefined> {
  const byParent = new Map<string, number[]>();
  for (const op of lock.outpoints) {
    const [txid, vout] = op.split(":");
    byParent.set(txid!, [...(byParent.get(txid!) ?? []), Number(vout)]);
  }
  const spends: { txid: string; confirmed: boolean }[] = [];
  try {
    for (const [parent, vouts] of byParent) {
      const outs = await deps.outspends(lock.network, parent);
      for (const v of vouts) {
        const o = outs[v];
        if (o?.spent && o.txid) spends.push({ txid: o.txid, confirmed: o.status?.confirmed === true });
      }
    }
  } catch {
    return null;
  }
  const pjTxid = lock.payjoinTxid
    ?? (proposal && (lock.state === "proposal" || lock.state === "signed") ? payjoinTxidOf(proposal, lock.originalTx) : null);
  const classify = (txid: string): Spend["by"] => (txid === pjTxid ? "payjoin" : txid === lock.originalTxid ? "original" : "other");
  // One input spent elsewhere kills the original and the Payjoin
  const s = spends.find((x) => classify(x.txid) === "other") ?? spends.find((x) => classify(x.txid) === "payjoin") ?? spends[0];
  return s ? { by: classify(s.txid), confirmed: s.confirmed, txid: s.txid } : undefined;
}

/**
 * One chain check: a spend of an own outpoint decides the outcome; while confirming,
 * a sent tx missing from outspends is looked up by txid before it counts as a miss.
 * Removes the records of a seen, confirmed terminal outcome (`removed`: the last state written).
 */
async function watch(deps: RunnerDeps, rec: PayjoinRecord): Promise<PayjoinRecord | { removed: PayjoinRecord } | null> {
  const { lock } = rec;
  const spend = await findSpend(deps, lock, rec.progress?.proposal);
  let e: PjEvent | null = null;
  let confirmed = false;
  if (spend) {
    e = { t: "spent", ...spend };
    confirmed = spend.confirmed;
  } else if (spend === undefined && lock.state === "confirming") {
    const txid = lock.sent === "original" ? lock.originalTxid : lock.payjoinTxid;
    const st = txid ? await deps.txStatus(lock.network, txid).catch(() => "error" as const) : "error";
    if (st === "mempool" || st === "confirmed") {
      confirmed = st === "confirmed";
      e = { t: "spent", by: lock.sent === "original" ? "original" : "payjoin", confirmed };
    } else if (st === "not-found") e = { t: "miss" };
  } else if (spend === undefined && lock.stopKind === "spent-elsewhere" && !lock.spentConfirmed) {
    // The other spend is no longer seen on the coins: still in the mempool, confirmed, or dropped
    const st = lock.spentTxid ? await deps.txStatus(lock.network, lock.spentTxid).catch(() => "error" as const) : "not-found";
    if (st === "mempool" || st === "confirmed") {
      confirmed = st === "confirmed";
      e = { t: "spent", by: "other", confirmed, txid: lock.spentTxid };
    } else if (st === "not-found") e = { t: "miss" };
  }
  const next = e ? await commit(deps.store, lock.id, rec, e, deps.now()) : rec;
  // A seen not-sent session has nothing pending (nothing left this device): it goes without a confirmation
  const done = confirmed || next?.lock.stopKind === "not-sent";
  if (next && done && TERMINAL.includes(next.lock.state) && next.lock.seenAt !== undefined) {
    try {
      await deps.store.remove(lock.id);
      return { removed: next };
    } catch {
      return next; // refused (state moved on in another tab): next cycle
    }
  }
  return next;
}

/**
 * The session's life in this tab: yields its state after every write. Ends when the
 * records are removed or `signal` aborts. Relay polling only while waiting, visible
 * and before expiry; the chain watch runs for every state.
 */
export async function* runSession(id: string, deps: RunnerDeps, signal: AbortSignal): AsyncIterable<SessionView> {
  const nextRelay = deps.nextRelay ?? nextRelayFor;
  let rec = await loadRecord(deps.store, id);
  if (!rec) return;
  yield sessionView(rec);
  let resumed = false;
  let retried = false;
  let backoff = 0;
  let strikes = 0;
  let lastWatch = -Infinity;
  let last = rec;

  const changed = (r: PayjoinRecord) => r.lock.updatedAt !== last.lock.updatedAt || r.progress !== last.progress;

  while (!signal.aborted) {
    rec = await loadRecord(deps.store, id);
    if (!rec) return;
    if (rec.lock.updatedAt !== last.lock.updatedAt) yield sessionView(rec);
    last = rec;

    if (deps.now() - lastWatch >= WATCH_MIN_MS) {
      lastWatch = deps.now();
      const w = await watch(deps, rec);
      if (w && "removed" in w) {
        // The final state (paid, confirmed) reaches an open dialog before the records go
        if (changed(w.removed)) yield sessionView(w.removed);
        return;
      }
      if (w && changed(w)) {
        last = rec = w;
        yield sessionView(w);
      }
      if (signal.aborted) return;
    }

    const { lock, progress } = rec;
    const pre = lock.state === "waiting" || lock.state === "proposal" || lock.state === "signed";
    let ev: PjEvent | null = null;
    if (pre && !progress) ev = { t: "stop" };
    else if (lock.state === "waiting" && deps.now() >= lock.expiresAt) ev = { t: "expired" };
    else if (lock.state === "waiting" && progress?.proposal) ev = { t: "proposal", psbt: progress.proposal };
    if (ev) {
      const r = await commit(deps.store, id, rec, ev, deps.now());
      if (!r) return;
      last = r;
      yield sessionView(r);
      continue;
    }
    if (lock.state !== "waiting" || !progress) {
      await deps.sleep(WATCH_MS);
      continue;
    }
    if (!deps.visible()) {
      await deps.sleep(HIDDEN_MS);
      continue;
    }

    // ---- one relay request ----
    let outcome: PjEvent | null = null;
    let extra: ((p: PayjoinProgress) => Partial<PayjoinProgress>) | undefined;
    let suspect = false;
    let fast = false;
    try {
      if (!resumed) {
        const st = await untilAbort(deps.engine.resume(id, progress.events), signal);
        resumed = true;
        if (st === "expired") outcome = { t: "expired" };
        // Closed without a stored proposal: the library session ended
        else if (st === "closed") outcome = { t: "fatal", error: "closed" };
      }
      if (!outcome) {
        const req = await untilAbort(deps.engine.nextRequest(id, progress.relay), signal);
        if (lock.attemptedAt === undefined) {
          const r = await commit(deps.store, id, rec, { t: "attempt" }, deps.now());
          if (!r) return;
          // Stopped meanwhile (another tab): do not send
          if (r.lock.state !== "waiting") {
            last = rec = r;
            yield sessionView(r);
            continue;
          }
          last = rec = r;
          yield sessionView(r);
          if (signal.aborted) return;
        }
        const t0 = deps.now();
        const res = await untilAbort(deps.relayPost(req, signal), signal);
        const p = await untilAbort(deps.engine.processResponse(id, req.reqId, res.status, res.bodyB64), signal);
        retried = false;
        suspect = p.relaySuspect;
        fast = p.outcome === "waiting" && deps.now() - t0 < 1000;
        outcome = p.outcome === "proposal" && p.proposalPsbtB64 ? { t: "proposal", psbt: p.proposalPsbtB64 }
          : p.outcome === "fatal" ? { t: "fatal", error: p.error ?? "fatal" }
          : p.outcome === "proposal" ? { t: "fatal", error: "empty proposal" }
          : { t: p.outcome };
        if (p.eventsAppended.length > 0) extra = (cur) => ({ events: [...cur.events, ...p.eventsAppended] });
      }
    } catch (err) {
      // Aborted (tab closing, lease lost): write nothing more
      if (signal.aborted) return;
      if (err instanceof PayjoinEngineError) {
        if (err.kind === "unknown-session" && !retried) {
          // The engine lost its memory (worker trap, reload): resume and retry once.
          // If this hit after a POST whose "posted" event was not stored yet, the resumed
          // session posts the same Original again: harmless, the mailbox is write-once and
          // the directory answers a second POST without change.
          resumed = false;
          retried = true;
          continue;
        }
        if (err.kind === "replay") outcome = { t: "replay-failed" };
        else if (err.kind === "expired") outcome = { t: "expired" };
        else if (err.kind === "closed") outcome = { t: "fatal", error: err.message };
        // Making the very first request failed: nothing ever left
        else if (err.kind !== "unknown-session" && lock.attemptedAt === undefined) outcome = { t: "fatal", error: err.message };
        else { resumed = err.kind === "unknown-session" ? false : resumed; outcome = { t: "transient" }; }
      } else {
        // Not from the engine's API (native invoke panic): transient, resume next cycle
        resumed = false;
        outcome = { t: "transient" };
      }
      retried = false;
    }

    outcome ??= { t: "transient" };
    const r = await commit(deps.store, id, rec, outcome, deps.now(), extra);
    if (!r) return;
    if (changed(r)) {
      last = r;
      yield sessionView(r);
    }
    if (signal.aborted) return;

    if (outcome.t === "transient") {
      strikes++;
      if (suspect || strikes >= 3) {
        strikes = 0;
        const to = nextRelay(r.progress?.relay ?? progress.relay, progress.uri);
        const s = await commit(deps.store, id, r, null, deps.now(), () => ({ relay: to }));
        if (s && changed(s)) last = s;
      }
      backoff = backoff ? Math.min(backoff * 2, BACKOFF_MAX_MS) : BACKOFF_MIN_MS;
      await deps.sleep(backoff);
    } else {
      backoff = 0;
      strikes = 0;
      // The mailroom long-polls (~30 s): polls go back to back. ponytail: a relay that answers at once gets 1 s between polls, not a tight loop
      if (fast) await deps.sleep(1000);
    }
  }
}
