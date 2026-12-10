/**
 * Payjoin receive state machine (spec section 5). Pure: one event and the stored
 * lock in, the lock patch, the screen and whether to broadcast the Original out.
 * The runner writes the patch with the store's compare-and-set (a patch of {}
 * means nothing to write), then broadcasts when told to: a move to `fallback`
 * carries `sent: "original"`, so it is written before the broadcast request.
 */
import type { ReceiveLock } from "../store";

export const SIGN_WINDOW_MS = 900_000;
export const PROPOSAL_WINDOW_MS = 900_000;
export const SESSION_SECS = 86_400;

export type RxEvent =
  | { t: "opened" }
  | { t: "original"; originalTx: string; originalTxid: string; senderOutpoints: string[] }
  | { t: "checked" }
  | { t: "check-failed" }
  | { t: "contributed"; outpoint: string; payjoinTxid: string }
  | { t: "no-payjoin"; reason: string }
  | { t: "signed" }
  | { t: "posted" }
  | { t: "post-failed" }
  | { t: "tick" }
  | { t: "stop" }
  | { t: "key-rejected" }
  | { t: "unreachable" }
  | { t: "seen-tx"; txid: string; kind: "payjoin" | "fallback" | "unrecognized" | "plain"; confirmed: boolean }
  | { t: "broadcast"; txid: string }
  | { t: "dropped" }
  | { t: "replay-failed" };

export type RxScreen = "connecting" | "open" | "working" | "sign" | "waiting" | "received-payjoin" | "received-plain" | "ended" | "expired";

type State = ReceiveLock["state"];
const TERMINAL: readonly State[] = ["received-payjoin", "received-plain", "ended", "expired"];
/** States holding the Original before any outcome: giving up here broadcasts it */
const HOLDING: readonly State[] = ["checking", "contribute", "sign", "posting", "posted"];

/** The screen a stored lock shows. */
export function receiveScreenOf(lock: ReceiveLock): RxScreen {
  switch (lock.state) {
    case "open": return lock.openedAt === undefined ? "connecting" : "open";
    case "checking": case "contribute": case "posting": return "working";
    case "sign": return "sign";
    case "posted": case "fallback": case "confirming": return "waiting";
    default: return lock.state;
  }
}

/** Terminal screens: once shown (seenAt) and confirmed, the records may go. */
export const isReceiveOutcome = (s: RxScreen) => s === "received-payjoin" || s === "received-plain" || s === "ended" || s === "expired";

/**
 * The reserved coin is kept out of new payments until an outcome, or until Stop
 * once the Original is broadcast (spending the coin then only makes sure the Original confirms).
 */
export function coinsLockedReceive(lock: ReceiveLock): boolean {
  if (lock.reservedOutpoint === undefined || TERMINAL.includes(lock.state)) return false;
  return !(lock.endKind === "stopped" && lock.sent === "original");
}

const FALLBACK = { state: "fallback", sent: "original" } as const;

function patchFor(lock: ReceiveLock, e: RxEvent, now: number): Partial<ReceiveLock> {
  const s = lock.state;
  if (TERMINAL.includes(s)) return {};
  const holding = HOLDING.includes(s);
  const signOver = lock.signDeadline !== undefined && now >= lock.signDeadline;
  switch (e.t) {
    case "opened":
      return s === "open" && lock.openedAt === undefined ? { openedAt: now } : {};
    case "original":
      return s === "open"
        ? { state: "checking", originalTx: e.originalTx, originalTxid: e.originalTxid, senderOutpoints: e.senderOutpoints, originalAt: now, signDeadline: now + SIGN_WINDOW_MS }
        : {};
    case "checked":
      return s === "checking" ? { state: "contribute" } : {};
    case "check-failed":
      // A probing or replayed Original: never broadcast
      return s === "checking" ? { state: "ended", endKind: "check-failed" } : {};
    case "contributed":
      if (s !== "contribute") return {};
      return signOver ? FALLBACK : { state: "sign", reservedOutpoint: e.outpoint, payjoinTxid: e.payjoinTxid };
    case "signed":
      // Review Focus 1: a signature after the window is refused
      if (s !== "sign") return {};
      return signOver ? FALLBACK : { state: "posting" };
    case "posted":
      return s === "posting" ? { state: "posted", postedAt: now, proposalDeadline: now + PROPOSAL_WINDOW_MS } : {};
    case "post-failed":
      return s === "posting" ? FALLBACK : {};
    case "no-payjoin": case "unreachable": case "key-rejected":
      if (holding) return FALLBACK;
      return s === "open" && e.t !== "no-payjoin" ? { state: "ended", endKind: e.t } : {};
    case "replay-failed":
      // Once posted, the address watch and the proposal window go on without the library
      if (s === "open") return { state: "ended" };
      return holding && s !== "posted" ? FALLBACK : {};
    case "stop":
      if (s === "open") return { state: "ended", endKind: "stopped" };
      return holding ? { ...FALLBACK, endKind: "stopped" } : { endKind: "stopped" };
    case "tick":
      if (now >= lock.expiresAt) {
        if (s === "open") return { state: "expired" };
        if (holding) return FALLBACK;
      }
      if ((s === "contribute" || s === "sign") && signOver) return FALLBACK;
      if (s === "posted" && lock.proposalDeadline !== undefined && now >= lock.proposalDeadline) return FALLBACK;
      return {};
    case "broadcast":
      return s === "fallback" && e.txid === lock.originalTxid ? { state: "confirming", watching: e.txid } : {};
    case "seen-tx":
      if (!e.confirmed) return { state: "confirming", watching: e.txid };
      return { state: e.kind === "payjoin" ? "received-payjoin" : "received-plain", watching: e.txid, paidBy: e.txid };
    case "dropped":
      if (s !== "confirming") return {};
      if (lock.originalTx !== undefined) return { ...FALLBACK, watching: undefined };
      return { state: now < lock.expiresAt ? "open" : "expired", watching: undefined };
  }
}

export function stepReceive(lock: ReceiveLock, e: RxEvent, now: number): { lock: Partial<ReceiveLock>; screen: RxScreen; broadcastOriginal: boolean } {
  const raw = patchFor(lock, e, now);
  // Only real changes: a repeated observation writes nothing
  const patch = Object.fromEntries(Object.entries(raw).filter(([k, v]) => lock[k as keyof ReceiveLock] !== v)) as Partial<ReceiveLock>;
  const next = { ...lock, ...patch };
  const screen = receiveScreenOf(next);
  // "Seen" belongs to the screen that was shown
  if (Object.keys(patch).length > 0 && lock.seenAt !== undefined && screen !== receiveScreenOf(lock)) patch.seenAt = undefined;
  return { lock: patch, screen, broadcastOriginal: next.state === "fallback" && lock.state !== "fallback" };
}
