import { describe, expect, it } from "vitest";
import type { ReceiveLock } from "../../store";
import {
  coinsLockedReceive, isReceiveOutcome, PROPOSAL_WINDOW_MS, SESSION_SECS, SIGN_WINDOW_MS, stepReceive, type RxEvent,
} from "../machine";

const T0 = 1_700_000_000_000;
const ORIG = "0".repeat(64);
const PJ = "1".repeat(64);
const OTHER = "2".repeat(64);
const SENDER = [`${"a".repeat(64)}:0`];
const COIN = `${"c".repeat(64)}:1`;

function lock(over: Partial<ReceiveLock> = {}): ReceiveLock {
  return {
    role: "receive", id: "r1", network: "signet", walletId: "w1", address: "tb1qgiven", amount: 120_000,
    directory: "https://pj.example.invalid", uri: "bitcoin:tb1qgiven?pj=https://pj.example.invalid/AB", mailboxHash: "cd".repeat(32),
    state: "open", createdAt: T0, expiresAt: T0 + SESSION_SECS * 1000, updatedAt: T0, openedAt: T0,
    ...over,
  };
}
/** A lock holding the Original, in the given state */
const held = (state: ReceiveLock["state"], over: Partial<ReceiveLock> = {}) => lock({
  state, originalTx: "0200", originalTxid: ORIG, senderOutpoints: SENDER, originalAt: T0, signDeadline: T0 + SIGN_WINDOW_MS,
  ...(state === "checking" ? {} : { reservedOutpoint: COIN, payjoinTxid: PJ }),
  ...over,
});
const apply = (l: ReceiveLock, e: RxEvent, now = T0 + 1000) => {
  const r = stepReceive(l, e, now);
  return { lock: { ...l, ...r.lock }, patch: r.lock, screen: r.screen, broadcast: r.broadcastOriginal };
};

describe("receive machine", () => {
  it("exact values", () => {
    expect([SIGN_WINDOW_MS, PROPOSAL_WINDOW_MS, SESSION_SECS]).toEqual([900_000, 900_000, 86_400]);
  });

  it("open: connecting until opened, opened once", () => {
    const l = lock({ openedAt: undefined });
    expect(stepReceive(l, { t: "tick" }, T0 + 1)).toEqual({ lock: {}, screen: "connecting", broadcastOriginal: false });
    const r = apply(l, { t: "opened" }, T0 + 5);
    expect(r.patch).toEqual({ openedAt: T0 + 5 });
    expect(r.screen).toBe("open");
    expect(apply(r.lock, { t: "opened" }, T0 + 9).patch).toEqual({});
  });

  it("open -> checking on the Original, with the sign window", () => {
    const r = apply(lock(), { t: "original", originalTx: "0200", originalTxid: ORIG, senderOutpoints: SENDER }, T0 + 10);
    expect(r.patch).toEqual({
      state: "checking", originalTx: "0200", originalTxid: ORIG, senderOutpoints: SENDER, originalAt: T0 + 10, signDeadline: T0 + 10 + SIGN_WINDOW_MS,
    });
    expect(r.screen).toBe("working");
    expect(r.broadcast).toBe(false);
    // A second Original changes nothing
    expect(apply(r.lock, { t: "original", originalTx: "0300", originalTxid: OTHER, senderOutpoints: [] }).patch).toEqual({});
  });

  it("checking -> contribute on checks ok", () => {
    const r = apply(held("checking"), { t: "checked" });
    expect(r.patch).toEqual({ state: "contribute" });
    expect(r.screen).toBe("working");
  });

  it("check-failed: ended, never broadcast", () => {
    const r = apply(held("checking"), { t: "check-failed" });
    expect(r.patch).toEqual({ state: "ended", endKind: "check-failed" });
    expect(r.screen).toBe("ended");
    expect(r.broadcast).toBe(false);
  });

  it("contribute -> sign with the reserved coin", () => {
    const r = apply(held("contribute", { reservedOutpoint: undefined, payjoinTxid: undefined }), { t: "contributed", outpoint: COIN, payjoinTxid: PJ });
    expect(r.patch).toEqual({ state: "sign", reservedOutpoint: COIN, payjoinTxid: PJ });
    expect(r.screen).toBe("sign");
  });

  it("contributed after the sign window: fallback", () => {
    const r = apply(held("contribute", { reservedOutpoint: undefined }), { t: "contributed", outpoint: COIN, payjoinTxid: PJ }, T0 + SIGN_WINDOW_MS);
    expect(r.patch).toEqual({ state: "fallback", sent: "original", fallbackWhy: "sign-window" });
    expect(r.broadcast).toBe(true);
  });

  it("no-payjoin in contribute, sign or posting: fallback with broadcast (post-sign too-large included)", () => {
    for (const s of ["contribute", "sign", "posting"] as const) {
      const r = apply(held(s), { t: "no-payjoin", reason: "too-large" });
      expect(r.patch).toEqual({ state: "fallback", sent: "original", fallbackWhy: "other" });
      expect(r.screen).toBe("waiting");
      expect(r.broadcast).toBe(true);
    }
  });

  it("sign -> posting on signed within the window", () => {
    const r = apply(held("sign"), { t: "signed" }, T0 + SIGN_WINDOW_MS - 1);
    expect(r.patch).toEqual({ state: "posting" });
    expect(r.screen).toBe("working");
    expect(r.broadcast).toBe(false);
  });

  it("Review Focus 1: signed after the window is refused, only the move to fallback", () => {
    const r = apply(held("sign"), { t: "signed" }, T0 + SIGN_WINDOW_MS + 1);
    expect(r.patch).toEqual({ state: "fallback", sent: "original", fallbackWhy: "sign-window" });
    expect(r.broadcast).toBe(true);
  });

  it("posting -> posted with the proposal window", () => {
    const r = apply(held("posting"), { t: "posted" }, T0 + 2000);
    expect(r.patch).toEqual({ state: "posted", postedAt: T0 + 2000, proposalDeadline: T0 + 2000 + PROPOSAL_WINDOW_MS });
    expect(r.screen).toBe("waiting");
  });

  it("post-failed: fallback with broadcast", () => {
    const r = apply(held("posting"), { t: "post-failed" });
    expect(r.patch).toEqual({ state: "fallback", sent: "original", fallbackWhy: "post-failed" });
    expect(r.broadcast).toBe(true);
  });

  it("timer: sign window over gives fallback", () => {
    expect(apply(held("sign"), { t: "tick" }, T0 + SIGN_WINDOW_MS - 1).patch).toEqual({});
    const r = apply(held("sign"), { t: "tick" }, T0 + SIGN_WINDOW_MS);
    expect(r.patch).toEqual({ state: "fallback", sent: "original", fallbackWhy: "sign-window" });
    expect(r.broadcast).toBe(true);
  });

  it("timer: proposal window over gives fallback", () => {
    const l = held("posted", { postedAt: T0 + 5000, proposalDeadline: T0 + 5000 + PROPOSAL_WINDOW_MS });
    expect(apply(l, { t: "tick" }, T0 + 5000 + PROPOSAL_WINDOW_MS - 1).patch).toEqual({});
    const r = apply(l, { t: "tick" }, T0 + 5000 + PROPOSAL_WINDOW_MS);
    expect(r.patch).toEqual({ state: "fallback", sent: "original", fallbackWhy: "proposal-window" });
    expect(r.broadcast).toBe(true);
  });

  it("timer: session expiry in open gives expired, with the Original held gives fallback", () => {
    const end = T0 + SESSION_SECS * 1000;
    expect(apply(lock(), { t: "tick" }, end - 1).patch).toEqual({});
    const r = apply(lock(), { t: "tick" }, end);
    expect(r.patch).toEqual({ state: "expired" });
    expect(r.screen).toBe("expired");
    expect(r.broadcast).toBe(false);
    const h = apply(held("sign", { signDeadline: end + SIGN_WINDOW_MS }), { t: "tick" }, end);
    expect(h.patch).toEqual({ state: "fallback", sent: "original", fallbackWhy: "expired" });
    expect(h.broadcast).toBe(true);
    // In checking, expiry waits for the check result
    const c = apply(held("checking", { signDeadline: end + SIGN_WINDOW_MS }), { t: "tick" }, end);
    expect(c.patch).toEqual({});
    const ok = apply(c.lock, { t: "checked" }, end + 1);
    expect(ok.patch).toEqual({ state: "fallback", sent: "original", fallbackWhy: "expired" });
    expect(ok.broadcast).toBe(true);
  });

  it("stop in open: ended without broadcast", () => {
    const r = apply(lock(), { t: "stop" });
    expect(r.patch).toEqual({ state: "ended", endKind: "stopped" });
    expect(r.broadcast).toBe(false);
  });

  it("stop with the Original held: fallback with broadcast", () => {
    for (const s of ["contribute", "sign", "posting", "posted"] as const) {
      const r = apply(held(s), { t: "stop" });
      expect(r.patch).toEqual({ state: "fallback", sent: "original", fallbackWhy: "stopped", endKind: "stopped" });
      expect(r.broadcast).toBe(true);
    }
  });

  it("give-up in checking waits for the checks: checked broadcasts, check-failed never does", () => {
    for (const [t, endKind, why] of [["stop", "stopped", "stopped"], ["unreachable", "unreachable", "unreachable"], ["key-rejected", "key-rejected", "unreachable"]] as const) {
      const r = apply(held("checking"), { t });
      expect(r.patch).toEqual({ endKind });
      expect(r.broadcast).toBe(false);
      const ok = apply(r.lock, { t: "checked" });
      expect(ok.patch).toEqual({ state: "fallback", sent: "original", fallbackWhy: why });
      expect(ok.broadcast).toBe(true);
    }
    const stopped = apply(held("checking"), { t: "stop" }).lock;
    const failed = apply(stopped, { t: "check-failed" });
    expect(failed.patch).toEqual({ state: "ended", endKind: "check-failed" });
    expect(failed.broadcast).toBe(false);
    // Terminal now: nothing later broadcasts it
    for (const t of ["tick", "stop", "checked", "dropped", "replay-failed"] as const) {
      expect(stepReceive(failed.lock, { t }, T0 + SESSION_SECS * 1000).broadcastOriginal).toBe(false);
    }
  });

  it("checking: replay-failed ends, the sign window over ends, both without broadcast", () => {
    const r = apply(held("checking"), { t: "replay-failed" });
    expect(r.patch).toEqual({ state: "ended" });
    expect(r.broadcast).toBe(false);
    expect(apply(held("checking"), { t: "tick" }, T0 + SIGN_WINDOW_MS - 1).patch).toEqual({});
    const w = apply(held("checking"), { t: "tick" }, T0 + SIGN_WINDOW_MS);
    expect(w.patch).toEqual({ state: "ended" });
    expect(w.broadcast).toBe(false);
  });

  it("broadcast-rejected with nothing paying: ended, coin released", () => {
    const l = held("fallback", { sent: "original" });
    expect(coinsLockedReceive(l)).toBe(true);
    const r = apply(l, { t: "broadcast-rejected" });
    expect(r.patch).toEqual({ state: "ended" });
    expect(r.screen).toBe("ended");
    expect(coinsLockedReceive(r.lock)).toBe(false);
    expect(apply(held("posted"), { t: "broadcast-rejected" }).patch).toEqual({});
  });

  it("stop in confirming without an Original, then dropped: ended, no polling again", () => {
    const c = lock({ state: "confirming", watching: OTHER });
    const r = apply(c, { t: "stop" });
    expect(r.patch).toEqual({ endKind: "stopped" });
    expect(r.screen).toBe("waiting");
    const d = apply(r.lock, { t: "dropped" });
    expect(d.patch).toEqual({ state: "ended", watching: undefined });
    expect(d.broadcast).toBe(false);
  });

  it("checking: an unconfirmed sighting keeps the checks in charge", () => {
    const seen = apply(held("checking"), { t: "seen-tx", txid: OTHER, kind: "plain", confirmed: false });
    expect(seen.patch).toEqual({ watching: OTHER });
    expect(seen.screen).toBe("working");
    // dropped: nothing to fall back to before the checks
    const d = apply(seen.lock, { t: "dropped" });
    expect(d.patch).toEqual({});
    expect(d.broadcast).toBe(false);
    // check-failed still ends it, and nothing later broadcasts
    const stopped = apply(held("checking"), { t: "stop" }).lock;
    const seen2 = apply(stopped, { t: "seen-tx", txid: ORIG, kind: "fallback", confirmed: false }).lock;
    const failed = apply(seen2, { t: "check-failed" });
    expect(failed.patch).toEqual({ state: "ended", endKind: "check-failed" });
    expect(failed.broadcast).toBe(false);
    for (const t of ["dropped", "tick", "stop", "checked"] as const) {
      expect(stepReceive(failed.lock, { t }, T0 + SESSION_SECS * 1000).broadcastOriginal).toBe(false);
    }
    // A confirmed payment is still an outcome
    expect(apply(held("checking"), { t: "seen-tx", txid: OTHER, kind: "plain", confirmed: true }).lock.state).toBe("received-plain");
  });

  it("seen-tx in contribute or sign: confirming", () => {
    for (const s of ["contribute", "sign"] as const) {
      const r = apply(held(s), { t: "seen-tx", txid: ORIG, kind: "fallback", confirmed: false });
      expect(r.patch).toEqual({ state: "confirming", watching: ORIG });
      expect(r.broadcast).toBe(false);
    }
  });

  it("a re-step after a CAS conflict asks for the broadcast again (the runner's broadcast is idempotent)", () => {
    const l = held("sign");
    const a = stepReceive(l, { t: "stop" }, T0 + 1000);
    const b = stepReceive(l, { t: "stop" }, T0 + 1001);
    expect([a.broadcastOriginal, b.broadcastOriginal]).toEqual([true, true]);
    expect(b.lock).toEqual(a.lock);
  });

  it("stop in fallback marks it stopped, no second broadcast", () => {
    const r = apply(held("fallback", { sent: "original" }), { t: "stop" });
    expect(r.patch).toEqual({ endKind: "stopped" });
    expect(r.broadcast).toBe(false);
  });

  it("key-rejected and unreachable in open: ended with the kind", () => {
    expect(apply(lock(), { t: "key-rejected" }).patch).toEqual({ state: "ended", endKind: "key-rejected" });
    expect(apply(lock(), { t: "unreachable" }).patch).toEqual({ state: "ended", endKind: "unreachable" });
    const r = apply(held("posting"), { t: "unreachable" });
    expect(r.patch).toEqual({ state: "fallback", sent: "original", fallbackWhy: "unreachable" });
    expect(r.broadcast).toBe(true);
  });

  it("replay-failed: ended without an Original, fallback before the post, nothing once posted", () => {
    expect(apply(lock(), { t: "replay-failed" }).patch).toEqual({ state: "ended" });
    const r = apply(held("sign"), { t: "replay-failed" });
    expect(r.patch).toEqual({ state: "fallback", sent: "original", fallbackWhy: "other" });
    expect(r.broadcast).toBe(true);
    expect(apply(held("posted", { proposalDeadline: T0 + PROPOSAL_WINDOW_MS }), { t: "replay-failed" }).patch).toEqual({});
  });

  it("the cause of the move to fallback is stored: the sign screen's refusal, each no-payjoin reason; the first cause stays", () => {
    const refused = apply(held("sign"), { t: "stop", why: "refused" });
    expect(refused.patch).toEqual({ state: "fallback", sent: "original", fallbackWhy: "refused", endKind: "stopped" });
    expect(apply(held("sign"), { t: "stop", why: "other" }).patch.fallbackWhy).toBe("other");
    for (const reason of ["no-coin", "coin-spent", "refresh-failed", "script-type"] as const) {
      expect(apply(held("contribute"), { t: "no-payjoin", reason }).patch.fallbackWhy).toBe(reason);
    }
    // Dropped back to fallback: the cause is not rewritten
    const back = apply(held("confirming", { sent: "original", fallbackWhy: "post-failed", watching: ORIG }), { t: "dropped" });
    expect(back.lock.fallbackWhy).toBe("post-failed");
    expect(apply(held("posted", { fallbackWhy: "post-failed" }), { t: "stop" }).patch.fallbackWhy).toBeUndefined();
  });

  it("fallback -> confirming on the Original's broadcast", () => {
    const l = held("fallback", { sent: "original" });
    expect(apply(l, { t: "broadcast", txid: OTHER }).patch).toEqual({});
    const r = apply(l, { t: "broadcast", txid: ORIG });
    expect(r.patch).toEqual({ state: "confirming", watching: ORIG });
    expect(r.screen).toBe("waiting");
  });

  it("seen-tx: watching follows the last, the first confirmation decides", () => {
    let l = held("posted", { proposalDeadline: T0 + PROPOSAL_WINDOW_MS });
    let r = apply(l, { t: "seen-tx", txid: ORIG, kind: "fallback", confirmed: false });
    expect(r.patch).toEqual({ state: "confirming", watching: ORIG });
    l = r.lock;
    r = apply(l, { t: "seen-tx", txid: PJ, kind: "payjoin", confirmed: false });
    expect(r.patch).toEqual({ watching: PJ });
    l = r.lock;
    r = apply(l, { t: "seen-tx", txid: PJ, kind: "payjoin", confirmed: true });
    expect(r.patch).toEqual({ state: "received-payjoin", paidBy: PJ });
    expect(r.screen).toBe("received-payjoin");
    // Terminal: a later sighting changes nothing
    expect(apply(r.lock, { t: "seen-tx", txid: ORIG, kind: "fallback", confirmed: true }).patch).toEqual({});
  });

  it("seen-tx: the Original confirming first gives received-plain", () => {
    const l = held("confirming", { watching: PJ });
    const r = apply(l, { t: "seen-tx", txid: ORIG, kind: "fallback", confirmed: true });
    expect(r.patch).toEqual({ state: "received-plain", watching: ORIG, paidBy: ORIG });
    expect(r.screen).toBe("received-plain");
  });

  it("a late Payjoin after a stop still counts as payjoin", () => {
    const l = held("fallback", { sent: "original", endKind: "stopped" });
    const r = apply(l, { t: "seen-tx", txid: PJ, kind: "payjoin", confirmed: true });
    expect(r.lock.state).toBe("received-payjoin");
  });

  it("open: a plain payment gives confirming then received-plain", () => {
    let r = apply(lock(), { t: "seen-tx", txid: OTHER, kind: "plain", confirmed: false });
    expect(r.patch).toEqual({ state: "confirming", watching: OTHER });
    expect(r.screen).toBe("waiting");
    r = apply(r.lock, { t: "seen-tx", txid: OTHER, kind: "plain", confirmed: true });
    expect(r.patch).toEqual({ state: "received-plain", paidBy: OTHER });
  });

  it("dropped: back to fallback with the Original, back to open without", () => {
    const r = apply(held("confirming", { sent: "original", watching: ORIG }), { t: "dropped" });
    expect(r.patch).toEqual({ state: "fallback", watching: undefined });
    expect(r.broadcast).toBe(true);
    const p = apply(lock({ state: "confirming", watching: OTHER }), { t: "dropped" });
    expect(p.patch).toEqual({ state: "open", watching: undefined });
    expect(p.broadcast).toBe(false);
    expect(apply(lock({ state: "confirming", watching: OTHER }), { t: "dropped" }, T0 + SESSION_SECS * 1000).patch)
      .toEqual({ state: "expired", watching: undefined });
  });

  it("seenAt clears on a screen change only", () => {
    expect(apply(held("sign", { seenAt: T0 }), { t: "signed" }).patch).toEqual({ state: "posting", seenAt: undefined });
    expect(apply(lock({ state: "confirming", watching: OTHER, seenAt: T0 }), { t: "seen-tx", txid: PJ, kind: "plain", confirmed: false }).patch)
      .toEqual({ watching: PJ });
  });

  it("coinsLockedReceive", () => {
    expect(coinsLockedReceive(lock())).toBe(false);
    for (const s of ["sign", "posting", "posted"] as const) expect(coinsLockedReceive(held(s))).toBe(true);
    expect(coinsLockedReceive(held("fallback", { sent: "original" }))).toBe(true);
    expect(coinsLockedReceive(held("confirming", { watching: PJ }))).toBe(true);
    expect(coinsLockedReceive(held("received-payjoin"))).toBe(false);
    expect(coinsLockedReceive(held("received-plain"))).toBe(false);
    expect(coinsLockedReceive(apply(held("sign"), { t: "stop" }).lock)).toBe(false);
  });

  it("isReceiveOutcome", () => {
    const yes = ["received-payjoin", "received-plain", "ended", "expired"] as const;
    const no = ["connecting", "open", "working", "sign", "waiting"] as const;
    for (const s of yes) expect(isReceiveOutcome(s)).toBe(true);
    for (const s of no) expect(isReceiveOutcome(s)).toBe(false);
  });
});
