// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as btc from "@scure/btc-signer";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import { toBase64 } from "@/lib/wallet/psbt-builder";
import { deleteIdb } from "@/lib/platform";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import type { MempoolOutspend } from "@/lib/api/types";
import { PayjoinEngineError, type PayjoinEngine } from "../engine";
import type { HttpReq, Processed } from "../types";
import { payjoinStore, type PayjoinLock, type PayjoinProgress, type PayjoinStore } from "../store";
import { coinsLocked, DROP_AFTER_MS, type PjScreen } from "../machine";
import { applyEvent, loadRecord, runSession, type RunnerDeps } from "../runner";
import { RELAYS as PAYJOIN_RELAYS } from "../relays";
import { createFakeEngine } from "./fake-engine";

const T0 = 1_700_000_000_000;
const PARENT_A = "a".repeat(64);
const PARENT_B = "b".repeat(64);
const ORIGINAL = "0".repeat(64);
const PJ = "1".repeat(64);
const OTHER = "2".repeat(64);
const PUB = hexToBytes("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");

function proposalPsbt(): string {
  const tx = new btc.Transaction();
  tx.addInput({ txid: PARENT_A, index: 0, witnessUtxo: { script: btc.p2wpkh(PUB).script, amount: 50_000n } });
  tx.addOutput({ script: btc.p2wpkh(PUB).script, amount: 40_000n });
  return toBase64(tx.toPSBT(0));
}

function session(over: Partial<PayjoinLock> = {}, pover: Partial<PayjoinProgress> = {}): { lock: PayjoinLock; progress: PayjoinProgress } {
  return {
    lock: {
      id: "s1", network: "signet", outpoints: [`${PARENT_A}:0`],
      recipient: { address: "tb1qrecipient", amount: 10_000 },
      mailboxHash: "ab".repeat(32), originalTx: "0200", originalTxid: ORIGINAL,
      state: "waiting", createdAt: T0, expiresAt: T0 + 86_400_000, updatedAt: T0,
      ...over,
    },
    progress: {
      id: "s1", uri: "bitcoin:tb1qrecipient?pj=https://example.invalid/AB", relay: PAYJOIN_RELAYS[0]!,
      options: { feeContribution: 100, changeIndex: 1, lockOutput: true, feeRate: 2 },
      inputs: [{ outpoint: `${PARENT_A}:0`, chain: 0, index: 3, value: 50_000 }],
      changeIndex: 1, events: ["start"], engineVersion: "1",
      ...pover,
    },
  };
}

type PollAnswer = Partial<Processed> & { outcome: Processed["outcome"] };

/**
 * Simulated engine: posting until a "posted" event is stored, then polling. Its
 * memory (live sessions, pending requests) is lost with the object, like a reload.
 */
function simEngine(polls: PollAnswer[] = [], hooks: { onProcess?: () => Promise<void> } = {}) {
  const live = new Map<string, "posting" | "polling" | "closed">();
  const pending = new Map<string, "post" | "poll">();
  let n = 0;
  const calls = { resume: 0 };
  const engine: PayjoinEngine = createFakeEngine({
    async resume(id, events) {
      calls.resume++;
      const st = events.includes("closed") ? "closed" : events.includes("posted") ? "polling" : "posting";
      live.set(id, st);
      return st;
    },
    async nextRequest(id, relay): Promise<HttpReq> {
      const st = live.get(id);
      if (!st) throw new PayjoinEngineError("unknown-session", "gone");
      if (st === "closed") throw new PayjoinEngineError("closed", "closed");
      const kind = st === "posting" ? "post" : "poll";
      const reqId = `r${n++}`;
      pending.set(reqId, kind);
      return { reqId, url: `${relay}/${kind}`, bodyB64: "", contentType: "message/ohttp-req" };
    },
    async processResponse(id, reqId, status): Promise<Processed> {
      if (!live.has(id)) throw new PayjoinEngineError("unknown-session", "gone");
      const kind = pending.get(reqId);
      pending.delete(reqId);
      await hooks.onProcess?.();
      const base = { eventsAppended: [], proposalPsbtB64: null, error: null, relaySuspect: false };
      if (status !== 200) return { ...base, outcome: "transient" };
      if (kind === "post") {
        live.set(id, "polling");
        return { ...base, outcome: "posted", eventsAppended: ["posted"] };
      }
      const a = polls.shift() ?? { outcome: "waiting" };
      if (a.outcome === "proposal" || a.outcome === "fatal") live.set(id, "closed");
      return { ...base, ...a };
    },
  });
  return { engine, calls };
}

interface Harness {
  deps: RunnerDeps;
  posts: string[];
  sleeps: number[];
  outspendCalls: [BitcoinNetwork, string][];
  clock: { now: number };
  ctrl: AbortController;
}

function harness(store: PayjoinStore, engine: PayjoinEngine, over: Partial<RunnerDeps> & {
  outs?: Record<string, MempoolOutspend[]>; status?: Record<string, "not-found" | "error" | "confirmed" | "mempool">; sleepBudget?: number;
} = {}): Harness {
  const ctrl = new AbortController();
  const clock = { now: T0 + 1000 };
  const posts: string[] = [];
  const sleeps: number[] = [];
  const outspendCalls: [BitcoinNetwork, string][] = [];
  const budget = over.sleepBudget ?? 50;
  const deps: RunnerDeps = {
    engine, store,
    relayPost: async (req) => { posts.push(req.url); return { status: 200, bodyB64: "" }; },
    outspends: async (network, txid) => { outspendCalls.push([network, txid]); return over.outs?.[txid] ?? [{ spent: false }, { spent: false }]; },
    txStatus: async (_n, txid) => over.status?.[txid] ?? "not-found",
    now: () => clock.now,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.now += ms;
      if (sleeps.length >= budget) ctrl.abort();
    },
    visible: () => true,
    ...over,
  };
  return { deps, posts, sleeps, outspendCalls, clock, ctrl };
}

/** Runs the session until `until` holds for a yielded state (then aborts) or the runner stops. */
async function drive(id: string, h: Harness, until: (s: { lock: PayjoinLock; screen: PjScreen }) => boolean = () => false) {
  const seen: { lock: PayjoinLock; screen: PjScreen }[] = [];
  for await (const s of runSession(id, h.deps, h.ctrl.signal)) {
    seen.push(s);
    if (until(s) || seen.length > 300) {
      h.ctrl.abort();
      break;
    }
  }
  return seen;
}

const store = payjoinStore();
const record = async (id = "s1") => (await loadRecord(store, id))!;

beforeEach(async () => {
  vi.stubEnv("NEXT_PUBLIC_DESKTOP", "");
  await deleteIdb("aie-payjoin");
});

describe("runSession: relay loop", () => {
  it("happy path: attempt written before the first relayPost, posts once, polls back to back, stores the proposal", async () => {
    await store.create(session());
    const { engine } = simEngine([{ outcome: "waiting" }, { outcome: "waiting" }, { outcome: "proposal", proposalPsbtB64: proposalPsbt(), eventsAppended: ["got-proposal"] }]);
    const h = harness(store, engine);
    const relayPost = h.deps.relayPost;
    h.deps.relayPost = async (req) => {
      if (h.posts.length === 0) expect((await record()).lock.attemptedAt).toBeDefined();
      return relayPost(req);
    };
    const seen = await drive("s1", h, (s) => s.screen === "check");
    expect(seen[0]!.screen).toBe("waiting");
    // Exactly one POST, then only polls ("waiting" answers yield nothing, so it runs to the sleep budget)
    expect(h.posts[0]).toMatch(/\/post$/);
    expect(h.posts.filter((u) => u.endsWith("/post"))).toHaveLength(1);
    expect(h.posts.length).toBeGreaterThanOrEqual(4);
    // Long-poll: no sleep after a waiting answer
    expect(h.sleeps.filter((ms) => ms >= 2000)).toEqual([]);
    const r = await record();
    expect(r.lock.state).toBe("proposal");
    expect(r.progress!.events).toEqual(["start", "posted", "got-proposal"]);
    expect(r.progress!.proposal).toBeTruthy();
  });

  it("crash after the lock write: resume posts once", async () => {
    // The attempt was written, the POST answer never stored
    await store.create(session({ attemptedAt: T0 }, { events: ["start"] }));
    const { engine, calls } = simEngine();
    const h = harness(store, engine);
    await drive("s1", h, () => h.posts.length >= 4);
    expect(calls.resume).toBe(1);
    // Exactly one POST, then only polls ("waiting" answers yield nothing, so it runs to the sleep budget)
    expect(h.posts[0]).toMatch(/\/post$/);
    expect(h.posts.filter((u) => u.endsWith("/post"))).toHaveLength(1);
    expect(h.posts.length).toBeGreaterThanOrEqual(4);
  });

  it("crash after the POST: resume polls, no second POST", async () => {
    await store.create(session());
    const a = harness(store, simEngine().engine);
    // Stops at the first yield after the POST: the "posted" event is written, then the tab "reloads"
    await drive("s1", a, () => a.posts.length === 1);
    expect(a.posts[0]).toMatch(/\/post$/);
    const after = await record();
    expect(after.progress!.events).toContain("posted");
    const b = harness(store, simEngine().engine);
    await drive("s1", b, () => b.posts.length >= 2);
    expect(b.posts.every((u) => u.endsWith("/poll"))).toBe(true);
  });

  it("transient: backoff 2 s doubling to 60 s; switches relay after 3 transients and persists it", async () => {
    await store.create(session({ attemptedAt: T0 }, { events: ["start", "posted"] }));
    const { engine } = simEngine(Array.from({ length: 8 }, () => ({ outcome: "transient" as const })));
    const h = harness(store, engine);
    await drive("s1", h, () => h.posts.length >= 8);
    expect(h.sleeps.slice(0, 7)).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    const hosts = h.posts.map((u) => new URL(u).host);
    expect(new Set(hosts.slice(0, 3)).size).toBe(1);
    expect(hosts[3]).not.toBe(hosts[0]);
    expect(hosts[6]).not.toBe(hosts[3]);
    expect((await record()).progress!.relay).toBe(`https://${hosts[7]}`);
  });

  it("a relay-suspect transient switches the relay at once", async () => {
    await store.create(session({ attemptedAt: T0 }, { events: ["start", "posted"] }));
    const { engine } = simEngine([{ outcome: "transient", relaySuspect: true }]);
    const h = harness(store, engine);
    await drive("s1", h, () => h.posts.length >= 2);
    expect(new URL(h.posts[1]!).host).not.toBe(new URL(h.posts[0]!).host);
  });

  it("expiry while waiting: stop screen, no relay request", async () => {
    await store.create(session({ expiresAt: T0 + 10 }));
    const h = harness(store, simEngine().engine);
    const seen = await drive("s1", h, (s) => s.screen === "stop");
    expect(seen.at(-1)!.lock.state).toBe("expired");
    expect(h.posts).toEqual([]);
  });

  it("replay failure: stop", async () => {
    await store.create(session());
    const engine = createFakeEngine({ resume: () => Promise.reject(new PayjoinEngineError("replay", "bad events")) });
    const h = harness(store, engine);
    const seen = await drive("s1", h, (s) => s.screen === "stop");
    expect(seen.at(-1)!.lock.state).toBe("stopped");
    expect(h.posts).toEqual([]);
  });

  it("a fatal answer after the POST: stop", async () => {
    await store.create(session({ attemptedAt: T0 }, { events: ["start", "posted"] }));
    const h = harness(store, simEngine([{ outcome: "fatal", error: "rejected", eventsAppended: ["closed"] }]).engine);
    const seen = await drive("s1", h, (s) => s.screen === "stop");
    expect(seen.at(-1)!.lock.stopKind).toBe("stop");
    expect((await record()).progress!.events).toContain("closed");
  });

  it("unknown-session: resumes and retries once", async () => {
    await store.create(session());
    const sim = simEngine();
    let dropped = false;
    const engine: PayjoinEngine = {
      ...sim.engine,
      nextRequest: async (id, relay) => {
        if (!dropped) {
          dropped = true;
          throw new PayjoinEngineError("unknown-session", "worker restarted");
        }
        return sim.engine.nextRequest(id, relay);
      },
    };
    const h = harness(store, engine);
    await drive("s1", h, () => h.posts.length >= 1);
    expect(sim.calls.resume).toBe(2);
    expect(h.posts).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
  });

  it("a non-engine error (native panic) is transient: resume on the next cycle", async () => {
    await store.create(session());
    const sim = simEngine();
    let thrown = false;
    const engine: PayjoinEngine = {
      ...sim.engine,
      nextRequest: async (id, relay) => {
        if (!thrown) {
          thrown = true;
          throw new Error("invoke panicked");
        }
        return sim.engine.nextRequest(id, relay);
      },
    };
    const h = harness(store, engine);
    await drive("s1", h, () => h.posts.length >= 1);
    expect(h.sleeps[0]).toBe(2000);
    expect(sim.calls.resume).toBe(2);
  });

  it("hidden tab: no relay request", async () => {
    await store.create(session());
    const h = harness(store, simEngine().engine, { visible: () => false, sleepBudget: 5 });
    await drive("s1", h);
    expect(h.posts).toEqual([]);
    expect(h.sleeps.length).toBe(5);
  });

  it("two writers racing (Stop vs proposal): one wins by conflict, the other re-evaluates, nothing lost", async () => {
    await store.create(session({ attemptedAt: T0 }, { events: ["start", "posted"] }));
    const sim = simEngine([{ outcome: "proposal", proposalPsbtB64: proposalPsbt(), eventsAppended: ["got-proposal"] }], {
      // Another tab presses Stop while the proposal is on its way
      onProcess: async () => { await applyEvent(store, "s1", { t: "stop" }, T0 + 2000); },
    });
    const h = harness(store, sim.engine, { sleepBudget: 3 });
    await drive("s1", h);
    const r = await record();
    expect(r.lock.state).toBe("stopped");
    expect(r.progress!.events).toEqual(["start", "posted", "got-proposal"]);
    expect(r.progress!.proposal).toBeTruthy();
    // Keep waiting brings the stored proposal back
    await applyEvent(store, "s1", { t: "keep-waiting" }, T0 + 3000);
    const h2 = harness(store, simEngine().engine, { sleepBudget: 3 });
    const seen = await drive("s1", h2, (s) => s.screen === "check");
    expect(seen.at(-1)!.screen).toBe("check");
    expect(h2.posts).toEqual([]);
  });

  it("applyEvent with a stale record re-evaluates on conflict (proposal first, then Stop)", async () => {
    await store.create(session({ attemptedAt: T0 }));
    const stale = await record();
    await applyEvent(store, "s1", { t: "proposal", psbt: proposalPsbt() }, T0 + 1);
    const out = await applyEvent(store, "s1", { t: "stop" }, T0 + 2, stale);
    expect(out!.lock.state).toBe("stopped");
    expect((await record()).progress!.proposal).toBeTruthy();
  });

  it("signed stores the finalized tx and payjoinTxid in one write", async () => {
    await store.create(session({ state: "proposal", attemptedAt: T0 }, { proposal: proposalPsbt() }));
    const tx = new btc.Transaction({ allowUnknownOutputs: true });
    tx.addInput({ txid: PARENT_A, index: 0 });
    tx.addOutput({ script: btc.p2wpkh(PUB).script, amount: 40_000n });
    const hex = Buffer.from(tx.toBytes(true, false)).toString("hex");
    await applyEvent(store, "s1", { t: "signed", tx: hex }, T0 + 1);
    const r = await record();
    expect(r.lock.payjoinTxid).toBe(tx.id);
    expect(r.progress!.signedPayjoin).toBe(hex);
  });
});

describe("runSession: chain watch", () => {
  const spentBy = (txid: string, confirmed = false): MempoolOutspend[] => [{ spent: true, txid, vin: 0, status: { confirmed } }];

  it("outspends by the original: confirming it while unconfirmed, paid-fallback once confirmed", async () => {
    await store.create(session());
    const h = harness(store, simEngine().engine, { outs: { [PARENT_A]: spentBy(ORIGINAL) } });
    const seen = await drive("s1", h, (s) => s.screen === "paid-fallback");
    expect(seen.at(-1)!.lock).toMatchObject({ state: "confirming", sent: "original" });
    expect(h.posts).toEqual([]);
    const h2 = harness(store, simEngine().engine, { outs: { [PARENT_A]: spentBy(ORIGINAL, true) } });
    const seen2 = await drive("s1", h2, (s) => s.lock.state === "paid-fallback");
    expect(seen2.at(-1)!.screen).toBe("paid-fallback");
  });

  it("stopped session: the original seen unconfirmed, then missing twice 10 minutes apart -> stop", async () => {
    await store.create(session({ state: "stopped", stopKind: "stop" }));
    let calls = 0;
    const h = harness(store, simEngine().engine, {
      sleepBudget: 30,
      outspends: async () => (calls++ === 0 ? spentBy(ORIGINAL) : [{ spent: false }]),
    });
    let n = 0;
    const seen = await drive("s1", h, (s) => n++ > 0 && s.lock.state === "stopped");
    expect(seen.some((s) => s.lock.state === "confirming" && s.lock.sent === "original")).toBe(true);
    const first = seen.find((s) => s.lock.missedAt !== undefined)!;
    expect(first.screen).toBe("paid-fallback");
    expect(seen.at(-1)!.screen).toBe("stop");
    expect(h.clock.now - first.lock.missedAt!).toBeGreaterThanOrEqual(DROP_AFTER_MS);
  });

  it("a seen not-sent session is removed without a confirmation; nothing was POSTed, so the request is free again", async () => {
    await store.create(session({ state: "stopped", stopKind: "not-sent", seenAt: T0 }));
    const h = harness(store, simEngine().engine, { sleepBudget: 3 });
    await drive("s1", h);
    expect(await loadRecord(store, "s1")).toBeNull();
    expect(await store.isMailboxUsed("ab".repeat(32))).toBe(false);
  });

  it("outspends by the Payjoin: paid-payjoin once confirmed", async () => {
    await store.create(session({ state: "confirming", sent: "payjoin", payjoinTxid: PJ }));
    const h = harness(store, simEngine().engine, { outs: { [PARENT_A]: spentBy(PJ, true) } });
    const seen = await drive("s1", h, (s) => s.lock.state === "paid-payjoin");
    expect(seen.at(-1)!.screen).toBe("paid-payjoin");
  });

  it("reload between broadcast and the confirming write: outspends by payjoinTxid -> confirming, not spent-elsewhere", async () => {
    await store.create(session({ state: "signed", payjoinTxid: PJ }, { proposal: proposalPsbt() }));
    const h = harness(store, simEngine().engine, { outs: { [PARENT_A]: spentBy(PJ) } });
    const seen = await drive("s1", h, (s) => s.lock.state === "confirming");
    expect(seen.at(-1)!.screen).toBe("paid-payjoin");
  });

  it("an unconfirmed other spend keeps the coins locked; it dropping (two misses 10 minutes apart) returns to the stop screen", async () => {
    await store.create(session({ attemptedAt: T0 }));
    let calls = 0;
    const h = harness(store, simEngine().engine, {
      sleepBudget: 40,
      outspends: async () => (calls++ === 0 ? spentBy(OTHER) : [{ spent: false }]),
    });
    const seen = await drive("s1", h, (s) => s.screen === "stop");
    const other = seen.find((s) => s.screen === "spent-elsewhere")!;
    expect(other.lock.spentTxid).toBe(OTHER);
    expect(coinsLocked(other.lock)).toBe(true);
    const first = seen.find((s) => s.lock.missedAt !== undefined)!;
    expect(first.screen).toBe("spent-elsewhere");
    expect(seen.at(-1)!.screen).toBe("stop");
    expect(h.clock.now - first.lock.missedAt!).toBeGreaterThanOrEqual(DROP_AFTER_MS);
  });

  it("an unconfirmed other spend still in the mempool (outspends lagging) is no drop", async () => {
    await store.create(session({ state: "stopped", stopKind: "spent-elsewhere", spentTxid: OTHER }));
    const h = harness(store, simEngine().engine, { status: { [OTHER]: "mempool" }, sleepBudget: 20 });
    const seen = await drive("s1", h);
    expect(seen.every((s) => s.screen === "spent-elsewhere" && s.lock.missedAt === undefined)).toBe(true);
  });

  it("the Payjoin broadcast elsewhere before act(signed): its txid matches the stored proposal, so it is the Payjoin (P2SH-P2WPKH own input)", async () => {
    const redeem = btc.p2wpkh(PUB).script;
    const nested = btc.p2sh(btc.p2wpkh(PUB));
    const ownScriptSig = btc.Script.encode([redeem]);
    const witness = [new Uint8Array(71).fill(1), PUB];
    // Signed original: the own input with its scriptSig
    const orig = new btc.Transaction({ allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
    orig.addOutput({ script: btc.p2wpkh(PUB).script, amount: 40_000n });
    orig.addInput({ txid: PARENT_A, index: 0, finalScriptSig: ownScriptSig, finalScriptWitness: witness });
    // Proposal: own input unsigned, the recipient's input finalized (native segwit)
    const prop = new btc.Transaction({ allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
    prop.addOutput({ script: btc.p2wpkh(PUB).script, amount: 70_000n });
    prop.addInput({ txid: PARENT_A, index: 0, witnessUtxo: { script: nested.script, amount: 50_000n } });
    prop.addInput({ txid: PARENT_B, index: 1, witnessUtxo: { script: btc.p2wpkh(PUB).script, amount: 30_000n }, finalScriptWitness: witness });
    // The final Payjoin as broadcast: every input signed
    const fin = new btc.Transaction({ allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
    fin.addOutput({ script: btc.p2wpkh(PUB).script, amount: 70_000n });
    fin.addInput({ txid: PARENT_A, index: 0, finalScriptSig: ownScriptSig, finalScriptWitness: witness });
    fin.addInput({ txid: PARENT_B, index: 1, finalScriptWitness: witness }, true);
    const finTxid = fin.id;
    await store.create(session(
      { state: "proposal", attemptedAt: T0, originalTx: bytesToHex(orig.toBytes(true, true)), originalTxid: orig.id },
      { proposal: toBase64(prop.toPSBT(0)) },
    ));
    const h = harness(store, simEngine().engine, { outs: { [PARENT_A]: spentBy(finTxid) } });
    const seen = await drive("s1", h, (s) => s.lock.state === "confirming");
    expect(seen.at(-1)!.lock).toMatchObject({ state: "confirming", sent: "payjoin", payjoinTxid: finTxid });
    expect(seen.at(-1)!.screen).toBe("paid-payjoin");
  });

  it("outspends by another tx: spent-elsewhere", async () => {
    await store.create(session());
    const h = harness(store, simEngine().engine, { outs: { [PARENT_A]: spentBy(OTHER) } });
    const seen = await drive("s1", h, (s) => s.screen === "spent-elsewhere");
    expect(seen.at(-1)!.lock.stopKind).toBe("spent-elsewhere");
  });

  it("one own input spent by a third tx: spent-elsewhere, every coin unlocked once it confirms", async () => {
    await store.create(session({ outpoints: [`${PARENT_A}:0`, `${PARENT_B}:1`] }));
    const h = harness(store, simEngine().engine, { outs: { [PARENT_B]: [{ spent: false }, ...spentBy(OTHER, true)] } });
    const seen = await drive("s1", h, (s) => s.screen === "spent-elsewhere");
    expect(coinsLocked(seen.at(-1)!.lock)).toBe(false);
    expect(h.outspendCalls.map(([, t]) => t).sort()).toEqual([PARENT_A, PARENT_B]);
  });

  it("expired session: outspends by the original -> paid-fallback", async () => {
    await store.create(session({ state: "expired" }));
    const h = harness(store, simEngine().engine, { outs: { [PARENT_A]: spentBy(ORIGINAL) } });
    const seen = await drive("s1", h, (s) => s.screen === "paid-fallback");
    expect(seen.at(-1)!.lock.state).toBe("confirming");
  });

  it("a signet session is watched on signet", async () => {
    await store.create(session());
    const h = harness(store, simEngine().engine, { sleepBudget: 1 });
    await drive("s1", h);
    expect(h.outspendCalls[0]).toEqual(["signet", PARENT_A]);
  });

  it("one miss right after broadcast is not a drop; two misses 10 minutes apart are", async () => {
    await store.create(session({ state: "confirming", sent: "payjoin", payjoinTxid: PJ }));
    const h = harness(store, simEngine().engine, { sleepBudget: 30 });
    const seen = await drive("s1", h, (s) => s.screen === "stop");
    const first = seen.find((s) => s.lock.missedAt !== undefined)!;
    expect(first.screen).toBe("paid-payjoin");
    const last = seen.at(-1)!;
    expect(last.screen).toBe("stop");
    expect(h.clock.now - first.lock.missedAt!).toBeGreaterThanOrEqual(DROP_AFTER_MS);
  });

  it("the sent tx still in the mempool (outspends lagging): no drop", async () => {
    await store.create(session({ state: "confirming", sent: "payjoin", payjoinTxid: PJ }));
    const h = harness(store, simEngine().engine, { status: { [PJ]: "mempool" }, sleepBudget: 20 });
    const seen = await drive("s1", h);
    expect(seen.every((s) => s.screen === "paid-payjoin" && s.lock.missedAt === undefined)).toBe(true);
  });

  it("terminal outcome is not removed until seen; then removed after 1 confirmation, mailbox kept", async () => {
    await store.create(session({ state: "confirming", sent: "payjoin", payjoinTxid: PJ }));
    const remove = vi.spyOn(store, "remove");
    const h = harness(store, simEngine().engine, { outs: { [PARENT_A]: spentBy(PJ, true) }, sleepBudget: 3 });
    await drive("s1", h);
    expect((await record()).lock.state).toBe("paid-payjoin");
    expect(remove).not.toHaveBeenCalled();
    const r = await record();
    expect((await store.transition("s1", r.lock.updatedAt, { seenAt: T0 + 5 })).status).toBe("ok");
    const h2 = harness(store, simEngine().engine, { outs: { [PARENT_A]: spentBy(PJ, true) }, sleepBudget: 3 });
    await drive("s1", h2);
    expect(remove).toHaveBeenCalledWith("s1");
    remove.mockRestore();
    expect(await loadRecord(store, "s1")).toBeNull();
  });

  it("seen while confirming, then confirmed: the final state is yielded before the records go", async () => {
    await store.create(session({ state: "confirming", sent: "payjoin", payjoinTxid: PJ, seenAt: T0 }));
    const remove = vi.spyOn(store, "remove");
    const h = harness(store, simEngine().engine, { outs: { [PARENT_A]: spentBy(PJ, true) }, sleepBudget: 3 });
    const seen = await drive("s1", h);
    expect(remove).toHaveBeenCalledWith("s1");
    expect(seen.at(-1)?.lock.state).toBe("paid-payjoin");
    expect(await loadRecord(store, "s1")).toBeNull();
    expect(await store.isMailboxUsed("ab".repeat(32))).toBe(true);
    remove.mockRestore();
  });

  it("seen but unconfirmed: kept", async () => {
    await store.create(session({ state: "paid-fallback", seenAt: T0 }));
    const h = harness(store, simEngine().engine, { outs: { [PARENT_A]: spentBy(ORIGINAL, false) }, sleepBudget: 3 });
    await drive("s1", h);
    expect(await loadRecord(store, "s1")).not.toBeNull();
  });

  it("a lock without progress: stop screen, written", async () => {
    await store.create(session());
    // A progress read failure is simulated with a store whose open() drops the progress
    const lossy: PayjoinStore = { ...store, open: async () => {
      const o = await store.open();
      return { ...o, records: o.records.map((r) => ({ ...r, progress: null })) };
    } };
    const h = harness(lossy, simEngine().engine);
    const seen = await drive("s1", h, (s) => s.lock.state === "stopped");
    expect(seen.at(-1)!.screen).toBe("stop");
    expect(h.posts).toEqual([]);
  });
});
