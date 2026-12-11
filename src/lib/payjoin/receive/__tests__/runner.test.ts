// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HDKey } from "@scure/bip32";
import * as btc from "@scure/btc-signer";
import { RawPSBTV0 } from "@scure/btc-signer/psbt.js";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { MempoolTransaction, MempoolUtxo } from "@/lib/api/types";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import { bytesToHex } from "@/lib/bitcoin/hex";
import { deleteIdb } from "@/lib/platform";
import { toBase64, walletKey, walletPayment } from "@/lib/wallet/psbt-builder";
import { PayjoinEngineError } from "../../engine-error";
import { operatorOf, RELAYS } from "../../relays";
import { payjoinStore, type PayjoinStore, type ReceiveLock, type ReceiveProgress, type ReceiveRecord } from "../../store";
import { outpointHash } from "../checks";
import type { ReceiveEngine } from "../engine";
import { SESSION_SECS, SIGN_WINDOW_MS, PROPOSAL_WINDOW_MS } from "../machine";
import { loadReceive, pickReceiveRelay, postInFlight, receiveGap, runReceive, startReceive, stopReceive, submitSigned, type ReceiveDeps } from "../runner";
import type { CheckAnswers, Contributed, OriginalInfo, RecvProcessed } from "../types";
import { createFakeReceiveEngine } from "./fake-receive-engine";

const T0 = 1_700_000_000_000;
const account = HDKey.fromMasterSeed(new Uint8Array(32).fill(7)).derive("m/84'/0'/0'");
const KEY = walletKey(`wpkh(${account.publicExtendedKey}/<0;1>/*)`, "p2wpkh");
const pay = (i: number) => walletPayment(KEY, 0, i).pay;
/** The session address: index 5, past the scanned range (infos hold index 0 only) */
const ADDRESS = pay(5).address!;
const SESSION_SCRIPT = pay(5).script;
const sender = HDKey.fromMasterSeed(new Uint8Array(32).fill(9)).derive("m/84'/0'/0'/0/0");
const SENDER_SCRIPT = btc.p2wpkh(sender.publicKey!).script;
// Not a byte palindrome: the raw Original holds it reversed
const SENDER_TXID = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0")).join("");
const SENDER_OP = `${SENDER_TXID}:0`;
const COIN_TXID = "c".repeat(64);
const COIN = `${COIN_TXID}:0`;
const PJ_TXID = "d".repeat(64);
const OTHER_TXID = "e".repeat(64);

const ORIGINAL = (() => {
  const tx = new btc.Transaction();
  tx.addInput({ txid: SENDER_TXID, index: 0, witnessUtxo: { script: SENDER_SCRIPT, amount: 100_000n } });
  tx.addOutput({ script: SESSION_SCRIPT, amount: 50_000n });
  tx.addOutput({ script: SENDER_SCRIPT, amount: 49_000n });
  tx.sign(sender.privateKey!);
  tx.finalize();
  return { hex: tx.hex, txid: tx.id };
})();

function originalInfo(scriptType: OriginalInfo["inputs"][number]["scriptType"] = "p2wpkh", outpoint = SENDER_OP): OriginalInfo {
  return {
    originalPsbtB64: "", fallbackTxHex: ORIGINAL.hex, feeRateSatVb: 2, version: 2,
    inputs: [{ outpoint, scriptHex: bytesToHex(SENDER_SCRIPT), value: 100_000, scriptType }],
    outputs: [{ scriptHex: bytesToHex(SESSION_SCRIPT), value: 50_000 }, { scriptHex: bytesToHex(SENDER_SCRIPT), value: 49_000 }],
    params: { minFeeRateSatVb: 1, maxAdditionalFeeSat: null, feeOutputIndex: 1, outputSubstitution: false },
  };
}

/** The proposal as the library hands it over: the sender's keypath still on its input. */
const TO_SIGN = (() => {
  const tx = new btc.Transaction();
  tx.addInput({
    txid: SENDER_TXID, index: 0, witnessUtxo: { script: SENDER_SCRIPT, amount: 100_000n },
    bip32Derivation: [[sender.publicKey!, { fingerprint: 0x12345678, path: [0x80000054, 0x80000000, 0x80000000, 0, 0] }]],
  });
  tx.addInput({ txid: COIN_TXID, index: 0, witnessUtxo: { script: pay(0).script, amount: 60_000n } });
  tx.addOutput({ script: SESSION_SCRIPT, amount: 109_800n });
  tx.addOutput({ script: SENDER_SCRIPT, amount: 49_000n });
  return toBase64(tx.toPSBT(0));
})();

const info = (i: number, utxos: MempoolUtxo[] = [], txs: MempoolTransaction[] = []) => ({
  derived: { path: `0/${i}`, address: pay(i).address!, isChange: false, index: i }, addressData: null, txs, utxos,
}) as WalletAddressInfo;

const coin = (confirmed = true): MempoolUtxo => ({ txid: COIN_TXID, vout: 0, value: 60_000, status: { confirmed } });
const wallet = (utxos = [coin()]) => ({ utxos, infos: [info(0, utxos)], key: KEY, frozen: new Set<string>() });

function mtx(txid: string, vin: string[], confirmed: boolean, vout: { script: Uint8Array; value: number }[] = [{ script: SESSION_SCRIPT, value: 50_000 }]): MempoolTransaction {
  return {
    txid, version: 2, locktime: 0, size: 200, weight: 800, fee: 200,
    vin: vin.map((op) => ({ txid: op.split(":")[0]!, vout: Number(op.split(":")[1]), prevout: null, scriptsig: "", scriptsig_asm: "", is_coinbase: false, sequence: 0xfffffffd })),
    vout: vout.map((o) => ({ scriptpubkey: bytesToHex(o.script), scriptpubkey_asm: "", scriptpubkey_type: "v0_p2wpkh", value: o.value })),
    status: { confirmed },
  };
}

type Answer = Partial<RecvProcessed> & { outcome: RecvProcessed["outcome"] };

/** Scripted engine: polls, the error reply or the proposal post by phase; every call logged in `calls`. */
function sim(o: {
  polls?: Answer[]; posts?: Answer[]; check?: "wants-outputs" | "replyable-error"; original?: OriginalInfo;
  contribute?: (c: unknown[], max: number) => Promise<Contributed>; nextRequest?: (phase: string) => void;
  resume?: () => Promise<{ state: "polling"; fallbackTxHex: null }>; onCheck?: (a: CheckAnswers) => Promise<void>;
} = {}, calls: string[] = []) {
  let phase: "poll" | "error" | "post" = "poll";
  let n = 0;
  const log = { create: [] as Parameters<ReceiveEngine["recvCreate"]>[], check: [] as CheckAnswers[], contribute: [] as [unknown[], number][], finalize: [] as string[] };
  const ok = (a: Answer): RecvProcessed => ({ eventsAppended: [], relaySuspect: false, error: null, ...a });
  const engine = createFakeReceiveEngine({
    async recvCreate(id, a) {
      calls.push("recvCreate");
      log.create.push([id, a]);
      return { events: [`created:${a.ohttpKeysB64}`], uri: `bitcoin:${a.address}?pj=${a.directory}/M${n++}`, expiresAt: T0 / 1000 + 86_400, mailboxHash: `${n}`.padStart(64, "a") };
    },
    async recvResume(_id, events) {
      calls.push("recvResume");
      if (o.resume) return o.resume();
      phase = events.includes("finalized") ? "post" : "poll";
      return { state: "polling", fallbackTxHex: null };
    },
    async recvNextRequest(_id, relay) {
      calls.push(`recvNextRequest:${phase}`);
      o.nextRequest?.(phase);
      return { reqId: `q${n++}`, url: `${relay}/${phase}`, bodyB64: "", contentType: "message/ohttp-req" };
    },
    async recvProcessResponse() {
      calls.push(`recvProcessResponse:${phase}`);
      if (phase === "post") return ok(o.posts?.shift() ?? { outcome: "posted", eventsAppended: ["posted"] });
      if (phase === "error") return ok({ outcome: "error-posted", eventsAppended: ["error-posted"] });
      return ok(o.polls?.shift() ?? { outcome: "waiting" });
    },
    async recvOriginal() { calls.push("recvOriginal"); return o.original ?? originalInfo(); },
    async recvCheck(_id, a) {
      calls.push("recvCheck");
      log.check.push(a);
      await o.onCheck?.(a);
      const state = o.check ?? "wants-outputs";
      if (state === "replyable-error") phase = "error";
      return { eventsAppended: ["checked"], state, error: null };
    },
    async recvContribute(_id, c, max) {
      calls.push("recvContribute");
      log.contribute.push([c, max]);
      if (o.contribute) return o.contribute(c, max);
      return { eventsAppended: ["contributed"], toSignB64: TO_SIGN, chosen: COIN, receiverFeeSat: 200, senderFeeSat: 0 };
    },
    async recvFinalize(_id, b64) { calls.push("recvFinalize"); log.finalize.push(b64); phase = "post"; return ["finalized"]; },
    async recvCancel() { calls.push("recvCancel"); return { eventsAppended: ["cancelled"], fallbackTxHex: ORIGINAL.hex }; },
    async recvClassify() { calls.push("recvClassify"); throw new Error("no classify: outcomes come from the address history"); },
    async recvClose() { calls.push("recvClose"); throw new Error("no close"); },
  });
  return { engine, log, calls };
}

interface Harness {
  deps: ReceiveDeps; posts: string[]; sleeps: number[]; calls: string[];
  /** Every backend call in order: [function, network, argument] */
  backend: [string, BitcoinNetwork, string][];
  clock: { now: number }; ctrl: AbortController;
}

function harness(engineOf: (calls: string[]) => ReceiveEngine, over: Partial<ReceiveDeps> & {
  txs?: () => MempoolTransaction[]; refresh?: () => Awaited<ReturnType<ReceiveDeps["refreshWallet"]>>; budget?: number; rate?: number | null;
  broadcastResult?: "ok" | "rejected" | "error"; until?: (r: ReceiveRecord | null) => boolean; onSleep?: (h: Harness) => Promise<void>;
} = {}): Harness {
  const { txs, refresh, budget = 40, rate = 20, broadcastResult = "ok", until, onSleep, ...rest } = over;
  const calls: string[] = [];
  const engine = engineOf(calls);
  let r = 0;
  const h: Harness = { posts: [], sleeps: [], calls, backend: [], clock: { now: T0 + 1000 }, ctrl: new AbortController(), deps: null as unknown as ReceiveDeps };
  h.deps = {
    engine, store,
    relayPost: async (req) => { h.posts.push(req.url); return { status: 200, bodyB64: "" }; },
    keys: { order: ["relay", "repo", "bundled"], get: async (_d, s) => `KEYS-${s}` },
    addressTxs: async (n, a) => { h.backend.push(["addressTxs", n, a]); return txs?.() ?? []; },
    refreshWallet: async (walletId, n) => { calls.push(`refreshWallet:${walletId}`); h.backend.push(["refreshWallet", n, ""]); return refresh ? refresh() : wallet(); },
    broadcast: async (n, hex) => { h.backend.push(["broadcast", n, hex]); return broadcastResult; },
    fastest: async (n) => { h.backend.push(["fastest", n, ""]); return rate; },
    engineVersion: async () => "1",
    now: () => h.clock.now,
    sleep: async (ms) => {
      h.sleeps.push(ms);
      h.clock.now += ms;
      await onSleep?.(h);
      if (h.sleeps.length >= budget || (until && until(await loadReceive(store, "r1")))) h.ctrl.abort();
    },
    visible: () => true,
    random: () => [0.1, 0.9][r++ % 2]!,
    ...rest,
  };
  return h;
}

const store = payjoinStore();
const record = async (id = "r1") => (await loadReceive(store, id))!;
const DIRECTORY = RELAYS[0];
const HELD = { originalTx: ORIGINAL.hex, originalTxid: ORIGINAL.txid, senderOutpoints: [SENDER_OP], originalAt: T0, signDeadline: T0 + SIGN_WINDOW_MS };
const SIGNING = { ...HELD, reservedOutpoint: COIN, payjoinTxid: PJ_TXID };

function receive(over: Partial<ReceiveLock> = {}, pover: Partial<ReceiveProgress> = {}): { lock: ReceiveLock; progress: ReceiveProgress } {
  return {
    lock: {
      role: "receive", id: "r1", network: "mainnet", walletId: "w1", address: ADDRESS, directory: DIRECTORY,
      uri: `bitcoin:${ADDRESS}?pj=${DIRECTORY}/M`, mailboxHash: "ab".repeat(32), state: "open", keySource: "relay",
      createdAt: T0, expiresAt: T0 + 86_400_000, updatedAt: T0, ...over,
    },
    progress: { id: "r1", events: ["created"], engineVersion: "1", ...pover },
  };
}

const broadcasts = (h: Harness) => h.backend.filter(([f]) => f === "broadcast");
/** Review Focus 3 and the txid rule: every backend call on the session's network, and never a txid lookup. */
function backendClean(h: Harness, network: BitcoinNetwork = "mainnet") {
  for (const [f, n, arg] of h.backend) {
    expect(n).toBe(network);
    if (f === "addressTxs") expect(arg).toBe(ADDRESS);
    else if (f === "broadcast") expect(arg).toBe(ORIGINAL.hex);
    else expect(arg).toBe("");
    for (const txid of [ORIGINAL.txid, PJ_TXID, SENDER_TXID]) expect(arg).not.toContain(txid);
  }
}

beforeEach(async () => {
  vi.stubEnv("NEXT_PUBLIC_DESKTOP", "");
  localStorage.clear();
  await deleteIdb("aie-payjoin");
});

describe("relays", () => {
  it("pickReceiveRelay never returns the directory's operator and varies with the random draw", () => {
    for (const dir of RELAYS) {
      const picks = new Set([0, 0.3, 0.6, 0.99].map((x) => pickReceiveRelay(dir, [], () => x)));
      for (const p of picks) expect(operatorOf(p)).not.toBe(operatorOf(dir));
      expect(picks.size).toBe(2);
    }
  });

  it("relay per request: never the directory's operator, varies across requests; first gateway answer sets openedAt", async () => {
    await store.createReceive(receive());
    const h = harness((c) => sim({}, c).engine, { budget: 6 });
    const relayPost = h.deps.relayPost;
    h.deps.relayPost = async (req) => {
      if (h.posts.length === 0) expect((await record()).lock.openedAt).toBeUndefined();
      return relayPost(req);
    };
    await runReceive("r1", h.deps, h.ctrl.signal);
    const origins = h.posts.map((u) => new URL(u).origin);
    expect(origins.length).toBeGreaterThanOrEqual(4);
    for (const o of origins) expect(operatorOf(o)).not.toBe(operatorOf(DIRECTORY));
    expect(new Set(origins).size).toBe(2);
    expect((await record()).lock.openedAt).toBe(T0 + 1000);
  });
});

describe("key rejection", () => {
  it("on one relay retries at once on the other; a normal answer there keeps the session", async () => {
    await store.createReceive(receive());
    const h = harness((c) => sim({ polls: [{ outcome: "key-rejected" }, { outcome: "waiting" }] }, c).engine, { budget: 2 });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(new URL(h.posts[0]!).origin).not.toBe(new URL(h.posts[1]!).origin);
    const r = await record();
    expect(r.lock.openedAt).toBeDefined();
    expect(r.lock.keySource).toBe("relay");
    expect(h.calls).not.toContain("recvCreate");
  });

  it("on two relays recreates the session with the next key source that has keys (same record, new URI, QR waits again)", async () => {
    await store.createReceive(receive({ openedAt: T0 }));
    let s: ReturnType<typeof sim> | null = null;
    const h = harness((c) => (s = sim({ polls: [{ outcome: "key-rejected" }, { outcome: "key-rejected" }] }, c)).engine, {
      budget: 1, keys: { order: ["relay", "repo", "bundled"], get: async (_d, src) => (src === "repo" ? null : `KEYS-${src}`) },
    });
    const relayPost = h.deps.relayPost;
    h.deps.relayPost = async (req) => {
      // The first poll after the recreate: the new URI is stored and the QR waits for the gateway again
      if (h.posts.length === 2) {
        const r = await record();
        expect(r.lock.openedAt).toBeUndefined();
        expect(r.lock.keySource).toBe("bundled");
      }
      return relayPost(req);
    };
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(new URL(h.posts[0]!).origin).not.toBe(new URL(h.posts[1]!).origin);
    expect(s!.log.create).toHaveLength(1);
    const [id, a] = s!.log.create[0]!;
    expect(id).toBe("r1");
    expect(a).toMatchObject({ address: ADDRESS, directory: DIRECTORY, ohttpKeysB64: "KEYS-bundled" });
    const r = await record();
    expect(r.lock.keySource).toBe("bundled");
    expect(r.lock.uri).not.toBe(receive().lock.uri);
    expect(r.lock.uri).toMatch(new RegExp(`^bitcoin:${ADDRESS}\\?pj=${DIRECTORY}/M\\d+$`));
    expect(r.progress!.events).toEqual(["created:KEYS-bundled"]);
    expect(r.lock.openedAt).toBeDefined();
    expect(r.lock.state).toBe("open");
  });

  it("with no key source left the session ends key-rejected", async () => {
    await store.createReceive(receive({ keySource: "bundled" }));
    const h = harness((c) => sim({ polls: [{ outcome: "key-rejected" }, { outcome: "key-rejected" }] }, c).engine);
    await runReceive("r1", h.deps, h.ctrl.signal);
    const r = await record();
    expect(r.lock.state).toBe("ended");
    expect(r.lock.endKind).toBe("key-rejected");
    expect(h.calls).not.toContain("recvCreate");
    expect(h.posts).toHaveLength(2);
  });
});

describe("happy path", () => {
  it("Original in one write before the checks; seen marks and seenAnswer before the answer; refresh before contribute; stripped toSign; signed copy finalized and posted", async () => {
    await store.createReceive(receive());
    let s: ReturnType<typeof sim> | null = null;
    let submitted = false;
    const h = harness((c) => (s = sim({
      polls: [{ outcome: "original", eventsAppended: ["orig"] }],
      onCheck: async (a) => {
        const r = await record();
        expect(r.lock).toMatchObject({ state: "checking", originalTx: ORIGINAL.hex, originalTxid: ORIGINAL.txid, senderOutpoints: [SENDER_OP] });
        expect(r.lock.signDeadline).toBe(r.lock.originalAt! + SIGN_WINDOW_MS);
        expect(r.progress!.events).toEqual(["created", "orig"]);
        // Seen marks and the cached answer are stored before the answer reaches the engine
        expect(r.progress!.seenAnswer).toEqual([false]);
        expect(await store.isSeen(outpointHash(SENDER_OP))).toBe(true);
        expect(a.seen).toEqual([false]);
      },
    }, c)).engine, {
      until: (r) => r?.lock.state === "posted",
      onSleep: async (hh) => {
        if (!submitted && (await record()).lock.state === "sign") {
          submitted = true;
          const r = await submitSigned("r1", "SIGNED", hh.deps);
          expect(r!.lock.state).toBe("posting");
        }
      },
    });
    const relayPost = h.deps.relayPost;
    h.deps.relayPost = async (req) => {
      // FinalizedProposal events stored before the POST
      if (req.url.endsWith("/post")) expect((await record()).progress!.events).toContain("finalized");
      return relayPost(req);
    };
    await runReceive("r1", h.deps, h.ctrl.signal);

    expect(s!.log.check).toHaveLength(1);
    // The session address lies past the scanned range: still an output paying the wallet
    expect(s!.log.check[0]!.outputs).toEqual([true, false]);
    expect(s!.log.check[0]!.owned).toEqual([false]);
    // contribute refreshes the wallet first, then the engine gets the coin at the ceiling min(50, max(1, 20))
    const c = h.calls;
    const contributeAt = c.indexOf("recvContribute");
    expect(c.slice(c.indexOf("recvCheck"), contributeAt)).toContain("refreshWallet:w1");
    expect(c.filter((x) => x.startsWith("refreshWallet")).every((x) => x === "refreshWallet:w1")).toBe(true);
    expect(s!.log.contribute[0]![1]).toBe(20);
    expect((s!.log.contribute[0]![0] as { outpoint: string }[]).map((x) => x.outpoint)).toEqual([COIN]);
    expect(s!.log.finalize).toEqual(["SIGNED"]);
    expect(h.posts.filter((u) => u.endsWith("/post"))).toHaveLength(1);

    const r = await record();
    expect(r.lock.state).toBe("posted");
    expect(r.lock.reservedOutpoint).toBe(COIN);
    // The txid the Payjoin gets once both sides signed
    const pj = btc.Transaction.fromPSBT(Uint8Array.from(atob(TO_SIGN), (x) => x.charCodeAt(0)));
    pj.signIdx(sender.privateKey!, 0);
    pj.signIdx(account.deriveChild(0).deriveChild(0).privateKey!, 1);
    pj.finalize();
    expect(r.lock.payjoinTxid).toBe(pj.id);
    expect(r.lock.proposalDeadline).toBe(r.lock.postedAt! + PROPOSAL_WINDOW_MS);
    expect(r.progress!.events).toEqual(["created", "orig", "checked", "contributed", "finalized", "posted"]);
    // The sender's keypath never reaches the store
    const stored = RawPSBTV0.decode(Uint8Array.from(atob(r.progress!.toSign!), (x) => x.charCodeAt(0)));
    expect(stored.inputs[0]!.bip32Derivation).toBeUndefined();
    expect(stored.inputs).toHaveLength(2);
    // The contribute-time ceiling (fastest 20), kept for the sign screen's fee-share check
    expect(r.progress!.maxFeeRate).toBe(20);
    expect(broadcasts(h)).toEqual([]);
    expect(h.calls).not.toContain("recvClassify");
    backendClean(h);
  });
});

describe("fallback paths", () => {
  /** In confirming after the broadcast: the address shows the Original in the mempool. */
  function afterBroadcast(h: () => Harness) {
    return () => (broadcasts(h()).length > 0 ? [mtx(ORIGINAL.txid, [SENDER_OP], false)] : []);
  }

  it.each([
    ["the refresh fails", { refresh: () => null }],
    ["no candidate is left (only an unconfirmed coin)", { refresh: () => wallet([coin(false)]) }],
    ["the sender's script type differs", { original: originalInfo("p2tr") }],
  ])("%s: recvCancel, no recvContribute, the Original broadcast once on the session's network", async (_n, o) => {
    await store.createReceive(receive({ state: "contribute", ...HELD }, { seenAnswer: [false] }));
    let h: Harness | null = null;
    h = harness((c) => sim({ original: "original" in o ? o.original : undefined }, c).engine, {
      refresh: "refresh" in o ? o.refresh : undefined, txs: afterBroadcast(() => h!), budget: 4,
    });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(h.calls).toContain("recvCancel");
    expect(h.calls).not.toContain("recvContribute");
    expect(broadcasts(h)).toEqual([["broadcast", "mainnet", ORIGINAL.hex]]);
    const r = await record();
    expect(r.lock).toMatchObject({ state: "confirming", sent: "original", watching: ORIGINAL.txid });
    expect(r.progress!.events).toContain("cancelled");
    backendClean(h);
  });

  it.each([[20, 20], [null, 50], [80, 50], [0.4, 1]])("fastest %s gives maxFeeRate %s; no-payjoin from contribute falls back", async (fastest, max) => {
    await store.createReceive(receive({ state: "contribute", ...HELD }, { seenAnswer: [false] }));
    let s: ReturnType<typeof sim> | null = null;
    const h = harness((c) => (s = sim({ contribute: async () => { throw new PayjoinEngineError("no-payjoin", "fee-limit"); } }, c)).engine, {
      rate: fastest, until: (r) => r?.lock.state === "confirming",
    });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(s!.log.contribute[0]![1]).toBe(max);
    expect(h.calls).toContain("recvCancel");
    expect(broadcasts(h)).toHaveLength(1);
    // Review Focus 3: the app's network plays no part, every call uses the session's mainnet
    expect(h.backend.map(([f]) => f)).toEqual(expect.arrayContaining(["addressTxs", "fastest", "broadcast"]));
    backendClean(h);
  });

  it("before broadcasting, the address is checked: a tx already spending the sender's outpoints is classified instead", async () => {
    await store.createReceive(receive({ state: "fallback", sent: "original", ...SIGNING }));
    const h = harness((c) => sim({}, c).engine, { txs: () => [mtx(OTHER_TXID, [SENDER_OP, COIN], false)], budget: 2 });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(broadcasts(h)).toEqual([]);
    const r = await record();
    expect(r.lock).toMatchObject({ state: "confirming", watching: OTHER_TXID });
  });

  it("a rejected broadcast with nothing on the address ends the session; with the Original there it is classified", async () => {
    await store.createReceive(receive({ state: "fallback", sent: "original", ...HELD }));
    const h = harness((c) => sim({}, c).engine, { broadcastResult: "rejected" });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect((await record()).lock.state).toBe("ended");
    expect(broadcasts(h)).toHaveLength(1);

    await deleteIdb("aie-payjoin");
    await store.createReceive(receive({ state: "fallback", sent: "original", ...HELD }));
    let h2: Harness | null = null;
    // Rejected because the sender's Original got there first: the check after the rejection finds it
    h2 = harness((c) => sim({}, c).engine, {
      broadcastResult: "rejected", budget: 1,
      txs: () => (broadcasts(h2!).length > 0 ? [mtx(ORIGINAL.txid, [SENDER_OP], false)] : []),
    });
    await runReceive("r1", h2.deps, h2.ctrl.signal);
    expect((await record()).lock).toMatchObject({ state: "confirming", watching: ORIGINAL.txid });
    expect(broadcasts(h2)).toHaveLength(1);
  });

  it("Review Focus 1: a signed copy after the deadline is never finalized nor posted; a chain check, then the Original", async () => {
    await store.createReceive(receive({ state: "sign", ...SIGNING }, { seenAnswer: [false] }));
    let submitted = false;
    const h = harness((c) => sim({}, c).engine, {
      until: (r) => r?.lock.state === "confirming",
      onSleep: async (hh) => {
        if (submitted) return;
        submitted = true;
        hh.clock.now = T0 + SIGN_WINDOW_MS + 1; // the laptop slept through the window
        const before = hh.backend.length;
        const r = await submitSigned("r1", "SIGNED-LATE", hh.deps);
        expect(r!.lock.state).toBe("fallback");
        expect(hh.backend.length).toBe(before);
      },
    });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(h.calls).not.toContain("recvFinalize");
    expect(h.calls.some((x) => x.startsWith("recvNextRequest"))).toBe(false);
    expect(h.posts).toEqual([]);
    const fns = h.backend.map(([f]) => f);
    expect(fns.lastIndexOf("addressTxs")).toBeLessThan(fns.indexOf("broadcast"));
    expect(broadcasts(h)).toHaveLength(1);
  });

  it("a signed proposal too large to post (no-payjoin from recv_next_request): recvCancel and the Original, never retried", async () => {
    await store.createReceive(receive({ state: "sign", ...SIGNING }, { seenAnswer: [false] }));
    let submitted = false;
    const h = harness((c) => sim({ nextRequest: (phase) => { if (phase === "post") throw new PayjoinEngineError("no-payjoin", "too-large"); } }, c).engine, {
      until: (r) => r?.lock.state === "confirming",
      onSleep: async (hh) => {
        if (!submitted) { submitted = true; await submitSigned("r1", "SIGNED", hh.deps); }
      },
    });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(h.calls.filter((x) => x === "recvNextRequest:post")).toHaveLength(1);
    expect(h.calls).toContain("recvCancel");
    expect(h.posts).toEqual([]);
    expect(broadcasts(h)).toEqual([["broadcast", "mainnet", ORIGINAL.hex]]);
  });
});

describe("watching the address", () => {
  it("Review Focus 4: an unrelated payment to the address while posted decides nothing", async () => {
    await store.createReceive(receive({ state: "posted", ...SIGNING, postedAt: T0, proposalDeadline: T0 + PROPOSAL_WINDOW_MS }));
    const h = harness((c) => sim({}, c).engine, { txs: () => [mtx(OTHER_TXID, [`${"f".repeat(64)}:3`], true)], budget: 5 });
    await runReceive("r1", h.deps, h.ctrl.signal);
    const r = await record();
    expect(r.lock.state).toBe("posted");
    expect(r.lock.watching).toBeUndefined();
    expect(broadcasts(h)).toEqual([]);
    expect(h.backend.filter(([f]) => f === "addressTxs").length).toBeGreaterThanOrEqual(3);
  });

  it("the confirmed Payjoin is recorded by the runner itself (no recvClassify / recvClose); the stored payjoinTxid still classifies after a resume", async () => {
    // Resumed in confirming on the Original with the reservation released: the late Payjoin is known by its txid only
    await store.createReceive(receive({ state: "confirming", sent: "original", watching: ORIGINAL.txid, ...HELD, payjoinTxid: PJ_TXID }));
    const h = harness((c) => sim({}, c).engine, { txs: () => [mtx(PJ_TXID, [SENDER_OP], true), mtx(ORIGINAL.txid, [SENDER_OP], false)] });
    await runReceive("r1", h.deps, h.ctrl.signal);
    const r = await record();
    expect(r.lock).toMatchObject({ state: "received-payjoin", paidBy: PJ_TXID });
    expect(h.calls.filter((x) => x === "recvClassify" || x === "recvClose")).toEqual([]);
  });

  it("an Original confirmed while confirming ends received-plain; a dropped one is broadcast again", async () => {
    await store.createReceive(receive({ state: "confirming", sent: "original", watching: ORIGINAL.txid, ...HELD }));
    let n = 0;
    const h = harness((c) => sim({}, c).engine, { txs: () => (n++ < 2 ? [] : [mtx(ORIGINAL.txid, [SENDER_OP], true)]) });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(broadcasts(h)).toHaveLength(1);
    expect((await record()).lock).toMatchObject({ state: "received-plain", paidBy: ORIGINAL.txid });
  });

  it("while open, any payment to the address counts (the sender ignored pj)", async () => {
    await store.createReceive(receive({ openedAt: T0 }));
    const h = harness((c) => sim({}, c).engine, { txs: () => [mtx(OTHER_TXID, [`${"f".repeat(64)}:3`], true)] });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect((await record()).lock).toMatchObject({ state: "received-plain", paidBy: OTHER_TXID });
    expect(h.posts).toEqual([]);
  });
});

describe("seen set", () => {
  it("a resumed session reuses its cached answer: never rejects its own sender, the seen set is not asked", async () => {
    await store.createReceive(receive({ state: "checking", ...HELD }));
    expect(await store.transitionReceive("r1", T0, {}, { seenAnswer: [false] }, [outpointHash(SENDER_OP)])).toMatchObject({ status: "ok" });
    let s: ReturnType<typeof sim> | null = null;
    const isSeen = vi.fn(store.isSeen);
    const h = harness((c) => (s = sim({}, c)).engine, { store: { ...store, isSeen }, until: (r) => r?.lock.state === "sign" });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(s!.log.check[0]!.seen).toEqual([false]);
    expect(isSeen).not.toHaveBeenCalled();
    expect((await record()).lock.state).toBe("sign");
  });

  it("engine outpoints are hashed with outpointHash (case-folded) for the read and the marks", async () => {
    await store.createReceive(receive({ state: "checking", ...HELD }));
    const upper = `${SENDER_TXID.toUpperCase()}:0`;
    const asked: string[] = [];
    const isSeen = vi.fn(async (hash: string) => { asked.push(hash); return store.isSeen(hash); });
    const h = harness((c) => sim({ original: originalInfo("p2wpkh", upper) }, c).engine, { store: { ...store, isSeen }, until: (r) => r?.lock.state !== "checking" });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(asked).toEqual([outpointHash(SENDER_OP)]);
    expect(await store.isSeen(outpointHash(SENDER_OP))).toBe(true);
  });

  it.each([
    ["marked by another session between the read and the write (in-write refusal)", "race"],
    ["the seen set rejects", "reject"],
    ["the seen set throws synchronously", "throw"],
  ])("%s: answered seen, the error reply posted, ended check-failed, never broadcast, watching cleared", async (_n, mode) => {
    await store.createReceive(receive({ state: "checking", ...HELD, watching: OTHER_TXID }));
    const hash = outpointHash(SENDER_OP);
    let isSeen: PayjoinStore["isSeen"];
    if (mode === "race") {
      await store.createReceive({ ...receive({ id: "r2", address: pay(6).address! }), progress: { id: "r2", events: [], engineVersion: "1" } });
      await store.transitionReceive("r2", T0, {}, undefined, [hash]);
      isSeen = vi.fn(store.isSeen).mockResolvedValueOnce(false); // a stale read
    } else if (mode === "reject") {
      isSeen = async () => { throw new Error("db"); };
    } else {
      isSeen = () => { throw new Error("db"); };
    }
    let s: ReturnType<typeof sim> | null = null;
    const h = harness((c) => (s = sim({ check: "replyable-error" }, c)).engine, { store: { ...store, isSeen } });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(s!.log.check).toHaveLength(1);
    expect(s!.log.check[0]!.seen).toEqual([true]);
    const r = await record();
    expect(r.lock).toMatchObject({ state: "ended", endKind: "check-failed" });
    expect(r.lock.watching).toBeUndefined();
    expect(r.progress!.events).toEqual(["created", "checked", "error-posted"]);
    expect(h.posts.filter((u) => u.endsWith("/error"))).toHaveLength(1);
    expect(broadcasts(h)).toEqual([]);
  });

  it("checked clears a txid noted during the checks", async () => {
    await store.createReceive(receive({ state: "checking", ...HELD, watching: OTHER_TXID }));
    const h = harness((c) => sim({}, c).engine, { until: (r) => r?.lock.state === "sign" });
    await runReceive("r1", h.deps, h.ctrl.signal);
    const r = await record();
    expect(r.lock.state).toBe("sign");
    expect(r.lock.watching).toBeUndefined();
  });
});

describe("start-up", () => {
  it("a lock found in fallback broadcasts its Original again (the machine asked only on entry)", async () => {
    await store.createReceive(receive({ state: "fallback", sent: "original", ...HELD }));
    const h = harness((c) => sim({}, c).engine, { until: (r) => r?.lock.state === "confirming" });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(broadcasts(h)).toEqual([["broadcast", "mainnet", ORIGINAL.hex]]);
  });

  it("a resumed posting is never re-sent: post-failed, the Original broadcast", async () => {
    await store.createReceive(receive({ state: "posting", ...SIGNING }, { events: ["created", "finalized"] }));
    const h = harness((c) => sim({}, c).engine, { until: (r) => r?.lock.state === "confirming" });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(h.calls.some((x) => x.startsWith("recvNextRequest"))).toBe(false);
    expect(broadcasts(h)).toHaveLength(1);
    expect((await record()).lock.fallbackWhy).toBe("post-failed");
  });

  it("a reserved coin spent elsewhere releases the reservation (and the Payjoin it would sign ends in the Original)", async () => {
    await store.createReceive(receive({ state: "sign", ...SIGNING }));
    const h = harness((c) => sim({}, c).engine, { refresh: () => wallet([]), until: (r) => r?.lock.state === "confirming" });
    await runReceive("r1", h.deps, h.ctrl.signal);
    const r = await record();
    expect(r.lock.reservedOutpoint).toBeUndefined();
    expect(r.lock.state).toBe("confirming");
    // The outcome screen says the coin was spent, not that none could join
    expect(r.lock.fallbackWhy).toBe("coin-spent");
    expect(broadcasts(h)).toHaveLength(1);
  });

  it("a reserved coin spent by the Payjoin (on the address) is kept", async () => {
    await store.createReceive(receive({ state: "posted", ...SIGNING, postedAt: T0, proposalDeadline: T0 + PROPOSAL_WINDOW_MS }));
    const h = harness((c) => sim({}, c).engine, { refresh: () => wallet([]), txs: () => [mtx(PJ_TXID, [SENDER_OP, COIN], false)], budget: 2 });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect((await record()).lock).toMatchObject({ state: "confirming", reservedOutpoint: COIN, watching: PJ_TXID });
  });

  it("the engine lost its sessions (worker re-initialised after a trap in another call): resumed from the stored events, the session goes on", async () => {
    await store.createReceive(receive({ openedAt: T0 }));
    let lost = true;
    const h = harness((c) => sim({ nextRequest: () => {
      if (lost) { lost = false; throw new PayjoinEngineError("unknown-session", "unknown session"); }
    } }, c).engine, { budget: 4 });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(h.calls.filter((x) => x === "recvResume")).toHaveLength(2);
    expect(h.posts.length).toBeGreaterThan(0);
    const { lock } = await record();
    expect(lock.state).toBe("open");
    expect(lock.endKind).toBeUndefined();
  });

  it("aborted during the start-up wallet refresh: no address read goes out after it", async () => {
    await store.createReceive(receive({ state: "sign", ...SIGNING }));
    const h: Harness = harness((c) => sim({}, c).engine, { refresh: () => { h.ctrl.abort(); return wallet([]); } });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(h.backend.map(([f]) => f)).toEqual(["refreshWallet"]);
    expect((await record()).lock.reservedOutpoint).toBe(COIN);
  });

  it("aborted right before the Original's broadcast (after the address check): it is not sent", async () => {
    await store.createReceive(receive({ state: "fallback", sent: "original", ...HELD }));
    let checked = false;
    const h = harness((c) => sim({}, c).engine, { txs: () => { checked = true; return []; } });
    const now = h.deps.now;
    // The abort lands in the tick's write, between the address check and the broadcast
    h.deps.now = () => { if (checked) h.ctrl.abort(); return now(); };
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(h.backend.map(([f]) => f)).toEqual(["addressTxs"]);
  });

  it("an engine that cannot replay the events ends an open session with no endKind", async () => {
    await store.createReceive(receive());
    const h = harness((c) => sim({ resume: async () => { throw new PayjoinEngineError("replay", "version"); } }, c).engine);
    await runReceive("r1", h.deps, h.ctrl.signal);
    const r = await record();
    expect(r.lock.state).toBe("ended");
    expect(r.lock.endKind).toBeUndefined();
  });
});

describe("startReceive, stopReceive, receiveGap", () => {
  it("refuses an address of another network before recvCreate", async () => {
    const h = harness((c) => sim({}, c).engine);
    await expect(startReceive({ walletId: "w1", network: "signet", address: ADDRESS }, h.deps)).rejects.toThrow("address-wrong-network");
    expect(h.calls).not.toContain("recvCreate");
  });

  it("stores an open session with the first key source the engine accepts, a built-in directory and a 24 h expiry", async () => {
    let s: ReturnType<typeof sim> | null = null;
    const h = harness((c) => (s = sim({}, c)).engine);
    const create = s!.engine.recvCreate;
    h.deps.engine = { ...s!.engine, recvCreate: async (id, a) => { if (a.ohttpKeysB64 === "KEYS-relay") throw new PayjoinEngineError("invalid-options", "ohttp keys"); return create(id, a); } };
    const id = await startReceive({ walletId: "w1", network: "mainnet", address: ADDRESS, amount: 120_000, addressIndex: 7 }, h.deps);
    const r = (await loadReceive(store, id))!;
    expect(r.lock).toMatchObject({ role: "receive", state: "open", keySource: "repo", walletId: "w1", address: ADDRESS, addressIndex: 7, amount: 120_000, network: "mainnet" });
    expect(RELAYS).toContain(r.lock.directory);
    expect(r.lock.openedAt).toBeUndefined();
    expect(s!.log.create[0]![1]).toMatchObject({ expirySecs: SESSION_SECS, amountSat: 120_000, ohttpKeysB64: "KEYS-repo" });
    expect(r.progress).toMatchObject({ events: ["created:KEYS-repo"], engineVersion: "1" });
  });

  it("refuses a sixth open session of a wallet", async () => {
    for (let i = 0; i < 5; i++) await store.createReceive({ ...receive({ id: `o${i}`, address: pay(10 + i).address! }), progress: { id: `o${i}`, events: [], engineVersion: "1" } });
    const h = harness((c) => sim({}, c).engine);
    await expect(startReceive({ walletId: "w1", network: "mainnet", address: ADDRESS }, h.deps)).rejects.toThrow("too-many-sessions");
  });

  it("stopReceive in sign moves to fallback; the runner then broadcasts", async () => {
    await store.createReceive(receive({ state: "sign", ...SIGNING }));
    let stopped = false;
    const h = harness((c) => sim({}, c).engine, {
      until: (r) => r?.lock.state === "confirming",
      onSleep: async (hh) => { if (!stopped) { stopped = true; expect((await stopReceive("r1", hh.deps))!.lock.state).toBe("fallback"); } },
    });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect((await record()).lock.endKind).toBe("stopped");
    expect(broadcasts(h)).toHaveLength(1);
  });

  it("receiveGap counts from the freshly refreshed infos of the same walletId", async () => {
    for (const i of [1, 2, 3]) await store.createReceive({ ...receive({ id: `g${i}`, address: pay(i).address!, state: "ended" }), progress: { id: `g${i}`, events: [], engineVersion: "1" } });
    const calls: string[] = [];
    const fresh = [info(0), info(1), info(2), info(3)];
    const refreshWallet = async (walletId: string) => { calls.push(walletId); return { ...wallet(), infos: fresh }; };
    expect(await receiveGap("w1", "mainnet", { store, refreshWallet })).toEqual({ run: 3, warn: false });
    // The refresh shows the newest one used: the run is 0, whatever an older snapshot said
    fresh[3] = info(3, [], [mtx(OTHER_TXID, [], true)]);
    expect(await receiveGap("w1", "mainnet", { store, refreshWallet })).toEqual({ run: 0, warn: false });
    expect(calls).toEqual(["w1", "w1"]);
    expect(await receiveGap("w1", "mainnet", { store, refreshWallet: async () => null })).toBeNull();
  });
});

describe("fix round 1", () => {
  it("the signed proposal's post is announced while in flight and settles only after its result is stored", async () => {
    await store.createReceive(receive());
    let submitted = false;
    let inFlight: Promise<void> | undefined;
    let settled = false;
    let settledBeforePosted: boolean | undefined;
    const h = harness((c) => sim({ polls: [{ outcome: "waiting" }, { outcome: "original" }] }, c).engine, {
      relayPost: async () => {
        if (!inFlight && (await record()).lock.state === "posting") {
          inFlight = postInFlight("r1");
          void inFlight?.then(() => { settled = true; });
        }
        return { status: 200, bodyB64: "" };
      },
      onChange: (r) => { if (r.lock.state === "posted" && settledBeforePosted === undefined) settledBeforePosted = settled; },
      until: (r) => r?.lock.state === "posted",
      onSleep: async (hh) => { if (!submitted && (await record()).lock.state === "sign") { submitted = true; await submitSigned("r1", "SIGNED", hh.deps); } },
    });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(inFlight).toBeDefined();
    expect(settledBeforePosted).toBe(false);
    await inFlight;
    expect(postInFlight("r1")).toBeUndefined();
  });

  it("onChange gets every stored record: openedAt, sign, and the terminal state", async () => {
    await store.createReceive(receive());
    const seen: ReceiveRecord[] = [];
    let submitted = false;
    const h = harness((c) => sim({ polls: [{ outcome: "waiting" }, { outcome: "original" }] }, c).engine, {
      onChange: (r) => seen.push(r),
      txs: () => (seen.some((r) => r.lock.state === "posted") ? [mtx(PJ_TXID, [SENDER_OP, COIN], true)] : []),
      onSleep: async (hh) => { if (!submitted && (await record()).lock.state === "sign") { submitted = true; await submitSigned("r1", "SIGNED", hh.deps); } },
    });
    await runReceive("r1", h.deps, h.ctrl.signal);
    const opened = seen.find((r) => r.lock.openedAt !== undefined)!;
    expect(opened.lock.state).toBe("open");
    const sign = seen.find((r) => r.lock.state === "sign")!;
    expect(sign.lock.reservedOutpoint).toBe(COIN);
    const last = seen[seen.length - 1]!;
    expect(last.lock).toMatchObject({ state: "received-payjoin", paidBy: PJ_TXID });
    // Each one is the record as stored
    expect(last.lock.updatedAt).toBe((await record()).lock.updatedAt);
  });

  it("Review Focus 3 on signet: every backend call carries the session's network", async () => {
    const tacc = HDKey.fromMasterSeed(new Uint8Array(32).fill(3)).derive("m/84'/1'/0'");
    const tpub = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: tacc.publicKey!, chainCode: tacc.chainCode! }).publicExtendedKey;
    const tkey = walletKey(`wpkh(${tpub}/<0;1>/*)`, "p2wpkh");
    const tpay = (i: number) => walletPayment(tkey, 0, i).pay;
    const address = tpay(5).address!;
    expect(address.startsWith("tb1")).toBe(true);
    const tinfo = { derived: { path: "0/0", address: tpay(0).address!, isChange: false, index: 0 }, addressData: null, txs: [], utxos: [coin()] } as WalletAddressInfo;
    await store.createReceive(receive({ state: "contribute", network: "signet", address, uri: `bitcoin:${address}?pj=${DIRECTORY}/M`, ...HELD }, { seenAnswer: [false] }));
    const h = harness((c) => sim({ contribute: async () => { throw new PayjoinEngineError("no-payjoin", "fee-limit"); } }, c).engine, {
      refresh: () => ({ utxos: [coin()], infos: [tinfo], key: tkey, frozen: new Set<string>() }),
      until: (r) => r?.lock.state === "confirming",
    });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(new Set(h.backend.map(([f]) => f))).toEqual(new Set(["refreshWallet", "addressTxs", "fastest", "broadcast"]));
    for (const [f, n, arg] of h.backend) {
      expect(n).toBe("signet");
      if (f === "addressTxs") expect(arg).toBe(address);
    }
  });

  it("Stop while open cuts the long poll in flight: nothing more is sent", async () => {
    await store.createReceive(receive({ openedAt: T0 }));
    const h = harness((c) => sim({}, c).engine);
    let cut = false;
    h.deps.relayPost = async (req, signal) => {
      h.posts.push(req.url);
      if (h.posts.length < 2) return { status: 200, bodyB64: "" };
      // The second long poll hangs until Stop aborts it
      const hang = new Promise<{ status: number; bodyB64: string }>((_, reject) => signal?.addEventListener("abort", () => { cut = true; reject(new DOMException("aborted", "AbortError")); }));
      await stopReceive("r1", h.deps);
      return hang;
    };
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(cut).toBe(true);
    expect(h.posts).toHaveLength(2);
    expect((await record()).lock).toMatchObject({ state: "ended", endKind: "stopped" });
    expect(h.ctrl.signal.aborted).toBe(false); // the runner ended on its own
  });

  it("a Stop written after the cycle read the record but before the request registered: no request leaves", async () => {
    await store.createReceive(receive({ openedAt: T0 }));
    // The Stop lands while the engine resumes, before exchange registers its request (cutReceive finds nothing to cut)
    const h: Harness = harness((c) => sim({ resume: async () => { await stopReceive("r1", h.deps); return { state: "polling", fallbackTxHex: null }; } }, c).engine);
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(h.posts).toEqual([]);
    expect(h.calls).not.toContain("recvNextRequest:poll");
    expect((await record()).lock).toMatchObject({ state: "ended", endKind: "stopped" });
  });

  it("a Stop between error replies: the next reply is not posted", async () => {
    await store.createReceive(receive({ state: "checking", ...HELD }));
    let stopped = false;
    const h: Harness = harness((c) => {
      const e = sim({ check: "replyable-error" }, c).engine;
      const process = e.recvProcessResponse;
      e.recvProcessResponse = async (...a) => {
        const p = await process(...a);
        if (!c.includes("recvCheck") || stopped) return p;
        // The first error reply does not get through, and a Stop is written meanwhile
        stopped = true;
        await stopReceive("r1", h.deps);
        return { ...p, outcome: "transient" };
      };
      return e;
    });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(stopped).toBe(true);
    expect(h.posts.filter((u) => u.endsWith("/error"))).toHaveLength(1);
    // The check result decides the end (machine), and the Original never goes out
    expect((await record()).lock.state).toBe("ended");
    expect(broadcasts(h)).toEqual([]);
  });

  it("a relay whose request threw is left out of the next pick", async () => {
    await store.createReceive(receive({ openedAt: T0 }));
    const h = harness((c) => sim({}, c).engine, { budget: 3, random: () => 0 });
    h.deps.relayPost = async (req) => {
      h.posts.push(req.url);
      if (h.posts.length === 1) throw new Error("socket");
      return { status: 200, bodyB64: "" };
    };
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(new URL(h.posts[1]!).origin).not.toBe(new URL(h.posts[0]!).origin);
  });
});

describe("final review fixes", () => {
  it("a signed copy finalized by another tab's engine: the runner resumes from the stored events and posts it", async () => {
    await store.createReceive(receive());
    let submitted = false;
    const other = sim({});
    const h = harness((c) => sim({ polls: [{ outcome: "original", eventsAppended: ["orig"] }] }, c).engine, {
      until: (r) => r?.lock.state === "posted" || r?.lock.state === "fallback",
      onSleep: async (hh) => {
        if (!submitted && (await record()).lock.state === "sign") {
          submitted = true;
          // The tab that signs does not hold the lease: its own engine finalizes
          await other.engine.recvResume("r1", (await record()).progress!.events);
          const r = await submitSigned("r1", "SIGNED", { ...hh.deps, engine: other.engine });
          expect(r!.lock.state).toBe("posting");
        }
      },
    });
    await runReceive("r1", h.deps, h.ctrl.signal);
    expect(other.log.finalize).toEqual(["SIGNED"]);
    expect(h.posts.filter((u) => u.endsWith("/post"))).toHaveLength(1);
    expect((await record()).lock.state).toBe("posted");
    expect(broadcasts(h)).toEqual([]);
  });

  it("Android picker race: a posting this process just stored, nothing sent yet, is posted by the restarted runner", async () => {
    const id = "rA";
    const base = receive({ id, state: "sign", ...SIGNING }, { id, events: ["created", "contributed"] });
    await store.createReceive(base);
    const s = sim({});
    const h = harness(() => s.engine, { budget: 6 });
    // The signed copy lands while the runner is stopped (app hidden by the file picker)
    expect((await submitSigned(id, "SIGNED", h.deps))!.lock.state).toBe("posting");
    await runReceive(id, h.deps, h.ctrl.signal);
    expect(h.posts.filter((u) => u.endsWith("/post"))).toHaveLength(1);
    expect((await record(id)).lock.state).toBe("posted");
    expect(broadcasts(h)).toEqual([]);
  });

  it("a posting whose proposal this process may have sent is never re-sent by the next runner", async () => {
    const id = "rB";
    await store.createReceive(receive({ id, state: "sign", ...SIGNING }, { id, events: ["created", "contributed"] }));
    const s = sim({ posts: Array.from({ length: 20 }, () => ({ outcome: "transient" as const })) });
    const first = harness(() => s.engine, { budget: 1 });
    await submitSigned(id, "SIGNED", first.deps);
    await runReceive(id, first.deps, first.ctrl.signal);
    expect(first.posts.filter((u) => u.endsWith("/post")).length).toBeGreaterThan(0);
    expect((await record(id)).lock.state).toBe("posting");
    const second = harness(() => s.engine, { budget: 3 });
    await runReceive(id, second.deps, second.ctrl.signal);
    expect(second.posts.filter((u) => u.endsWith("/post"))).toEqual([]);
    expect((await record(id)).lock.fallbackWhy).toBe("post-failed");
  });
});
