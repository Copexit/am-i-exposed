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
