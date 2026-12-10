import { describe, it, expect } from "vitest";
import {
  adviseCoinSelection, effectiveFeeRate, comparePrivacy, noCleanOption, buildCoinInputs, evaluateSelection, outpointOf, rankPlans, MAX_PLANS, PLAN_CRITERIA,
  type CoinSelectionInput, type CoinSelectionAdvice, type CoinSelectionPlan,
} from "../coin-selection";
import type { WalletAddressInfo } from "../wallet-audit";

// ponytail: wall-clock budget; CI runs tests under coverage instrumentation (several times slower), so the
// budget is relaxed only there. Replace with an iteration count if it keeps flaking.
const PERF_BUDGET_MS = process.env.npm_lifecycle_event === "test:coverage" ? 4_000 : 1_500;

let seq = 0;
function coin(value: number, opts: Partial<Omit<CoinSelectionInput, "utxo">> & { txid?: string } = {}): CoinSelectionInput {
  const { txid, ...rest } = opts;
  seq++;
  return {
    utxo: { txid: txid ?? `tx${seq}`, vout: 0, value, status: { confirmed: true } },
    address: `bc1qaddr${seq}`,
    ...rest,
  };
}

function plans(advice: CoinSelectionAdvice) {
  if (advice.kind !== "plans") throw new Error(`expected plans, got ${advice.kind}`);
  return advice;
}
/** Without no-change variants: these tests pin the searches and the cost model, not the absorb option. */
const NO_ABSORB = 0;
const values = (p: { selected: CoinSelectionInput[] }) => p.selected.map(s => s.utxo.value).sort((a, b) => b - a);

describe("adviseCoinSelection", () => {
  it("single coin: prefers spendable change over the smallest coin leaving toxic change", () => {
    const a = plans(adviseCoinSelection([coin(100_000), coin(50_000), coin(25_000)], 20_000, 5, NO_ABSORB));
    // The 25k coin stays an option (least change), ranked second
    expect(a.plans.map(x => values(x))).toEqual([[50_000], [25_000]]);
    const [p] = a.plans;
    expect(p!.strategy).toBe("single-coin");
    // 25k would leave 4,295 sats of toxic change; 50k leaves 29,295
    expect(values(p!)).toEqual([50_000]);
    // 1-in 2-out P2WPKH at 5 sat/vB: 68 + 10.5 + 62 = 140.5, a 141 vB transaction: 705
    expect(p!.fee).toBe(705);
    expect(p!.change).toBe(29_295);
    expect(p!.warnings).toEqual([]);
    expect(a.stonewall).toBeNull();
  });

  it("single coin: still the smallest coin when every option leaves toxic change", () => {
    const p = plans(adviseCoinSelection([coin(28_000), coin(25_000)], 20_000, 5, NO_ABSORB)).plans[0]!;
    expect(values(p)).toEqual([25_000]);
    expect(p.warnings.map(w => w.id)).toEqual(["toxic-change"]);
  });

  it("single coin: a small leftover goes to the fee (changeless)", () => {
    const p = plans(adviseCoinSelection([coin(20_900)], 20_000, 5)).plans[0]!;
    expect(p.change).toBe(0);
    expect(p.fee).toBe(900);
  });

  it("no single coin pays but the wallet does: fewest coins, never insufficient", () => {
    const a = plans(adviseCoinSelection([coin(35_000), coin(30_000), coin(20_000), coin(5_000)], 60_000, 5, NO_ABSORB));
    const p = rankPlans(a.plans, "fewest-coins")[0]!;
    expect(p.strategy).toBe("multi-coin");
    expect(p.selected).toHaveLength(2);
    expect(p.warnings.map(w => w.id)).toContain("merges-origins");
  });

  it("fewest coins prefers a changeless set of the same size", () => {
    // 40k+30k leaves change; 40k+21k lands within the changeless tolerance.
    const a = plans(adviseCoinSelection([coin(40_000), coin(30_000), coin(21_000)], 60_000, 1));
    const p = a.plans[0]!;
    expect(values(p)).toEqual([40_000, 21_000]);
    expect(p.change).toBe(0);
  });

  it("fewest coins breaks ties by fewer distinct origins", () => {
    // Same value pairs; 30k+30k from one tx are one origin.
    const a = plans(adviseCoinSelection([
      coin(30_000, { txid: "solo" }),
      coin(30_000, { txid: "shared", cluster: "shared" }),
      coin(30_000, { txid: "shared", cluster: "shared" }),
    ], 50_000, 1));
    // The solo + shared pair is no better on any count: pruned
    expect(a.plans.map(p => p.strategy)).toEqual(["same-origin"]);
    const p = a.plans[0]!;
    expect(p.selected.every(s => s.utxo.txid === "shared")).toBe(true);
    expect(p.origins).toBe(1);
    expect(p.warnings.map(w => w.id)).not.toContain("merges-origins");
    expect(p.selected[0]!.hints).toContainEqual({ kind: "same-tx", with: 2 });
  });

  it("multi-coin: prefers non-toxic change over the least change", () => {
    // 40k+22.5k leaves 2,292 sats (toxic); 40k+35k leaves 14,792
    const p = plans(adviseCoinSelection([coin(40_000), coin(35_000), coin(22_500)], 60_000, 1, NO_ABSORB)).plans[0]!;
    expect(values(p)).toEqual([40_000, 35_000]);
    expect(p.warnings.map(w => w.id)).not.toContain("toxic-change");
  });

  it("outputs of a batch payout received from someone else are not one origin", () => {
    const a = plans(adviseCoinSelection([
      coin(30_000, { txid: "batch" }),
      coin(30_000, { txid: "batch" }),
    ], 50_000, 1));
    expect(a.plans).toHaveLength(1);
    expect(a.plans[0]!.origins).toBe(2);
    expect(a.plans[0]!.selected[0]!.hints).toContainEqual({ kind: "same-tx", with: 2 });
  });

  it("outputs of a tx the wallet created itself are one origin", () => {
    const p = plans(adviseCoinSelection([
      coin(30_000, { txid: "self", cluster: "self" }),
      coin(30_000, { txid: "self", cluster: "self" }),
    ], 50_000, 1)).plans[0]!;
    expect(p.origins).toBe(1);
  });

  it("leaves out coins worth less than their own input fee", () => {
    // At 50 sat/vB a P2WPKH input costs 3,400 sats: the 1,000-sat coins only add fee
    const a = plans(adviseCoinSelection([coin(100_000), ...Array.from({ length: 20 }, () => coin(1_000))], 50_000, 50));
    expect(a.uneconomical).toBe(20);
    expect(values(a.plans[0]!)).toEqual([100_000]);
  });

  it("rejects a non-positive or non-finite amount or fee rate", () => {
    for (const [amount, rate] of [[0, 5], [-1, 5], [Number.NaN, 5], [1.5, 5], [1000, 0], [1000, Number.POSITIVE_INFINITY]] as const) {
      expect(adviseCoinSelection([coin(50_000)], amount, rate)).toEqual({ kind: "invalid" });
    }
  });

  it("offers a same-origin set first when the fewest set merges origins", () => {
    const addr = "bc1qsharedaddr";
    const a = plans(adviseCoinSelection([
      coin(60_000),
      coin(50_000),
      coin(30_000, { address: addr }),
      coin(25_000, { address: addr }),
      coin(20_000, { address: addr }),
    ], 70_000, 1, NO_ABSORB));
    // Change first (tier c): the same-address set would leave toxic change, so a 2-coin set with
    // small change goes first; the same-address set (no new link) is still offered
    expect(a.plans[0]!.strategy).toBe("multi-coin");
    const same = a.plans.find(p => p.strategy === "same-origin")!;
    expect(same.selected.every(s => s.address === addr)).toBe(true);
    expect(same.selected).toHaveLength(3);
    expect(same.origins).toBe(1);
    expect(same.selected[1]!.hints).toContainEqual({ kind: "same-address", with: 1 });
  });

  it("outputs of one CoinJoin are not treated as the same origin", () => {
    const a = plans(adviseCoinSelection([
      coin(50_000, { txid: "cj", origin: "mixed" }),
      coin(50_000, { txid: "cj", origin: "mixed" }),
    ], 80_000, 1));
    const p = a.plans[0]!;
    expect(p.origins).toBe(2);
    expect(p.selected[0]!.hints[0]).toEqual({ kind: "coinjoin" });
  });

  it("warns when CoinJoin outputs are mixed with other coins", () => {
    const p = plans(adviseCoinSelection([coin(50_000, { origin: "mixed" }), coin(40_000)], 80_000, 1)).plans[0]!;
    expect(p.warnings[0]).toMatchObject({ id: "coinjoin-mix", severity: "high" });
  });

  it("warns when outputs of different CoinJoins are merged", () => {
    const p = plans(adviseCoinSelection([coin(50_000, { origin: "mixed" }), coin(50_000, { origin: "mixed" })], 80_000, 1)).plans[0]!;
    expect(p.warnings[0]).toMatchObject({ id: "coinjoin-merge" });
  });

  it("flags reused addresses and mixed script types", () => {
    const p = plans(adviseCoinSelection([
      coin(50_000, { reusedAddress: true }),
      coin(50_000, { address: "3Pxyz" }),
    ], 80_000, 1)).plans[0]!;
    expect(p.selected.find(s => s.reusedAddress)!.hints).toContainEqual({ kind: "reused-address" });
    expect(p.warnings.map(w => w.id)).toContain("mixed-scripts");
  });

  it("insufficient only when the whole wallet cannot pay, with the shortfall", () => {
    const a = adviseCoinSelection([coin(30_000), coin(20_000)], 60_000, 1);
    expect(a.kind).toBe("insufficient");
    if (a.kind !== "insufficient") return;
    // 2-in 1-out P2WPKH at 1 sat/vB: 68*2 + 10.5 + 31 = 177.5, so 178
    expect(a.spendable).toBe(50_000);
    expect(a.shortfall).toBe(10_178);
  });

  it("never selects dust and reports how many were left out", () => {
    const a = plans(adviseCoinSelection([coin(500), coin(30_000)], 20_000, 1));
    expect(a.dustExcluded).toBe(1);
    expect(values(a.plans[0]!)).toEqual([30_000]);
  });

  it("reports Stonewall feasibility in the multi-coin case", () => {
    expect(plans(adviseCoinSelection([coin(40_000), coin(40_000), coin(40_000), coin(40_000)], 60_000, 1)).stonewall).toBe(true);
    expect(plans(adviseCoinSelection([coin(40_000), coin(40_000)], 60_000, 1)).stonewall).toBe(false);
  });

  it("stays fast with thousands of coins in same-tx groups", () => {
    const many = Array.from({ length: 3_000 }, (_, i) => coin(10_000 + (i % 150) * 13, { txid: `grp${i % 20}`, cluster: `grp${i % 20}` }));
    const start = performance.now();
    const a = plans(adviseCoinSelection(many, 400_000, 2, NO_ABSORB));
    expect(performance.now() - start).toBeLessThan(PERF_BUDGET_MS);
    // Change before links: a changeless set first (4 groups: counts as big change by the guard, still
    // better than the one-cluster set's toxic change)
    expect([a.plans[0]!.strategy, a.plans[0]!.change]).toEqual(["no-change", 0]);
  });

  it("stays fast on large wallets", () => {
    const many = Array.from({ length: 400 }, (_, i) => coin(1_000 + i * 37));
    const start = performance.now();
    const a = plans(adviseCoinSelection(many, 150_000, 2));
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(a.plans.at(-1)!.inputTotal).toBeGreaterThanOrEqual(150_000);
  });
});

describe("adviseCoinSelection: no-change plan", () => {
  const strategies = (a: CoinSelectionAdvice) => plans(a).plans.map(p => p.strategy);

  it("tester case 1: 60k cannot pay 60k plus fee alone, so 35k + 26k pay it with no change", () => {
    const a = plans(adviseCoinSelection([coin(60_000), coin(35_000), coin(26_000)], 60_000, 1));
    expect(a.plans.map(p => p.strategy)).toEqual(["no-change"]);
    expect(values(a.plans[0]!)).toEqual([35_000, 26_000]);
    expect(a.plans[0]!.change).toBe(0);
  });

  it("tester case 2: one big coin pays with big change; the changeless pair goes first (rule 4)", () => {
    const a = plans(adviseCoinSelection([coin(500_000), coin(41_000), coin(20_000)], 60_000, 1));
    expect(a.plans.map(p => p.strategy)).toEqual(["no-change", "single-coin"]);
    const [noChange, single] = a.plans;
    expect(values(noChange!)).toEqual([41_000, 20_000]);
    expect(noChange!.change).toBe(0);
    expect(noChange!.fee).toBe(1_000);
    expect(noChange!.absorbed).toBe(822); // 1,000 minus the 178-sat fee of a 1-output tx
    expect(single!.change).toBeGreaterThan(400_000);
  });

  it("finds an exact match within the window and ignores sums past it", () => {
    // Window at 1 sat/vB for 2 P2WPKH inputs: sum in [100,178, 101,209]
    expect(values(plans(adviseCoinSelection([coin(1_000_000), coin(60_000), coin(40_178)], 100_000, 1, NO_ABSORB)).plans.find(p => p.strategy === "no-change")!)).toEqual([60_000, 40_178]);
    // 60k + 41.3k leaves 1,091 sats of change after the 2-output fee: not changeless
    expect(strategies(adviseCoinSelection([coin(1_000_000), coin(60_000), coin(41_300)], 100_000, 1, NO_ABSORB))).toEqual(["single-coin", "multi-coin"]);
    // Below the target: cannot pay
    expect(strategies(adviseCoinSelection([coin(1_000_000), coin(60_000), coin(40_100)], 100_000, 1, NO_ABSORB))).toEqual(["single-coin"]);
  });

  it("uses up to 3 inputs and never 4", () => {
    const three = plans(adviseCoinSelection([coin(1_000_000), coin(40_000), coin(35_000), coin(25_300)], 100_000, 1)).plans;
    expect(three.find(p => p.strategy === "no-change")!.selected).toHaveLength(3);
    expect(strategies(adviseCoinSelection([coin(1_000_000), coin(25_000), coin(25_000), coin(25_000), coin(25_300)], 100_000, 1))).toEqual(["single-coin"]);
  });

  it("prefers fewer inputs, then the least fee", () => {
    const p = plans(adviseCoinSelection([coin(1_000_000), coin(60_000), coin(40_900), coin(40_200), coin(30_000), coin(20_000), coin(10_300)], 100_000, 1))
      .plans.find(x => x.strategy === "no-change")!;
    expect(values(p)).toEqual([60_000, 40_200]);
  });

  it("prefers a same-origin set even with more inputs", () => {
    const addr = "bc1qsameorigin";
    const p = plans(adviseCoinSelection([
      coin(1_000_000), coin(60_000), coin(40_200),
      coin(50_000, { address: addr }), coin(30_000, { address: addr }), coin(20_300, { address: addr }),
    ], 100_000, 1));
    // Links nothing new and leaves no change: first; the single coin is only cheaper by under 1,000 sats
    expect(p.plans[0]!.strategy).toBe("no-change");
    expect(p.plans[0]!.selected.every(s => s.address === addr)).toBe(true);
    expect(p.plans[0]!.origins).toBe(1);
  });

  it("a same-address set with no change (no new link) ranks above one coin with change", () => {
    expect(strategies(adviseCoinSelection([coin(150_000), coin(60_000, { address: "bc1qx" }), coin(40_200, { address: "bc1qx" })], 100_000, 1))[0])
      .toBe("no-change");
  });

  it("rule 4: a changeless merge of two unrelated coins ranks above one coin with toxic, big or huge change", () => {
    for (const big of [105_000, 210_000, 450_000, 1_000_000]) {
      expect(strategies(adviseCoinSelection([coin(big), coin(60_000), coin(40_200)], 100_000, 1, NO_ABSORB))).toEqual(["no-change", "single-coin"]);
    }
    // A coin that pays with no change too: equal change, fewer links, the single coin first
    expect(strategies(adviseCoinSelection([coin(100_500), coin(60_000), coin(40_200)], 100_000, 1, NO_ABSORB))[0]).toBe("single-coin");
  });

  it("never merges CoinJoin outputs when one coin pays alone, even two of the same CoinJoin", () => {
    const a = plans(adviseCoinSelection([
      coin(500_000),
      coin(41_000, { txid: "cj", origin: "mixed" }),
      coin(20_000, { txid: "cj", origin: "mixed" }),
    ], 60_000, 1));
    // A high-severity plan is shown only when nothing else pays
    expect(a.plans.map(p => p.strategy)).toEqual(["single-coin"]);
    // Mixed with a plain coin
    expect(strategies(adviseCoinSelection([coin(450_000), coin(60_000, { origin: "mixed" }), coin(40_200)], 100_000, 1)))
      .toEqual(["single-coin"]);
    // Rule 9: with no single coin, merging only CoinJoin outputs is allowed (not a fallback), still with its high warning
    const only = plans(adviseCoinSelection([coin(41_000, { txid: "cj", origin: "mixed" }), coin(20_000, { txid: "cj", origin: "mixed" })], 60_000, 1)).plans;
    expect(only.map(p => [p.strategy, p.fallback, p.facts.softLinks])).toEqual([["no-change", false, true]]);
    expect(only[0]!.warnings[0]).toMatchObject({ id: "coinjoin-merge", severity: "high", count: 2 });
  });

  it("window edges at 1 sat/vB: upper edge included, 1 sat past excluded, 1 sat short of the lower edge excluded", () => {
    // 2 P2WPKH inputs paying 100k: pays from 100,178, changeless up to 101,209
    const pair = (x: number) => plans(adviseCoinSelection([coin(1_000_000), coin(60_000), coin(x)], 100_000, 1, NO_ABSORB)).plans.find(p => p.strategy === "no-change");
    expect(pair(41_209)).toMatchObject({ change: 0, fee: 1_209, absorbed: 1_031 });
    expect(pair(41_210)).toBeUndefined();
    expect(pair(40_178)).toMatchObject({ change: 0, fee: 178, absorbed: 0 });
    expect(pair(40_177)).toBeUndefined();
  });

  it("a changeless single coin comes first; a changeless pair only cheaper by under 1,000 sats is not listed", () => {
    expect(strategies(adviseCoinSelection([coin(100_500), coin(60_000), coin(40_200)], 100_000, 1))).toEqual(["single-coin"]);
  });

  it("stays fast with 3,000 coins and no changeless set", () => {
    // Even values: every pair and triple misses an odd window
    const many = Array.from({ length: 3_000 }, (_, i) => coin(2_000 + i * 2));
    const start = performance.now();
    const a = plans(adviseCoinSelection([coin(10_000_000), ...many], 9_990_000, 3));
    expect(performance.now() - start).toBeLessThan(PERF_BUDGET_MS);
    expect(a.plans[0]!.strategy).toBe("single-coin");
  });

  it("stays fast with 3,000 coins and finds a changeless triple", () => {
    const many = Array.from({ length: 3_000 }, (_, i) => coin(5_000 + i * 7));
    const start = performance.now();
    const a = plans(adviseCoinSelection([coin(5_000_000), ...many], 40_000, 2));
    expect(performance.now() - start).toBeLessThan(PERF_BUDGET_MS);
    expect(a.plans.some(p => p.strategy === "no-change" && p.change === 0)).toBe(true);
  });
});

describe("buildCoinInputs", () => {
  it("marks CoinJoin funding txs and reused addresses", () => {
    const cjTx = {
      txid: "cjtx",
      vin: Array.from({ length: 5 }, (_, i) => ({ txid: `in${i}`, vout: 0, prevout: { value: 100_100, scriptpubkey_address: `bc1qin${i}`, scriptpubkey_type: "v0_p2wpkh" } })),
      vout: Array.from({ length: 5 }, (_, i) => ({ value: 100_000, scriptpubkey_address: `bc1qout${i}`, scriptpubkey_type: "v0_p2wpkh" })),
      status: { confirmed: true },
    };
    const infos = [{
      derived: { address: "bc1qout0" },
      addressData: { chain_stats: { funded_txo_count: 2 }, mempool_stats: { funded_txo_count: 0 } },
      txs: [cjTx],
      utxos: [{ txid: "cjtx", vout: 0, value: 100_000, status: { confirmed: true } }],
    }] as unknown as WalletAddressInfo[];
    const [c] = buildCoinInputs(infos);
    expect(c).toMatchObject({ address: "bc1qout0", origin: "mixed", reusedAddress: true });
  });

  it("links outputs of a tx the wallet funded to its inputs (one cluster) and classes them as change", () => {
    const selfTx = {
      txid: "selftx",
      vin: [{ txid: "prev", vout: 0, prevout: { value: 90_000, scriptpubkey_address: "bc1qmine", scriptpubkey_type: "v0_p2wpkh" } }],
      vout: [{ value: 50_000, scriptpubkey_address: "bc1qmerchant" }, { value: 39_000, scriptpubkey_address: "bc1qchange" }],
      status: { confirmed: true },
    };
    const infos = [
      { derived: { address: "bc1qmine" }, addressData: null, txs: [selfTx], utxos: [] },
      { derived: { address: "bc1qchange" }, addressData: null, txs: [selfTx], utxos: [{ txid: "selftx", vout: 1, value: 39_000, status: { confirmed: true } }] },
      { derived: { address: "bc1qmine2" }, addressData: null, txs: [], utxos: [{ txid: "other", vout: 0, value: 5_000, status: { confirmed: true } }] },
    ] as unknown as WalletAddressInfo[];
    const [change, other] = buildCoinInputs(infos);
    expect(change).toMatchObject({ origin: "change", reusedAddress: false });
    expect(other!.origin).toBe("unknown");
    expect(change!.cluster).not.toBe(other!.cluster);
  });
});

describe("adviseCoinSelection: Privacy first tiers", () => {
  it("mixed outputs: spent whole when they match, never for a small payment with large change unless nothing else pays", () => {
    // A mixed coin that matches the payment is the best plan
    const exact = plans(adviseCoinSelection([coin(500_000), coin(100_200, { origin: "mixed" })], 100_000, 1)).plans;
    expect(exact.map(p => [p.strategy, p.fallback, p.facts.change])).toEqual([["single-coin", false, "none"]]);
    expect(exact[0]!.selected[0]!.origin).toBe("mixed");
    // Small payment: the mixed coin would leave change larger than the payment
    const small = plans(adviseCoinSelection([coin(1_000_000, { origin: "mixed" }), coin(300_000), coin(30_000)], 50_000, 1)).plans;
    expect(small.every(p => p.selected.every(c => c.origin !== "mixed"))).toBe(true);
    // Nothing else pays: shown, with a warning
    const only = plans(adviseCoinSelection([coin(1_000_000, { origin: "mixed" }), coin(30_000)], 50_000, 1)).plans;
    expect(only.map(p => p.fallback)).toEqual([true]);
    expect(only[0]!.warnings[0]).toMatchObject({ id: "mixed-change", severity: "high" });
  });

  it("CoinJoin change is not mixed: flagged, its change is toxic, and it loses to a clean coin", () => {
    const a = plans(adviseCoinSelection([coin(400_000, { origin: "coinjoin-change" }), coin(450_000)], 100_000, 1));
    expect(values(a.plans[0]!)).toEqual([450_000]);
    const cj = plans(adviseCoinSelection([coin(400_000, { origin: "coinjoin-change" })], 100_000, 1)).plans[0]!;
    expect(cj.facts.change).toBe("toxic");
    expect(cj.warnings.map(w => w.id)).toContain("coinjoin-change");
    expect(cj.selected[0]!.hints).toEqual([{ kind: "coinjoin-change" }]);
  });

  it("evaluates multi-coin sets even when one coin covers, and merging within a cluster is free", () => {
    const a = plans(adviseCoinSelection([
      coin(5_000_000, { cluster: "k" }),
      coin(75_000, { cluster: "k" }),
      coin(40_000, { cluster: "k" }),
    ], 100_000, 1));
    expect(a.plans[0]!.strategy).toBe("same-origin");
    expect(values(a.plans[0]!)).toEqual([75_000, 40_000]);
    expect(a.plans[0]!.origins).toBe(1);
    expect(a.plans[0]!.selected[1]!.hints).toContainEqual({ kind: "linked", with: 1 });
    // The 5M coin needs fewer inputs (tier g), so it stays an option
    expect(a.plans.map(p => p.strategy)).toContain("single-coin");
  });

  it("returns a few plans, one per strategy, each with its facts and decision path", () => {
    const a = plans(adviseCoinSelection([
      coin(5_000_000), coin(70_000, { cluster: "k" }), coin(40_000, { cluster: "k" }), coin(60_000), coin(40_250),
    ], 100_000, 1));
    expect(a.plans.length).toBeLessThanOrEqual(3);
    expect(new Set(a.plans.map(p => p.strategy)).size).toBe(a.plans.length);
    for (const p of a.plans) expect(p.path[0]!.tier).toBe("a");
  });

  it("an inferred link (descendants of one payment's outputs) is a probable link, not a new one", () => {
    const a = plans(adviseCoinSelection([
      coin(5_000_000), coin(75_000, { cluster: "a", group: "k" }), coin(40_000, { cluster: "b", group: "k" }),
    ], 100_000, 1));
    const p = a.plans.find(x => x.strategy === "probably-linked")!;
    expect([p.origins, p.groups, p.facts.links, p.facts.probable]).toEqual([2, 1, 0, 1]);
    expect(p.selected[1]!.hints).toContainEqual({ kind: "probably-linked", with: 1 });
    expect(p.warnings.map(w => w.id)).not.toContain("merges-origins");
    expect(p.path).toContainEqual({ tier: "f", id: "probable", ok: null, n: 1 });
  });

  it("change classes: big over the payment, huge from 10x, toxic under 10,000 sats or from a CoinJoin coin", () => {
    const cls = (big: number) => plans(adviseCoinSelection([coin(big)], 100_000, 1)).plans[0]!.facts.change;
    expect(cls(150_000)).toBe("small");
    expect(cls(500_000)).toBe("big");
    expect(cls(1_090_000)).toBe("big");
    expect(cls(1_110_000)).toBe("huge");
    expect(cls(106_000)).toBe("toxic");
  });

  it("guard: a merge of 3 or more unrelated groups counts as big change, so it beats huge change but not big or small change", () => {
    const huge = plans(adviseCoinSelection([coin(100_000_000), coin(40_000), coin(40_000), coin(40_000)], 100_000, 1));
    expect(values(huge.plans[0]!)).toEqual([40_000, 40_000, 40_000]);
    const big = plans(adviseCoinSelection([coin(300_000), coin(40_000), coin(40_000), coin(40_000)], 100_000, 1));
    expect(values(big.plans[0]!)).toEqual([300_000]);
    const six = plans(adviseCoinSelection([coin(150_000), ...Array.from({ length: 6 }, () => coin(17_000))], 100_000, 1));
    expect(values(six.plans[0]!)).toEqual([150_000]);
  });

  it("stays fast with about 1,000 coins across clusters and origins", () => {
    const origins = ["change", "received", "self", "mixed", "coinjoin-change", "unknown"] as const;
    const many = Array.from({ length: 1_000 }, (_, i) =>
      coin(20_000 + ((i * 7_919) % 5_000_000), { cluster: `k${i % 37}`, origin: origins[i % origins.length] }));
    const ms: number[] = [];
    for (const amount of [50_000, 600_000, 3_000_000, 40_000_000, 600_000_000]) {
      const start = performance.now();
      const a = adviseCoinSelection(many, amount, 5);
      ms.push(performance.now() - start);
      expect(ms.at(-1)!).toBeLessThan(PERF_BUDGET_MS / 3);
      expect(a.kind).not.toBe("invalid");
    }
    // 600M needs ~130 coins: a fewest-coins leaf that recounted origins (O(k)) made it ~6x the cheapest
    // amount (230 vs 38 ms); with O(1) leaves it is about the same. A ratio to the median of the
    // other amounts holds under machine load (CI runners measured ~4x the fastest one).
    const others = ms.slice(0, -1).sort((x, y) => x - y);
    expect(ms.at(-1)!).toBeLessThan(5 * (others[1]! + others[2]!) / 2 + 10);
  });
});

describe("adviseCoinSelection: options", () => {
  // Two payment-sized coins, a cluster of small ones, plain small ones, a CoinJoin change coin
  const wallet = () => [
    coin(900_000), coin(260_000), coin(130_000, { origin: "coinjoin-change" }),
    coin(70_000, { cluster: "k", txid: "k1" }), coin(45_000, { cluster: "k", txid: "k2" }), coin(30_000, { cluster: "k", txid: "k3" }),
    coin(61_000), coin(40_500), coin(25_000), coin(12_000),
  ];
  const ORDER = { none: 0, small: 1, big: 2, huge: 3, toxic: 4 } as const;
  /** The facts Pareto compares, with the raw fee (a plan dominated with the raw fee is dominated with the tolerance too) */
  const dims = (p: CoinSelectionPlan) => {
    const f = p.facts;
    return [f.violations.length, Number(!f.known), f.links, Number(!f.softLinks), ORDER[f.change], f.detectable.length, f.probable, f.inputs, p.fee, p.change];
  };

  it("returns more than one plan per strategy, distinct, none dominated by another", () => {
    const a = plans(adviseCoinSelection(wallet(), 100_000, 2));
    expect(a.plans.length).toBeGreaterThan(3);
    expect(a.plans.length).toBeLessThanOrEqual(MAX_PLANS);
    const ids = a.plans.map(p => p.selected.map(outpointOf).sort().join() + (p.absorbsChange ? "+absorb" : ""));
    expect(new Set(ids).size).toBe(ids.length);
    for (const p of a.plans) {
      for (const o of a.plans) {
        if (o === p) continue;
        const [dp, d] = [dims(p), dims(o)];
        const dominates = d.every((v, k) => v <= dp[k]!) && d.some((v, k) => v < dp[k]!);
        expect(dominates).toBe(false);
      }
    }
    // Privacy first: the advisor's own order
    expect(rankPlans(a.plans, "privacy")).toEqual(a.plans);
  });

  it("prunes a plan another beats on cost, fee, change and links", () => {
    // 50k + 50k (one tx, own cluster) leaves the same change as 50k + 50k of two origins, with fewer links: the latter goes
    const a = plans(adviseCoinSelection([
      coin(50_000, { txid: "own", cluster: "own" }), { ...coin(50_000, { txid: "own", cluster: "own" }), utxo: { txid: "own", vout: 1, value: 50_000, status: { confirmed: true } } },
      coin(50_000), coin(50_000),
    ], 60_000, 1));
    expect(a.plans.map(p => [p.strategy, p.origins])).toEqual([["same-origin", 1]]);
  });

  it("keeps each criterion's best plan and orders by each criterion", () => {
    // 61,000 + 40,500 pays 100,800 at 2 sat/vB with no change
    const a = plans(adviseCoinSelection(wallet(), 100_800, 2));
    for (const c of PLAN_CRITERIA) {
      const ranked = rankPlans(a.plans, c);
      expect(ranked).toHaveLength(a.plans.length);
      if (c === "privacy") {
        for (let i = 1; i < ranked.length; i++) expect(comparePrivacy(ranked[i - 1]!, ranked[i]!)).toBeLessThanOrEqual(0);
        continue;
      }
      const key = (p: CoinSelectionPlan) =>
        c === "least-change" ? p.change : c === "no-change" ? Number(p.change > 0) : c === "fewest-coins" ? p.selected.length : p.fee;
      expect(ranked.map(key)).toEqual(ranked.map(key).sort((x, y) => x - y));
    }
    // A changeless plan exists, so No change if possible and Least change start with one
    expect(rankPlans(a.plans, "no-change")[0]!.change).toBe(0);
    expect(rankPlans(a.plans, "least-change")[0]!.change).toBe(0);
    expect(rankPlans(a.plans, "fewest-coins")[0]!.selected).toHaveLength(Math.min(...a.plans.map(p => p.selected.length)));
  });

  it("evaluates a manual selection exactly as the advisor builds the same set", () => {
    const w = wallet();
    for (const [amount, rate] of [[100_000, 2], [60_000, 1], [150_000, 5]] as const) {
      for (const p of plans(adviseCoinSelection(w, amount, rate)).plans) {
        const e = evaluateSelection(w, new Set(p.selected.map(outpointOf)), amount, rate, { absorb: p.absorbsChange });
        expect(e).toEqual({ kind: "plan", plan: p });
      }
    }
  });

  it("evaluates any manual set, warns on CoinJoin merges, and reports a shortfall", () => {
    const w = [coin(50_000, { origin: "mixed" }), coin(40_000, { origin: "mixed" }), coin(30_000)];
    const merge = evaluateSelection(w, new Set(w.map(outpointOf)), 100_000, 1);
    if (merge.kind !== "plan") throw new Error(merge.kind);
    expect(merge.plan.warnings[0]).toMatchObject({ id: "coinjoin-mix", severity: "high" });
    expect(merge.plan.fallback).toBe(false);
    expect(merge.plan.facts.violations).toContain("coinjoin");
    expect(evaluateSelection(w, new Set([outpointOf(w[2]!)]), 100_000, 1)).toEqual({ kind: "insufficient", total: 30_000, shortfall: 70_110 });
    expect(evaluateSelection(w, new Set(), 100_000, 1)).toEqual({ kind: "invalid" });
    expect(evaluateSelection(w, new Set([outpointOf(w[0]!)]), 0, 1)).toEqual({ kind: "invalid" });
  });

  it("stays well under a second with 1,000 coins", () => {
    const many = Array.from({ length: 1_000 }, (_, i) =>
      coin(3_000 + ((i * 7919) % 400_000), i % 3 === 0 ? { cluster: `c${i % 40}`, txid: `c${i}` } : {}));
    const start = performance.now();
    const a = plans(adviseCoinSelection(many, 250_000, 3));
    const ms = performance.now() - start;
    expect(ms).toBeLessThan(800);
    expect(a.plans.length).toBeGreaterThan(0);
    const e = evaluateSelection(many, new Set(many.slice(0, 50).map(outpointOf)), 250_000, 3);
    expect(e.kind).toBe("plan");
  });
});

describe("adviseCoinSelection: small change paid to miners (no-change variant)", () => {
  /**
   * Synthetic replica of a tester's signet wallet (fake txids and addresses):
   * one big change coin, two siblings of one payment, two small receipts.
   */
  const replica = () => [
    coin(165_519_188, { origin: "change" }),
    coin(3_296_321, { txid: "pay", origin: "change", cluster: "p1", group: "pay" }),
    { ...coin(2_399_400, { txid: "pay", origin: "change", cluster: "p2", group: "pay" }), utxo: { txid: "pay", vout: 1, value: 2_399_400, status: { confirmed: true } } },
    coin(64_332, { origin: "received" }),
    coin(38_625, { origin: "received" }),
  ];

  it("tester case at 100,000: the receipts' no-change pair first (rule 4), then the smallest change coin alone", () => {
    const w = replica();
    const a = plans(adviseCoinSelection(w, 100_000, 5));
    expect(values(a.plans[0]!)).toEqual([64_332, 38_625]);
    expect(values(a.plans[1]!)).toEqual([2_399_400]);
    expect(a.plans[1]!.facts).toMatchObject({ violations: [], links: 0, change: "huge" });
    const pair = a.plans.find(p => values(p).join() === "64332,38625")!;
    expect([pair.absorbsChange, pair.change, pair.fee, pair.absorbed]).toEqual([true, 0, 2_957, 2_067]);
    expect(pair.facts).toMatchObject({ violations: [], links: 1, change: "none" });
    expect(pair.warnings.map(w => w.id)).toEqual(["merges-origins"]);
    // The siblings of one payment merged: change merge and same-tx violations, never first
    const sib = a.plans.find(p => values(p).join() === "3296321,2399400");
    if (sib) expect(sib.facts.violations).toEqual(["change-merge", "same-tx"]);
    // The same pair with its 1,912 sats of toxic change is not listed next to its no-change twin
    expect(a.plans.some(p => values(p).join() === "64332,38625" && !p.absorbsChange)).toBe(false);
    const first = pair;
    // Manual: the same coins, absorb asked, give the same plan
    const e = evaluateSelection(w, new Set(first!.selected.map(outpointOf)), 100_000, 5, { absorb: true });
    expect(e).toEqual({ kind: "plan", plan: first });
  });

  it("manual selection: the small-change plan as picked, the variant when asked and within the max extra fee", () => {
    const w = replica();
    const pair = new Set([outpointOf(w[3]!), outpointOf(w[4]!)]);
    const plain = evaluateSelection(w, pair, 100_000, 5);
    if (plain.kind !== "plan") throw new Error(plain.kind);
    expect([plain.plan.change, plain.plan.fee]).toEqual([1_912, 1_045]);
    expect(plain.plan.warnings.map(x => x.id)).toContain("toxic-change");
    // Above the max extra fee: no variant, no pointer
    const strict = evaluateSelection(w, pair, 100_000, 5, { maxAbsorb: 1_000, absorb: true });
    if (strict.kind !== "plan") throw new Error(strict.kind);
    expect([strict.plan.absorbsChange, strict.plan.change]).toEqual([false, 1_912]);
  });

  it("notes an extra fee above 10% of the payment but keeps the variant; max 0 turns variants off", () => {
    const a = plans(adviseCoinSelection([coin(25_000)], 20_000, 5));
    const v = a.plans.find(p => p.absorbsChange)!;
    expect(v.warnings.find(w => w.id === "extra-fee")).toMatchObject({ severity: "low", count: 22 });
    expect(plans(adviseCoinSelection([coin(25_000)], 20_000, 5, 0)).plans.some(p => p.absorbsChange)).toBe(false);
  });
});

describe("adviseCoinSelection: max extra fee counts the saved change output", () => {
  it("at 50 sat/vB, 2,950 sats of change is absorbable (4,500 extra), 3,950 is not (5,500 > 5,000)", () => {
    const v = plans(adviseCoinSelection([coin(110_000)], 100_000, 50)).plans;
    expect(v.find(p => p.absorbsChange)).toMatchObject({ absorbed: 4_500, fee: 10_000, change: 0 });
    // Its 2,950 sats of toxic change are not listed next to the twin
    expect(v.some(p => !p.absorbsChange)).toBe(false);
    const none = plans(adviseCoinSelection([coin(111_000)], 100_000, 50)).plans;
    expect(none.some(p => p.absorbsChange)).toBe(false);
    expect(none[0]!.change).toBe(3_950);
  });
});

describe("evaluateSelection: the advisor's coin set", () => {
  it("leaves frozen coins out of the origins, as the advisor does, unless included", () => {
    // A and B are linked only through the frozen coin F (A shares its address, B its cluster)
    const A = coin(60_000, { address: "bc1qshared" });
    const F = coin(10_000, { address: "bc1qshared", cluster: "c1", frozen: true });
    const B = coin(50_000, { cluster: "c1" });
    const pair = new Set([outpointOf(A), outpointOf(B)]);
    const advised = plans(adviseCoinSelection([A, B], 100_000, 1)).plans.find(p => p.selected.length === 2 && !p.absorbsChange)!;
    expect(advised.groups).toBe(2);
    expect(evaluateSelection([A, F, B], pair, 100_000, 1)).toEqual({ kind: "plan", plan: advised });
    const withFrozen = evaluateSelection([A, F, B], pair, 100_000, 1, { includeFrozen: true });
    if (withFrozen.kind !== "plan") throw new Error(withFrozen.kind);
    expect(withFrozen.plan.groups).toBe(1);
  });
});

describe("Privacy first is a total order", () => {
  /** A plan with only the facts the ranking reads; the fee quantized from the lowest fee among the plans. */
  const plan = (fee: number, change: number, id: string): CoinSelectionPlan => ({
    strategy: "single-coin", fallback: false,
    facts: { violations: [], known: false, links: 0, softLinks: false, change: "small", detectable: [], probable: 0, inputs: 1, fee, changeCoins: [] },
    selected: [{ utxo: { txid: id, vout: 0, value: 1, status: { confirmed: true } }, address: "x", hints: [] }],
    inputTotal: 0, paymentAmount: 50_000, fee, change, absorbed: 0, vsize: 140, absorbsChange: false, origins: 1, groups: 1, warnings: [], labelRules: [], path: [],
  });
  const permutations = <T,>(xs: T[]): T[][] => xs.length <= 1 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map(p => [x, ...p]));
  const key = (ps: CoinSelectionPlan[]) => ps.map(p => p.selected[0]!.utxo.txid).join();

  it("the review's cycle (fee/change 0/3000, 900/2000, 1800/1000 at 50k) ranks the same for every input order", () => {
    const ps = [plan(0, 3_000, "A"), plan(900, 2_000, "B"), plan(1_800, 1_000, "C")];
    const orders = new Set(permutations(ps).map(p => key(rankPlans(p, "privacy"))));
    // A and B share the first fee step (under 1,000 sats from the lowest): less change first; C is a step up
    expect([...orders]).toEqual(["B,A,C"]);
  });

  it("randomized: any set of plans ranks the same whatever the input order, under every criterion", () => {
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % n; };
    for (let round = 0; round < 200; round++) {
      const ps = Array.from({ length: 5 }, (_, i) => {
        const p = plan(rnd(4_000), rnd(5_000), `p${i}`);
        p.facts = { ...p.facts, links: rnd(3), inputs: 1 + rnd(3), change: (["none", "small", "big"] as const)[rnd(3)]! };
        return p;
      });
      for (const c of PLAN_CRITERIA) {
        const expected = key(rankPlans(ps, c));
        for (let k = 0; k < 6; k++) {
          const shuffled = [...ps].sort(() => rnd(3) - 1);
          expect(key(rankPlans(shuffled, c))).toBe(expected);
        }
      }
    }
  });
});

describe("No clean option", () => {
  it("never offers the same coins twice: Option B is the first plan with other coins, or no panel", () => {
    // Two change coins pay only together: the merge with change and its no-change twin are the same coins
    const a = plans(adviseCoinSelection([coin(70_000, { origin: "change" }), coin(45_000, { origin: "change" })], 100_000, 2, 20_000));
    expect(new Set(a.plans.map(p => p.selected.map(outpointOf).sort().join())).size).toBe(1);
    expect(noCleanOption(a.plans)).toBeNull();
  });
});

describe("sibling merges count once", () => {
  it("both outputs of one self-transfer, even with no inferred cluster joining them: one violation, no link, no guard", () => {
    const sib = [
      coin(60_000, { txid: "selfx", origin: "self", cluster: "a" }),
      { ...coin(50_000, { txid: "selfx", origin: "self", cluster: "b" }), utxo: { txid: "selfx", vout: 1, value: 50_000, status: { confirmed: true } } },
    ];
    const e = evaluateSelection(sib, new Set(sib.map(outpointOf)), 100_000, 1);
    if (e.kind !== "plan") throw new Error(e.kind);
    expect(e.plan.facts).toMatchObject({ violations: ["same-tx"], links: 0, probable: 0 });
    expect(e.plan.groups).toBe(1);
    expect(e.plan.warnings.map(w => w.id)).not.toContain("merges-origins");
  });
});


describe("adviseCoinSelection: outputs sized by script type", () => {
  // One P2WPKH coin, change: fee = (10.5 base + 68 input + payment output + 31 change), rounded up, at 1 sat/vB.
  const fee = (recipientType?: string, address?: string) =>
    plans(adviseCoinSelection([coin(100_000, address ? { address } : {})], 50_000, 1, NO_ABSORB, recipientType ? { recipientType } : {})).plans[0]!.fee;

  it("sizes the payment output from the recipient's type, P2WPKH when unknown", () => {
    expect(fee()).toBe(141);
    expect(fee("unknown")).toBe(141);
    expect(fee("p2wpkh")).toBe(141);
    expect(fee("p2sh")).toBe(142);
    expect(fee("p2pkh")).toBe(144);
    expect(fee("p2tr")).toBe(153);
    expect(fee("p2wsh")).toBe(153);
  });

  it("sizes the change output from the wallet's own type", () => {
    // P2TR coin: 10.5 + 58 + 31 payment + 43 change
    expect(fee(undefined, "bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297")).toBe(143);
  });

  it("evaluateSelection sizes outputs the same way", () => {
    const w = [coin(100_000, { address: "bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297" })];
    const e = evaluateSelection(w, new Set(w.map(outpointOf)), 50_000, 1, { recipientType: "p2pkh" });
    expect(e.kind === "plan" && e.plan.fee).toBe(Math.ceil(10.5 + 58 + 34 + 43));
  });
});

describe("adviseCoinSelection: an 11-coin wallet (Android report: the app hung after Suggest)", () => {
  // 3 clusters, mixed values from dust-adjacent to whole coins, change and CoinJoin coins, labels.
  const w = [
    coin(1_250_000, { cluster: "a", group: "a", origin: "received", labelTags: ["kyc"] }),
    coin(830_000, { cluster: "a", group: "a", origin: "change", txid: "pa" }),
    coin(412_345, { cluster: "a", group: "a", origin: "change", txid: "pa" }),
    coin(99_000, { cluster: "b", group: "b", origin: "received", labelTags: ["nokyc"] }),
    coin(54_321, { cluster: "b", group: "b", origin: "change" }),
    coin(20_000, { cluster: "b", group: "b", origin: "self" }),
    coin(5_000_000, { cluster: "c", group: "c", origin: "mixed" }),
    coin(5_000_000, { cluster: "c2", group: "c", origin: "mixed" }),
    coin(2_317_004, { cluster: "c3", group: "c", origin: "coinjoin-change" }),
    coin(7_777, { cluster: "b", group: "b", origin: "received" }),
    coin(600, { origin: "unknown" }),
  ];
  it("answers every amount and fee rate in milliseconds, never stalling", () => {
    const total = w.reduce((s, c) => s + c.utxo.value, 0);
    for (const amount of [1_000, 30_000, 100_000, 600_000, 1_000_000, 4_999_000, 7_000_000, Math.floor(total * 0.95)]) {
      for (const rate of [0.5, 1, 5, 25, 120]) {
        const start = performance.now();
        const a = adviseCoinSelection(w, amount, rate);
        expect(performance.now() - start).toBeLessThan(PERF_BUDGET_MS / 30);
        expect(a.kind).not.toBe("invalid");
      }
    }
  });
});

describe("effective fee rate", () => {
  it("a plan's vsize counts the change output only when there is change; the leftover raises the rate paid", () => {
    const a = plans(adviseCoinSelection([coin(64_000)], 50_000, 5, 20_000));
    const withChange = a.plans.find(p => p.change > 0)!;
    const changeless = a.plans.find(p => p.absorbsChange)!;
    expect(withChange.vsize).toBe(141); // 10.5 + 68 + 31 + 31, rounded up
    expect(effectiveFeeRate(withChange)).toBe(5);
    expect(changeless.vsize).toBe(110);
    expect(changeless.fee).toBe(14_000);
    expect(effectiveFeeRate(changeless)).toBe(127.3);
  });
});

describe("fee rates below 1 sat/vB", () => {
  it("are honoured down to 0.1 sat/vB (Bitcoin Core 30's relay minimum), not raised to 1", () => {
    // One P2WPKH coin with change: a 141 vB transaction
    const fee = (rate: number) => plans(adviseCoinSelection([coin(100_000)], 50_000, rate, NO_ABSORB)).plans[0]!.fee;
    expect(fee(1)).toBe(141);
    expect(fee(0.5)).toBe(71);
    expect(fee(0.1)).toBe(15);
    expect(fee(0.01)).toBe(15);
  });
});

describe("review fixes", () => {
  it("the changeless window matches settle(): the smallest pair that pays is found, not one a few sats short", () => {
    // 100,000 at 10 sat/vB, 2 P2WPKH inputs: a 1-output tx is 178 vB (1,780 sats), so 50,000 + 51,776 is 4 sats short.
    const a = plans(adviseCoinSelection([coin(50_000), coin(51_776), coin(51_900)], 100_000, 10, NO_ABSORB));
    const p = a.plans.find(x => x.change === 0)!;
    expect(values(p)).toEqual([51_900, 50_000]);
    expect(p.fee).toBe(1_900);
    expect(a.plans.some(x => values(x).join() === "51776,50000")).toBe(false);
  });

  it("a no-change variant never shows more extra fee than the max, at whole and fractional rates", () => {
    let checked = 0;
    for (const rate of [0.3, 0.7, 1, 1.5, 2.25, 5, 12.5]) {
      for (const value of [52_000, 53_333, 54_321, 55_555]) {
        for (const max of [2_000, 3_000, 4_000, 5_000]) {
          for (const p of plans(adviseCoinSelection([coin(value)], 50_000, rate, max)).plans) {
            if (!p.absorbsChange) continue;
            checked++;
            expect(p.absorbed).toBeLessThanOrEqual(max);
            // The max set exactly at what it shows still offers it
            expect(plans(adviseCoinSelection([coin(value)], 50_000, rate, p.absorbed)).plans.some(x => x.absorbsChange)).toBe(true);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it("sizes the change from the wallet's own type when given, not the commonest coin type", () => {
    const w = [coin(100_000), coin(5_000)];
    const fee = (ctx: object) => plans(adviseCoinSelection(w, 50_000, 1, NO_ABSORB, ctx)).plans.find(p => p.selected.length === 1)!.fee;
    expect(fee({})).toBe(141);
    expect(fee({ changeType: "p2tr" })).toBe(153);
    const e = evaluateSelection(w, new Set([outpointOf(w[0]!)]), 50_000, 1, { changeType: "p2tr" });
    expect(e.kind === "plan" && e.plan.fee).toBe(153);
  });
});
