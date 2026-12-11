/**
 * Payjoin receive state machine (spec section 5). Pure: one event and the stored
 * lock in, the lock patch, the screen and whether to broadcast the Original out.
 * The runner writes the patch with the store's compare-and-set (a patch of {}
 * means nothing to write), then broadcasts when told to: a move to `fallback`
 * carries `sent: "original"`, so it is written before the broadcast request.
 * A re-step after a compare-and-set conflict can ask for the broadcast again:
 * the runner's broadcast of the same Original must be idempotent.
 */
import type { FallbackWhy, ReceiveLock } from "../store";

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
  /** `why`: set when the sign screen ended it, not the user: "refused" (its checks refused the proposal), "other" (not signable here) */
  | { t: "stop"; why?: "refused" | "other" }
  | { t: "key-rejected" }
  | { t: "unreachable" }
  | { t: "seen-tx"; txid: string; kind: "payjoin" | "fallback" | "unrecognized" | "plain"; confirmed: boolean }
  | { t: "broadcast"; txid: string }
  /** The Original's broadcast was rejected and a chain check found nothing paying the address */
  | { t: "broadcast-rejected" }
  | { t: "dropped" }
  | { t: "replay-failed" };

export type RxScreen = "connecting" | "open" | "working" | "sign" | "waiting" | "received-payjoin" | "received-plain" | "ended" | "expired";

type State = ReceiveLock["state"];
export const TERMINAL: readonly State[] = ["received-payjoin", "received-plain", "ended", "expired"];
/**
 * States holding a checked Original before any outcome: giving up here broadcasts it.
 * Not `checking`: an Original whose owned and seen checks have not passed is never
 * broadcast, so giving up there is recorded in `endKind` and decided by the check result.
 */
const HOLDING: readonly State[] = ["contribute", "sign", "posting", "posted"];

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
/** No-payjoin reasons with their own line on the outcome screen; any other is "other" */
const NO_PAYJOIN_WHY: readonly FallbackWhy[] = ["no-coin", "coin-spent", "refresh-failed", "script-type"];
/** The move to fallback with its cause; the first cause stays (a dropped tx returns to fallback without a new one) */
const fallback = (lock: ReceiveLock, why: FallbackWhy) => ({ ...FALLBACK, fallbackWhy: lock.fallbackWhy ?? why });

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
      if (s !== "checking") return {};
      // A Stop, failure or expiry that came during the checks: now the Original may go out
      if (lock.endKind === "stopped") return fallback(lock, "stopped");
      if (lock.endKind !== undefined) return fallback(lock, "unreachable");
      return now >= lock.expiresAt ? fallback(lock, "expired") : { state: "contribute" };
    case "check-failed":
      // A probing or replayed Original: never broadcast
      return s === "checking" ? { state: "ended", endKind: "check-failed" } : {};
    case "contributed":
      if (s !== "contribute") return {};
      return signOver ? fallback(lock, "sign-window") : { state: "sign", reservedOutpoint: e.outpoint, payjoinTxid: e.payjoinTxid };
    case "signed":
      // Review Focus 1: a signature after the window is refused
      if (s !== "sign") return {};
      return signOver ? fallback(lock, "sign-window") : { state: "posting" };
    case "posted":
      return s === "posting" ? { state: "posted", postedAt: now, proposalDeadline: now + PROPOSAL_WINDOW_MS } : {};
    case "post-failed":
      return s === "posting" ? fallback(lock, "post-failed") : {};
    case "no-payjoin": case "unreachable": case "key-rejected":
      // The runner sends unreachable and key-rejected after sign only when fatal (retries exhausted)
      if (holding) {
        if (e.t !== "no-payjoin") return fallback(lock, "unreachable");
        return fallback(lock, NO_PAYJOIN_WHY.includes(e.reason as FallbackWhy) ? (e.reason as FallbackWhy) : "other");
      }
      if (s === "checking" && e.t !== "no-payjoin") return lock.endKind === undefined ? { endKind: e.t } : {};
      return s === "open" && e.t !== "no-payjoin" ? { state: "ended", endKind: e.t } : {};
    case "replay-failed":
      // Once posted, the address watch and the proposal window go on without the library.
      // In checking the checks cannot finish without the library: end, never broadcast.
      if (s === "open" || s === "checking") return { state: "ended" };
      return holding && s !== "posted" ? fallback(lock, "other") : {};
    case "stop":
      if (s === "open") return { state: "ended", endKind: "stopped" };
      if (s === "checking") return { endKind: "stopped" };
      return holding ? { ...fallback(lock, e.why ?? "stopped"), endKind: "stopped" } : { endKind: "stopped" };
    case "tick":
      // Checks unfinished at the end of the sign window: end without broadcast
      if (s === "checking") return signOver ? { state: "ended" } : {};
      if (now >= lock.expiresAt) {
        if (s === "open") return { state: "expired" };
        if (holding) return fallback(lock, "expired");
      }
      if ((s === "contribute" || s === "sign") && signOver) return fallback(lock, "sign-window");
      if (s === "posted" && lock.proposalDeadline !== undefined && now >= lock.proposalDeadline) return fallback(lock, "proposal-window");
      return {};
    case "broadcast":
      return s === "fallback" && e.txid === lock.originalTxid ? { state: "confirming", watching: e.txid } : {};
    case "broadcast-rejected":
      return s === "fallback" ? { state: "ended" } : {};
    case "seen-tx":
      // In checking an unconfirmed sighting only notes the txid: the checks still decide
      // (a later check-failed must stay effective, and a drop must not broadcast an unchecked Original)
      if (!e.confirmed) return s === "checking" ? { watching: e.txid } : { state: "confirming", watching: e.txid };
      return { state: e.kind === "payjoin" ? "received-payjoin" : "received-plain", watching: e.txid, paidBy: e.txid };
    case "dropped":
      if (s !== "confirming") return {};
      if (lock.originalTx !== undefined) return { ...FALLBACK, watching: undefined };
      if (lock.endKind === "stopped") return { state: "ended", watching: undefined };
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
