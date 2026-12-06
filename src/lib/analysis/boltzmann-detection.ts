/**
 * Pure detection helpers for Boltzmann analysis.
 *
 * CoinJoin structure detection (intrafees, JoinMarket, WabiSabi),
 * auto-compute eligibility, and transaction value extraction.
 * No worker or browser dependencies - safe to use in tests and SSR.
 */

import { countOutputValues, getValuedOutputs } from "./heuristics/tx-utils";
import { classifyWabiSabi, type WabiSabiTxLike } from "./heuristics/wabisabi";
import type { BoltzmannWorkerResult } from "./boltzmann-pool";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";
const IS_MOBILE_APP = process.env.NEXT_PUBLIC_DESKTOP === "1" && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";

/**
 * Auto-compute when total UTXOs (inputs + outputs) is under this threshold.
 * Desktop apps run the engine in Rust on all cores (worst case a 10x10 perfect
 * CoinJoin, ~2 s on 16 cores); web workers and phones keep 20.
 */
const AUTO_COMPUTE_MAX_TOTAL = IS_NATIVE && !IS_MOBILE_APP ? 21 : 20;

/** Maximum supported total UTXOs (inputs + outputs). */
export const MAX_SUPPORTED_TOTAL = 80;

/** Maximum supported total for WabiSabi (tier-decomposed, no DFS). */
export const MAX_SUPPORTED_TOTAL_WABISABI = 800;

/**
 * Most frequent value appearing at least twice (ties go to the larger value).
 * Returns count 0 when no value repeats.
 */
function dominantEqualValue(values: number[]): { amount: number; count: number } {
  let amount = 0;
  let count = 0;
  for (const [val, n] of countOutputValues(values.map((value) => ({ value })))) {
    if (n >= 2 && (n > count || (n === count && val > amount))) {
      amount = val;
      count = n;
    }
  }
  return { amount, count };
}

/** Detect intrafees for CoinJoin pattern. */
export function detectIntrafees(
  outputValues: number[],
  maxRatio: number,
): { feesMaker: number; feesTaker: number; hasCjPattern: boolean } {
  const { amount: bestAmount, count: bestCount } = dominantEqualValue(outputValues);

  if (bestCount < 2 || outputValues.length > 2 * bestCount) {
    return { feesMaker: 0, feesTaker: 0, hasCjPattern: false };
  }

  const feesMaker = Math.round(bestAmount * maxRatio);
  const feesTaker = feesMaker * (bestCount - 1);
  return { feesMaker, feesTaker, hasCjPattern: true };
}

/** Detect JoinMarket CoinJoin structure for turbo Boltzmann mode. */
export function detectJoinMarketForTurbo(
  inputValues: number[],
  outputValues: number[],
): { isJoinMarket: boolean; denomination: number } {
  const { amount: denomination, count: equalCount } = dominantEqualValue(outputValues);

  // JoinMarket requires at least 3 equal outputs (2 makers + 1 taker minimum).
  // This eliminates Stonewall (always 2 equal), batch payments with coincidental
  // pairs, and other false positives. A 1-maker JM round is useless for privacy.
  if (equalCount < 3) return { isJoinMarket: false, denomination: 0 };

  if (outputValues.length > 2 * equalCount + 5) return { isJoinMarket: false, denomination: 0 };

  const changeCount = outputValues.length - equalCount;
  if (changeCount === 0) return { isJoinMarket: false, denomination: 0 };

  // Every participant funds the denomination. Either each maker does so from a
  // single input, so at least (equalCount - 1) inputs are >= denomination (the
  // -1 is the taker, whose inputs may be smaller), or makers combine several
  // inputs: then every maker still gets a change output (changes >= makers),
  // some participant spends 2+ inputs (more inputs than participants), and the
  // round has 3+ makers, which a batch of equal payouts plus a couple of other
  // outputs does not mimic. boltzmann-rs checks the values against a
  // participant model and falls back to exact analysis when they do not fit.
  const aboveDenom = inputValues.filter(v => v >= denomination).length;
  const singleInputMakers = aboveDenom >= equalCount - 1;
  const multiInputMakers = equalCount >= 4
    && changeCount >= equalCount - 1
    && inputValues.length > equalCount;
  if (!singleInputMakers && !multiInputMakers) return { isJoinMarket: false, denomination: 0 };

  return { isJoinMarket: true, denomination };
}

/**
 * Whether Boltzmann uses the WabiSabi tier-decomposed mode (per-tier
 * partition formulas combined under independence, no DFS). Only real
 * WabiSabi rounds qualify: the same classifier the H4 finding uses, so a
 * batch payout or a Wasabi 1.x round is never tier-decomposed. Rounds under
 * 10 inputs or outputs stay on the exact engine, which handles them.
 */
export function detectWabiSabiForTurbo(tx: WabiSabiTxLike): boolean {
  const { inputValues, outputValues } = extractTxValues(tx);
  return inputValues.length >= 10 && outputValues.length >= 10 && classifyWabiSabi(tx).isWabiSabi;
}

/**
 * Whether the exact (DFS) engine can run for this many inputs/outputs.
 * Mirrors boltzmann-rs `analyze::exact_feasible` (measurements there): beyond
 * it, preparation needs gigabytes and ignores the timeout, so the worker would
 * never answer.
 */
export function isExactFeasible(nIn: number, nOut: number): boolean {
  return nIn <= (EXACT_MAX_INPUTS_BY_OUTPUTS[nOut] ?? (nOut <= 10 ? 20 : 0));
}

/** Max inputs per output count above 10 (index = outputs), see isExactFeasible. */
const EXACT_MAX_INPUTS_BY_OUTPUTS: Record<number, number> = {
  11: 19, 12: 18, 13: 16, 14: 14, 15: 12, 16: 10, 17: 9, 18: 8, 19: 7, 20: 6, 21: 4, 22: 2,
};

/**
 * LaurentMT's entry-point rule (boltzmann/utils/tx_processor.py `process_tx`:
 * `if (len(filtered_ins) <= 1) or (len(filtered_outs) == 1)`, filtering drops
 * txos with value <= 0): such a tx has one interpretation and every link is
 * deterministic. The linker alone would let an input below the fee fund only
 * the fee and count a second interpretation of a single-output tx; that
 * reading stays for 2+ outputs. Mirrors boltzmann-rs `is_single_interpretation`.
 */
export function isSingleInterpretation(inputValues: readonly number[], outputValues: readonly number[]): boolean {
  return inputValues.filter((v) => v > 0).length <= 1 || outputValues.filter((v) => v > 0).length === 1;
}

/** Whether JoinMarket turbo mode handles the transaction instead of exact DFS. */
export function usesJoinMarketTurbo(inputValues: number[], outputValues: number[]): boolean {
  return inputValues.length + outputValues.length >= 10
    && detectJoinMarketForTurbo(inputValues, outputValues).isJoinMarket;
}

/** Check if a transaction is eligible for auto Boltzmann computation. */
export function isAutoComputable(tx: WabiSabiTxLike): boolean {
  const { inputValues, outputValues } = extractTxValues(tx);
  const nIn = inputValues.length;
  const nOut = outputValues.length;
  if (nIn === 0 || nOut === 0) return false;
  if (isSingleInterpretation(inputValues, outputValues)) return true;
  if (nIn + nOut < AUTO_COMPUTE_MAX_TOTAL) return true;
  // WabiSabi turbo: tier-decomposed, handles up to 800 total I/O
  if (nIn + nOut <= MAX_SUPPORTED_TOTAL_WABISABI && detectWabiSabiForTurbo(tx)) return true;
  if (nIn + nOut > MAX_SUPPORTED_TOTAL) return false;
  return detectJoinMarketForTurbo(inputValues, outputValues).isJoinMarket;
}

type ValueTx = { vin: Array<{ is_coinbase?: boolean; prevout?: { value: number } | null }>; vout: Array<{ scriptpubkey_type?: string; scriptpubkey?: string; value: number }> };

/** Tx positions of the values extractTxValues returns (same filters, same order). */
export function extractTxValueIndices(tx: ValueTx): { inputIndices: number[]; outputIndices: number[] } {
  const inputIndices = tx.vin.flatMap((v, i) => (!v.is_coinbase && v.prevout ? [i] : []));
  const valued = new Set(getValuedOutputs(tx.vout));
  const outputIndices = tx.vout.flatMap((o, i) => (valued.has(o) ? [i] : []));
  return { inputIndices, outputIndices };
}

/**
 * Re-index a link matrix from extracted-value positions to raw tx positions
 * (rows = vout index, columns = vin index), so consumers can index it by the
 * vin/vout they already hold. OP_RETURN / zero-value outputs and coinbase
 * inputs get all-zero rows/columns.
 */
export function expandMatrixToTx<T extends { matLnkProbabilities: number[][]; matLnkCombinations: number[][]; deterministicLinks: [number, number][]; modelLinks?: [number, number][] }>(
  result: T,
  tx: ValueTx,
): T {
  const { inputIndices, outputIndices } = extractTxValueIndices(tx);
  if (result.matLnkProbabilities.length !== outputIndices.length) return result;
  const colOf = new Map(inputIndices.map((raw, k) => [raw, k]));
  const rowOf = new Map(outputIndices.map((raw, k) => [raw, k]));
  const toTx = (links: [number, number][]) =>
    links.map(([o, i]) => [outputIndices[o] ?? o, inputIndices[i] ?? i] as [number, number]);
  const expand = (m: number[][]) =>
    tx.vout.map((_, o) => {
      const r = rowOf.get(o);
      return tx.vin.map((__, i) => {
        const c = colOf.get(i);
        return r === undefined || c === undefined ? 0 : m[r]?.[c] ?? 0;
      });
    });
  return {
    ...result,
    matLnkProbabilities: expand(result.matLnkProbabilities),
    matLnkCombinations: expand(result.matLnkCombinations),
    deterministicLinks: toTx(result.deterministicLinks),
    modelLinks: result.modelLinks && toTx(result.modelLinks),
  };
}

/** Extract input/output values from a transaction (filtering coinbase/OP_RETURN). */
export function extractTxValues(tx: { vin: Array<{ is_coinbase?: boolean; prevout?: { value: number } | null }>; vout: Array<{ scriptpubkey_type?: string; scriptpubkey?: string; value: number }> }): {
  inputValues: number[];
  outputValues: number[];
} {
  const inputValues = tx.vin
    .filter(v => !v.is_coinbase && v.prevout)
    .map(v => v.prevout!.value);
  const outputValues = getValuedOutputs(tx.vout).map(o => o.value);
  return { inputValues, outputValues };
}

/**
 * The one-interpretation result (see isSingleInterpretation): every input
 * linked to every output with probability 1, 0 bits. Indexed by raw tx
 * position like computed results (zero rows for OP_RETURN outputs), with the
 * same values boltzmann-rs returns for such a tx.
 */
export function singleInterpretationResult(tx: ValueTx & { txid: string; fee: number }): BoltzmannWorkerResult {
  const { inputValues, outputValues } = extractTxValues(tx);
  const nIn = inputValues.length;
  const nOut = outputValues.length;
  const ones = () => outputValues.map(() => inputValues.map(() => 1));
  return expandMatrixToTx({
    type: "result", id: tx.txid,
    matLnkCombinations: ones(), matLnkProbabilities: ones(),
    nbCmbn: 1, entropy: 0, efficiency: 0, nbCmbnPrfctCj: 0,
    deterministicLinks: outputValues.flatMap((_, o) => inputValues.map((__, i) => [o, i] as [number, number])),
    timedOut: false, elapsedMs: 0,
    nInputs: nIn, nOutputs: nOut,
    fees: tx.fee, intraFeesMaker: 0, intraFeesTaker: 0,
    method: "exact",
  }, tx);
}
