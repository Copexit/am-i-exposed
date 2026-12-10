// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import type { CoinSelectionPlan } from "@/lib/analysis/coin-selection";
import type { PayjoinLock } from "../store";
import { lockedOutpoints, payjoinFit, rankForPayjoin, recipientScriptType } from "../plans";
import { getSigner, setSigner, signerSupport } from "../signer";

const plan = (inputs: number, change: number, paymentAmount = 123_456): CoinSelectionPlan => ({
  selected: Array.from({ length: inputs }, (_, i) => ({ utxo: { txid: String(i).padStart(64, "0"), vout: 0, value: 1, status: { confirmed: true } }, address: "x", hints: [] })),
  change, paymentAmount,
}) as unknown as CoinSelectionPlan;

describe("payjoinFit", () => {
  it("scores 4 for the same type, 2 for one input, 2 for change", () => {
    expect(payjoinFit(plan(1, 5_000), "p2wpkh", "p2wpkh")).toEqual({ sameType: true, oneInput: true, hasChange: true, fitsSize: true, roundAmount: false, score: 8 });
    expect(payjoinFit(plan(2, 0), "p2wpkh", "p2tr")).toMatchObject({ sameType: false, oneInput: false, hasChange: false, fitsSize: true, score: 0 });
    expect(payjoinFit(plan(1, 0), "p2tr", "p2tr").score).toBe(6);
  });

  it("a plan whose signed Original exceeds the size limit does not fit", () => {
    expect(payjoinFit(plan(20, 1_000), "p2wpkh", "p2wpkh").fitsSize).toBe(true);
    expect(payjoinFit(plan(40, 1_000), "p2wpkh", "p2wpkh").fitsSize).toBe(false);
  });

  it("notes a round payment amount", () => {
    expect(payjoinFit(plan(1, 0, 100_000), "p2wpkh", "p2wpkh").roundAmount).toBe(true);
  });
});

describe("rankForPayjoin", () => {
  it("sorts by score, keeps the given order on ties, and drops plans over the size limit", () => {
    const a = { plan: plan(2, 0) }, b = { plan: plan(1, 1_000) }, big = { plan: plan(40, 1_000) }, d = { plan: plan(1, 2_000) };
    const fits = new Map([a, b, big, d].map(e => [e.plan, payjoinFit(e.plan, "p2wpkh", "p2wpkh")]));
    expect(rankForPayjoin([a, b, big, d], fits)).toEqual([b, d, a]);
  });
});

describe("recipientScriptType", () => {
  it("maps addresses to the script type used for their input", () => {
    expect(recipientScriptType("tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx")).toBe("p2wpkh");
    expect(recipientScriptType("tb1pqqqqp399et2xygdj5xreqhjjvcmzhxw4aywxecjdzew6hylgvsesf3hn0c")).toBe("p2tr");
    expect(recipientScriptType("2N3oefVeg6stiTb5Kh3ozCSkaqmx91FDbsm")).toBe("p2sh-p2wpkh");
  });
});

describe("lockedOutpoints", () => {
  it("collects the coins of sessions that still lock them", () => {
    const s = (state: PayjoinLock["state"], outpoints: string[], stopKind?: PayjoinLock["stopKind"]) => ({ lock: { state, outpoints, stopKind } as PayjoinLock });
    const set = lockedOutpoints([s("waiting", ["a:0"]), s("confirming", ["b:1"]), s("paid-payjoin", ["c:0"]), s("stopped", ["d:0"], "not-sent")]);
    expect([...set].sort()).toEqual(["a:0", "b:1"]);
  });
});

describe("signer", () => {
  beforeEach(() => localStorage.clear());

  it("is remembered per wallet id", () => {
    expect(getSigner("w1")).toBeNull();
    setSigner("w1", "coldcard");
    expect(getSigner("w1")).toBe("coldcard");
    expect(localStorage.getItem("ami-signer-w1")).toBe("coldcard");
    expect(getSigner("w2")).toBeNull();
    localStorage.setItem("ami-signer-w3", "garbage");
    expect(getSigner("w3")).toBeNull();
  });

  it("blocks Trezor and BitBox02, notes the unverified devices", () => {
    expect(signerSupport("trezor")).toBe("blocked");
    expect(signerSupport("bitbox02")).toBe("blocked");
    for (const d of ["keystone", "passport", "seedsigner", "other"] as const) expect(signerSupport(d)).toBe("unverified");
    for (const d of ["ledger", "coldcard", "jade", "keepkey", "software"] as const) expect(signerSupport(d)).toBe("ok");
  });
});

describe("sessionChangeIndexes (the Payjoin change address survives a reload)", () => {
  it("reserves the change index an open session's original pays, so the next normal payment skips it", async () => {
    const btc = await import("@scure/btc-signer");
    const { bytesToHex, hexToBytes } = await import("@/lib/bitcoin/hex");
    const { nextChangeIndex } = await import("@/lib/wallet/psbt-builder");
    const { sessionChangeIndexes } = await import("../plans");
    const pub = (b: string) => hexToBytes(b);
    const ch = [0, 1, 2].map((i) => btc.p2wpkh(pub(["0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798", "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5", "02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9"][i]!), btc.TEST_NETWORK));
    const info = (index: number, used: boolean) => ({
      derived: { address: ch[index]!.address!, index, isChange: true },
      addressData: { chain_stats: { tx_count: used ? 1 : 0 }, mempool_stats: { tx_count: 0 } }, txs: [], utxos: [],
    }) as unknown as import("@/lib/analysis/wallet-audit").WalletAddressInfo;
    const infos = [info(0, true), info(1, false), info(2, false)];
    const orig = new btc.Transaction({ allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
    orig.addInput({ txid: "c".repeat(64), index: 0 });
    orig.addOutput({ script: btc.OutScript.encode({ type: "wpkh", hash: new Uint8Array(20).fill(7) }), amount: 10_000n });
    orig.addOutput({ script: ch[1]!.script, amount: 39_000n });
    const lock = (over: Partial<PayjoinLock>): { lock: PayjoinLock } => ({ lock: {
      id: "s1", network: "testnet4", outpoints: ["c".repeat(64) + ":0"], recipient: { address: "tb1q", amount: 1 }, mailboxHash: "ab",
      originalTx: bytesToHex(orig.toBytes(true, false)), originalTxid: orig.id, state: "waiting", createdAt: 1, expiresAt: 2, updatedAt: 1, ...over,
    } });
    expect(nextChangeIndex(infos)).toBe(1);
    const reserved = sessionChangeIndexes([lock({})], infos);
    expect(reserved).toEqual([1]);
    expect(nextChangeIndex(infos, reserved)).toBe(2);
    // A finished session reserves nothing
    expect(sessionChangeIndexes([lock({ state: "paid-payjoin" })], infos)).toEqual([]);
  });
});
