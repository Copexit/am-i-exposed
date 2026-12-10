/**
 * Payjoin session state machine (spec sections 6 and 8). Pure: one event and the
 * stored lock in, the lock patch and the screen out. The runner writes the patch
 * with the store's compare-and-set; a patch of {} means nothing to write.
 */
import * as btc from "@scure/btc-signer";
import { hexToBytes } from "@/lib/bitcoin/hex";
import type { PayjoinLock } from "./store";

export type PjEvent =
  | { t: "attempt" } // the first POST is about to leave (not in the brief's list: marks "fatal before vs after")
  | { t: "posted" }
  | { t: "waiting" }
  | { t: "proposal"; psbt: string }
  | { t: "fatal"; error: string }
  | { t: "transient" }
  | { t: "expired" }
  | { t: "replay-failed" }
  | { t: "signed"; tx: string }
  | { t: "broadcast"; txid: string }
  | { t: "spent"; by: "original" | "payjoin" | "other"; confirmed: boolean; txid?: string }
  | { t: "miss" } // the sent tx was found nowhere on one chain check
  | { t: "dropped" }
  | { t: "stop" }
  | { t: "keep-waiting" }
  | { t: "cancel-in-wallet" };

export type PjScreen = "waiting" | "check" | "sign2" | "send" | "stop" | "paid-payjoin" | "paid-fallback" | "spent-elsewhere" | "watching";

/** Two chain checks at least this far apart must both miss the sent tx before it counts as dropped. */
export const DROP_AFTER_MS = 10 * 60_000;

const PRE_BROADCAST: readonly PayjoinLock["state"][] = ["waiting", "proposal", "signed"];

/** The screen a stored lock shows. Without progress nothing can go on before a broadcast: stop, with "Send the original now". */
export function screenOf(lock: PayjoinLock, hasProgress = true): PjScreen {
  switch (lock.state) {
    case "waiting": return hasProgress ? "waiting" : "stop";
    case "proposal": return hasProgress ? "check" : "stop";
    case "signed": return hasProgress ? "send" : "stop";
    case "confirming": return lock.sent === "original" ? "paid-fallback" : "paid-payjoin";
    case "paid-payjoin": return "paid-payjoin";
    case "paid-fallback": return "paid-fallback";
    case "expired": return "stop";
    case "stopped": return lock.stopKind === "spent-elsewhere" ? "spent-elsewhere" : lock.stopKind === "watching" ? "watching" : "stop";
  }
}

/** Final outcomes: once shown (seenAt) and confirmed, the records may go. */
export const isOutcome = (s: PjScreen) => s === "paid-payjoin" || s === "paid-fallback" || s === "spent-elsewhere";

/** The session's coins are kept out of new payments. Spent elsewhere: only once that spend confirmed (it may still drop). */
export function coinsLocked(lock: PayjoinLock): boolean {
  if (lock.stopKind === "spent-elsewhere") return !lock.spentConfirmed;
  return lock.state !== "paid-payjoin" && lock.state !== "paid-fallback" && lock.stopKind !== "not-sent";
}

/** Spent elsewhere by a transaction not yet confirmed: watched for a drop like a sent one. */
const otherPending = (lock: PayjoinLock) => lock.state === "stopped" && lock.stopKind === "spent-elsewhere" && !lock.spentConfirmed;

function txidOf(hex: string): string {
  return btc.Transaction.fromRaw(hexToBytes(hex), { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true }).id;
}

const STOP = { state: "stopped", stopKind: "stop" } as const;
/** The sent (or the other) transaction left the mempool unconfirmed: back to the stop screen */
const DROPPED = { ...STOP, sent: undefined, missedAt: undefined, spentTxid: undefined } as const;
/** A never-POSTed session whose coins a dropped third-party spend used goes back to "not sent", not to the stop screen */
const droppedFor = (lock: PayjoinLock) =>
  lock.attemptedAt === undefined && lock.state !== "confirming" ? { ...DROPPED, stopKind: "not-sent" as const } : DROPPED;

function patchFor(lock: PayjoinLock, e: PjEvent, now: number): Partial<PayjoinLock> {
  const s = lock.state;
  const pre = PRE_BROADCAST.includes(s);
  const stopScreen = s === "stopped" && (lock.stopKind === "stop" || lock.stopKind === "watching");
  switch (e.t) {
    case "attempt":
      return lock.attemptedAt === undefined ? { attemptedAt: now } : {};
    case "posted": case "waiting": case "transient":
      return {};
    case "proposal":
      return s === "waiting" ? { state: "proposal" } : {};
    case "fatal":
      if (s !== "waiting") return {};
      // The library session is over: Keep waiting cannot bring it back
      return lock.attemptedAt === undefined ? { state: "stopped", stopKind: "not-sent" } : { ...STOP, closed: true };
    case "expired":
      return s === "waiting" ? { state: "expired" } : {};
    case "replay-failed":
      return s === "waiting" ? STOP : {};
    case "signed":
      return s === "proposal" || s === "signed" ? { state: "signed", payjoinTxid: txidOf(e.tx) } : {};
    case "broadcast": {
      if (s === "paid-payjoin" || s === "paid-fallback" || lock.stopKind === "spent-elsewhere") return {};
      const sent = lock.payjoinTxid && e.txid === lock.payjoinTxid ? "payjoin" : e.txid === lock.originalTxid ? "original" : null;
      return sent ? { state: "confirming", sent, stopKind: undefined, missedAt: undefined } : {};
    }
    case "spent":
      if (e.by === "other") {
        return { state: "stopped", stopKind: "spent-elsewhere", missedAt: undefined, spentConfirmed: e.confirmed || undefined, ...(e.txid ? { spentTxid: e.txid } : {}) };
      }
      if (e.by === "payjoin") {
        return { state: e.confirmed ? "paid-payjoin" : "confirming", sent: "payjoin", stopKind: undefined, missedAt: undefined, payjoinTxid: lock.payjoinTxid ?? e.txid };
      }
      // Unconfirmed: the original may still leave the mempool, so coins stay locked and drop detection runs
      if (e.confirmed) return { state: "paid-fallback", stopKind: undefined, missedAt: undefined };
      return s === "paid-fallback" || s === "paid-payjoin" ? {} : { state: "confirming", sent: "original", stopKind: undefined, missedAt: undefined };
    case "miss":
      if (s !== "confirming" && !otherPending(lock)) return {};
      if (lock.missedAt === undefined) return { missedAt: now };
      return now - lock.missedAt >= DROP_AFTER_MS ? droppedFor(lock) : {};
    case "dropped":
      return s === "confirming" || otherPending(lock) ? droppedFor(lock) : {};
    case "stop":
      return pre || (s === "stopped" && lock.stopKind === "watching") ? STOP : {};
    case "keep-waiting":
      return stopScreen && !lock.closed && now < lock.expiresAt ? { state: "waiting", stopKind: undefined } : {};
    case "cancel-in-wallet":
      return pre || s === "expired" || (s === "stopped" && lock.stopKind === "stop") ? { state: "stopped", stopKind: "watching" } : {};
  }
}

export function step(lock: PayjoinLock, e: PjEvent, now: number): { lock: Partial<PayjoinLock>; screen: PjScreen } {
  const raw = patchFor(lock, e, now);
  // Only real changes: a repeated observation writes nothing
  const patch = Object.fromEntries(Object.entries(raw).filter(([k, v]) => lock[k as keyof PayjoinLock] !== v)) as Partial<PayjoinLock>;
  const next = { ...lock, ...patch };
  const screen = screenOf(next);
  // "Seen" belongs to the screen that was shown
  if (Object.keys(patch).length > 0 && lock.seenAt !== undefined && screen !== screenOf(lock)) patch.seenAt = undefined;
  return { lock: patch, screen };
}
