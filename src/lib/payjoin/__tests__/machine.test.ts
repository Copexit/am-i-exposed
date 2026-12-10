import { describe, expect, it } from "vitest";
import * as btc from "@scure/btc-signer";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import type { PayjoinLock } from "../store";
import { coinsLocked, DROP_AFTER_MS, screenOf, step, type PjEvent } from "../machine";

const T0 = 1_700_000_000_000;
const PUB = hexToBytes("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");

/** A raw transaction and its txid (the machine reads the txid from the signed Payjoin). */
function rawTx(amount = 40_000n): { hex: string; txid: string } {
  const tx = new btc.Transaction({ allowUnknownOutputs: true });
  tx.addInput({ txid: "c".repeat(64), index: 0 });
  tx.addOutput({ script: btc.p2wpkh(PUB).script, amount });
  return { hex: bytesToHex(tx.toBytes(true, false)), txid: tx.id };
}

function lock(over: Partial<PayjoinLock> = {}): PayjoinLock {
  return {
    id: "s1", network: "signet", outpoints: [`${"c".repeat(64)}:0`],
    recipient: { address: "tb1qrecipient", amount: 10_000 },
    mailboxHash: "ab".repeat(32), originalTx: "0200", originalTxid: "0".repeat(64),
    state: "waiting", createdAt: T0, expiresAt: T0 + 86_400_000, updatedAt: T0, attemptedAt: T0,
    ...over,
  };
}
const PJ = "1".repeat(64);
const OTHER = "2".repeat(64);
const apply = (l: PayjoinLock, e: PjEvent, now = T0 + 1000) => {
  const r = step(l, e, now);
  return { lock: { ...l, ...r.lock }, patch: r.lock, screen: r.screen };
};

describe("payjoin session machine", () => {
  it("waiting: posted, waiting and transient change nothing", () => {
    for (const t of ["posted", "waiting", "transient"] as const) {
      expect(step(lock(), { t }, T0 + 1)).toEqual({ lock: {}, screen: "waiting" });
    }
  });

  it("attempt marks the first POST attempt once", () => {
    const l = lock({ attemptedAt: undefined });
    expect(step(l, { t: "attempt" }, T0 + 5).lock).toEqual({ attemptedAt: T0 + 5 });
    expect(step(lock(), { t: "attempt" }, T0 + 5).lock).toEqual({});
  });

  it("waiting -> proposal -> check", () => {
    expect(step(lock(), { t: "proposal", psbt: "cHNidP8=" }, T0)).toEqual({ lock: { state: "proposal" }, screen: "check" });
  });

  it("fatal after the first POST attempt -> stop screen, coins stay locked", () => {
    const r = apply(lock(), { t: "fatal", error: "x" });
    expect(r.patch).toEqual({ state: "stopped", stopKind: "stop", closed: true });
    expect(r.screen).toBe("stop");
    expect(coinsLocked(r.lock)).toBe(true);
  });

  it("fatal before the first POST attempt -> not sent: stop screen, coins free", () => {
    const r = apply(lock({ attemptedAt: undefined }), { t: "fatal", error: "x" });
    expect(r.patch).toEqual({ state: "stopped", stopKind: "not-sent" });
    expect(r.screen).toBe("stop");
    expect(coinsLocked(r.lock)).toBe(false);
    // Nothing to wait for
    expect(step(r.lock, { t: "keep-waiting" }, T0 + 2000).lock).toEqual({});
  });

  it("expiry while waiting -> expired, stop screen; keep waiting refused", () => {
    const r = apply(lock(), { t: "expired" });
    expect(r.patch).toEqual({ state: "expired" });
    expect(r.screen).toBe("stop");
    expect(step(r.lock, { t: "keep-waiting" }, T0 + 2000).lock).toEqual({});
    expect(apply(r.lock, { t: "cancel-in-wallet" }).screen).toBe("watching");
  });

  it("replay failure -> stop", () => {
    expect(step(lock(), { t: "replay-failed" }, T0)).toEqual({ lock: { state: "stopped", stopKind: "stop" }, screen: "stop" });
  });

  it("signed stores payjoinTxid from the finalized tx; proposal -> signed -> send", () => {
    const tx = rawTx();
    const r = apply(lock({ state: "proposal" }), { t: "signed", tx: tx.hex });
    expect(r.patch).toEqual({ state: "signed", payjoinTxid: tx.txid });
    expect(r.screen).toBe("send");
    // Not before a proposal
    expect(step(lock(), { t: "signed", tx: tx.hex }, T0).lock).toEqual({});
  });

  it("broadcast of the Payjoin or the original -> confirming", () => {
    const pj = apply(lock({ state: "signed", payjoinTxid: PJ }), { t: "broadcast", txid: PJ });
    expect(pj.patch).toEqual({ state: "confirming", sent: "payjoin" });
    expect(pj.screen).toBe("paid-payjoin");
    const orig = apply(lock({ state: "stopped", stopKind: "stop" }), { t: "broadcast", txid: "0".repeat(64) });
    expect(orig.patch).toMatchObject({ state: "confirming", sent: "original" });
    expect(orig.screen).toBe("paid-fallback");
    expect(step(lock(), { t: "broadcast", txid: OTHER }, T0).lock).toEqual({});
  });

  it("spent by the Payjoin in any state -> confirming / paid-payjoin (reload between broadcast and the confirming write)", () => {
    for (const state of ["waiting", "proposal", "signed", "stopped", "expired"] as const) {
      const r = apply(lock({ state, payjoinTxid: PJ }), { t: "spent", by: "payjoin", confirmed: false });
      expect(r.lock.state).toBe("confirming");
      expect(r.lock.sent).toBe("payjoin");
      expect(r.screen).toBe("paid-payjoin");
    }
    expect(apply(lock({ state: "confirming", sent: "payjoin", payjoinTxid: PJ }), { t: "spent", by: "payjoin", confirmed: true }).lock.state).toBe("paid-payjoin");
  });

  it("spent by the original: confirming it (coins locked) until confirmed, then paid-fallback; expired too", () => {
    for (const state of ["waiting", "proposal", "signed", "stopped", "expired"] as const) {
      const r = apply(lock({ state, stopKind: state === "stopped" ? "stop" : undefined }), { t: "spent", by: "original", confirmed: false });
      expect(r.lock).toMatchObject({ state: "confirming", sent: "original" });
      expect(r.screen).toBe("paid-fallback");
      expect(coinsLocked(r.lock)).toBe(true);
    }
    expect(apply(lock(), { t: "spent", by: "original", confirmed: true }).lock.state).toBe("paid-fallback");
    // Already paid: an unconfirmed sighting moves nothing
    expect(step(lock({ state: "paid-fallback" }), { t: "spent", by: "original", confirmed: false }, T0).lock).toEqual({});
    const sent = apply(lock({ state: "confirming", sent: "original" }), { t: "spent", by: "original", confirmed: false });
    expect(sent.patch).toEqual({});
    expect(sent.screen).toBe("paid-fallback");
    expect(apply(sent.lock, { t: "spent", by: "original", confirmed: true }).lock.state).toBe("paid-fallback");
    // Payjoin sent, original confirmed instead
    expect(apply(lock({ state: "confirming", sent: "payjoin", payjoinTxid: PJ }), { t: "spent", by: "original", confirmed: true }).lock.state).toBe("paid-fallback");
  });

  it("spent by another transaction -> spent-elsewhere; coins stay locked until that spend confirms", () => {
    for (const state of ["waiting", "confirming", "stopped"] as const) {
      const r = apply(lock({ state }), { t: "spent", by: "other", txid: OTHER, confirmed: false });
      expect(r.lock.state).toBe("stopped");
      expect(r.lock.spentTxid).toBe(OTHER);
      expect(r.screen).toBe("spent-elsewhere");
      expect(coinsLocked(r.lock)).toBe(true);
      expect(step(r.lock, { t: "keep-waiting" }, T0 + 2000).lock).toEqual({});
      const c = apply(r.lock, { t: "spent", by: "other", txid: OTHER, confirmed: true });
      expect(c.screen).toBe("spent-elsewhere");
      expect(coinsLocked(c.lock)).toBe(false);
    }
    expect(coinsLocked(apply(lock(), { t: "spent", by: "other", txid: OTHER, confirmed: true }).lock)).toBe(false);
  });

  it("an unconfirmed other spend that drops (two misses 10 minutes apart) -> back to the stop screen", () => {
    const r = apply(lock(), { t: "spent", by: "other", txid: OTHER, confirmed: false }).lock;
    const first = apply(r, { t: "miss" }, T0);
    expect(first.patch).toEqual({ missedAt: T0 });
    expect(first.screen).toBe("spent-elsewhere");
    expect(step(first.lock, { t: "miss" }, T0 + DROP_AFTER_MS - 1).lock).toEqual({});
    const dropped = apply(first.lock, { t: "miss" }, T0 + DROP_AFTER_MS);
    expect(dropped.screen).toBe("stop");
    expect(dropped.lock.spentTxid).toBeUndefined();
    expect(coinsLocked(dropped.lock)).toBe(true);
    // A confirmed other spend never drops
    const conf = apply(r, { t: "spent", by: "other", txid: OTHER, confirmed: true }).lock;
    expect(step(conf, { t: "miss" }, T0).lock).toEqual({});
  });

  it("a never-POSTed session whose dropped other spend used its coins goes back to not-sent", () => {
    const ns = apply(lock({ attemptedAt: undefined }), { t: "fatal", error: "x" }).lock;
    expect(ns.stopKind).toBe("not-sent");
    const r = apply(ns, { t: "spent", by: "other", txid: OTHER, confirmed: false }).lock;
    const d = apply(r, { t: "dropped" }).lock;
    expect(d.stopKind).toBe("not-sent");
    expect(coinsLocked(d)).toBe(false);
  });

  it("spent by the Payjoin before act(signed) stored it: payjoinTxid is recorded from the spend", () => {
    const r = apply(lock({ state: "proposal" }), { t: "spent", by: "payjoin", txid: PJ, confirmed: false });
    expect(r.lock).toMatchObject({ state: "confirming", sent: "payjoin", payjoinTxid: PJ });
  });

  it("a fatal engine error closes the session: Keep waiting is refused from then on", () => {
    const r = apply(lock(), { t: "fatal", error: "x" });
    expect(r.lock.closed).toBe(true);
    expect(step(r.lock, { t: "keep-waiting" }, T0 + 2000).lock).toEqual({});
    const w = apply(r.lock, { t: "cancel-in-wallet" });
    expect(step(w.lock, { t: "keep-waiting" }, T0 + 2000).lock).toEqual({});
  });

  it("a repeated chain observation writes nothing", () => {
    const l = apply(lock({ payjoinTxid: PJ }), { t: "spent", by: "payjoin", confirmed: false }).lock;
    expect(step(l, { t: "spent", by: "payjoin", confirmed: false }, T0 + 5000).lock).toEqual({});
  });

  it("confirming: one miss is not a drop; a second miss 10 minutes later is -> stop", () => {
    const c = lock({ state: "confirming", sent: "payjoin", payjoinTxid: PJ });
    const first = apply(c, { t: "miss" }, T0);
    expect(first.patch).toEqual({ missedAt: T0 });
    expect(first.screen).toBe("paid-payjoin");
    expect(step(first.lock, { t: "miss" }, T0 + DROP_AFTER_MS - 1).lock).toEqual({});
    const dropped = apply(first.lock, { t: "miss" }, T0 + DROP_AFTER_MS);
    expect(dropped.lock.state).toBe("stopped");
    expect(dropped.lock.sent).toBeUndefined();
    expect(dropped.screen).toBe("stop");
    // Seen again in between: the count starts over
    expect(apply(first.lock, { t: "spent", by: "payjoin", confirmed: false }).lock.missedAt).toBeUndefined();
  });

  it("confirming + dropped -> stop", () => {
    expect(apply(lock({ state: "confirming", sent: "payjoin" }), { t: "dropped" }).screen).toBe("stop");
    expect(step(lock(), { t: "dropped" }, T0).lock).toEqual({});
  });

  it("stop, keep waiting and cancel in my wallet", () => {
    for (const state of ["waiting", "proposal", "signed"] as const) {
      expect(apply(lock({ state }), { t: "stop" }).screen).toBe("stop");
    }
    const stopped = apply(lock(), { t: "stop" }).lock;
    expect(apply(stopped, { t: "keep-waiting" }).patch).toEqual({ state: "waiting", stopKind: undefined });
    const watching = apply(stopped, { t: "cancel-in-wallet" });
    expect(watching.screen).toBe("watching");
    expect(coinsLocked(watching.lock)).toBe(true);
    expect(apply(watching.lock, { t: "spent", by: "other", confirmed: false }).screen).toBe("spent-elsewhere");
    // Not once broadcast
    expect(step(lock({ state: "confirming", sent: "payjoin" }), { t: "stop" }, T0).lock).toEqual({});
    // A proposal after Stop does not move the state
    expect(step(stopped, { t: "proposal", psbt: "x" }, T0).lock).toEqual({});
  });

  it("a lock without progress shows the stop screen", () => {
    expect(screenOf(lock(), false)).toBe("stop");
    expect(screenOf(lock({ state: "proposal" }), false)).toBe("stop");
    expect(screenOf(lock({ state: "confirming", sent: "payjoin" }), false)).toBe("paid-payjoin");
  });

  it("seenAt survives while the screen stays, and is cleared when it changes", () => {
    const seen = lock({ state: "confirming", sent: "payjoin", payjoinTxid: PJ, seenAt: T0 });
    expect(step(seen, { t: "spent", by: "payjoin", confirmed: true }, T0).lock).toEqual({ state: "paid-payjoin" });
    expect(step(lock({ state: "stopped", stopKind: "stop", seenAt: T0 }), { t: "keep-waiting" }, T0).lock).toMatchObject({ state: "waiting", seenAt: undefined });
  });
});
