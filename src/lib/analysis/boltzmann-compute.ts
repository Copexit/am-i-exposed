/**
 * Imperative (non-React) Boltzmann computation function.
 * Used by the analysis pipeline to start computation early during TX fetch.
 */

import { getAnalysisSettings } from "@/lib/analysis/settings";
import type { MempoolTransaction } from "@/lib/api/types";
import { isCoinbase } from "./heuristics/tx-utils";
import type { BoltzmannWorkerResult, BoltzmannProgress, WorkerResponse } from "./boltzmann-pool";
import {
  MAX_SUPPORTED_TOTAL,
  MAX_SUPPORTED_TOTAL_WABISABI,
  MAX_WORKERS,
  getWorkerPool,
  dropFailedPool,
  onPoolTerminate,
  terminatePool,
  detectIntrafees,
  detectJoinMarketForTurbo,
  detectWabiSabiForTurbo,
  runParallelPass,
  toSubmittedOrder,
  isAutoComputable,
  extractTxValues,
} from "./boltzmann-pool";

import { expandMatrixToTx, isExactFeasible, isSingleInterpretation, singleInterpretationResult } from "./boltzmann-detection";
import { computeNative, type NativeMode } from "./boltzmann-native";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

export { isAutoComputable, extractTxValues };

/**
 * Compute the Boltzmann Link Probability Matrix for a transaction.
 *
 * Returns null for unsupported transactions (coinbase, 1 input, >80 I/O, SSR).
 * Runs in Web Workers - can be awaited from any context (not React-specific).
 */
export async function computeBoltzmann(
  tx: MempoolTransaction,
  opts?: {
    timeoutMs?: number;
    onProgress?: (p: BoltzmannProgress) => void;
    signal?: AbortSignal;
  },
): Promise<BoltzmannWorkerResult | null> {
  if (isCoinbase(tx)) return null;

  const { inputValues, outputValues } = extractTxValues(tx);
  const nIn = inputValues.length;
  const nOut = outputValues.length;

  if (nIn === 0 || nOut === 0) return null;

  // One interpretation (see isSingleInterpretation): nothing to enumerate, at any size
  if (isSingleInterpretation(inputValues, outputValues)) return singleInterpretationResult(tx);

  // WabiSabi gets a higher limit (tier-decomposed, no DFS)
  const isWabiSabi = detectWabiSabiForTurbo(tx);
  const maxTotal = isWabiSabi ? MAX_SUPPORTED_TOTAL_WABISABI : MAX_SUPPORTED_TOTAL;
  if (nIn + nOut > maxTotal) return null;


  if (typeof Worker === "undefined") return null;

  // Check for abort before starting workers
  if (opts?.signal?.aborted) return null;

  // Terminate any existing workers to avoid stale WASM state conflicts
  terminatePool();

  const { boltzmannTimeout = 300 } = getAnalysisSettings();
  const timeoutMs = opts?.timeoutMs ?? boltzmannTimeout * 1000;
  const id = `${tx.txid}-${Date.now()}`;

  // Detect CoinJoin intrafees
  const { feesMaker, feesTaker, hasCjPattern } = detectIntrafees(outputValues, 0.005);
  const maxCjIntrafeesRatio = hasCjPattern ? 0.005 : 0.0;

  // Abort terminates the pool, which settles the pending job with null
  const abortHandler = () => {
    terminatePool();
  };
  opts?.signal?.addEventListener("abort", abortHandler);

  // Every compute mode returns matrices in boltzmann-rs's value-sorted order.
  // Hand them out indexed by raw tx position: rows = vout, columns = vin.
  const run = async (): Promise<BoltzmannWorkerResult | null> => {
    // Check for JoinMarket turbo mode (approximate, for large JM CoinJoins only).
    // Only use for txs with 10+ I/O where standard DFS would be slow.
    // Small txs (like Stonewall with 2 equal outputs) must use exact DFS path.
    // WabiSabi turbo mode: tier-decomposed Boltzmann (no DFS, <1ms)
    // The worker reports which engine produced the result (result.method):
    // JoinMarket mode may fall back to exact analysis.
    // Native apps run the same engines in Rust on all cores (boltzmann-native.ts).
    const onProgress = opts?.onProgress;
    const native = (mode: NativeMode) => computeNative(
      id, inputValues, outputValues, tx.fee, mode, timeoutMs,
      onProgress && ((f, elapsedMs) => onProgress(etaProgress(f, elapsedMs, (x) => x))),
      opts?.signal,
    );

    if (isWabiSabi) {
      if (IS_NATIVE) return native({ kind: "wabisabi" });
      return runWabiSabiCompute(
        id, inputValues, outputValues, tx.fee, timeoutMs, opts?.signal,
      );
    }

    const jmDetection = detectJoinMarketForTurbo(inputValues, outputValues);
    if (jmDetection.isJoinMarket && nIn + nOut >= 10) {
      if (IS_NATIVE) {
        return native({ kind: "joinmarket", denomination: jmDetection.denomination, maxCjIntrafeesRatio });
      }
      return runJoinMarketCompute(
        id, inputValues, outputValues, tx.fee,
        jmDetection.denomination, maxCjIntrafeesRatio, timeoutMs,
        opts?.signal,
      );
    }

    // The exact engine would never answer (see isExactFeasible)
    if (!isExactFeasible(nIn, nOut)) return null;

    if (IS_NATIVE) return native({ kind: "exact", maxCjIntrafeesRatio });

    // Determine worker count
    const hwCores = typeof navigator !== "undefined" ? (navigator.hardwareConcurrency || 1) : 1;
    const numWorkers = Math.min(hwCores, MAX_WORKERS);
    const useParallel = numWorkers > 1 && nIn + nOut >= 10;

    if (!useParallel) {
      return await runSingleWorkerCompute(
        id, inputValues, outputValues, tx.fee,
        maxCjIntrafeesRatio, timeoutMs,
        opts?.onProgress, opts?.signal,
      );
    }

    // Multi-worker parallel path
    return await runMultiWorkerCompute(
      id, inputValues, outputValues, tx.fee,
      feesMaker, feesTaker, hasCjPattern, numWorkers, timeoutMs,
      opts?.onProgress, opts?.signal,
    );
  };

  try {
    const r = await run();
    return r ? expandMatrixToTx(toSubmittedOrder(r, inputValues, outputValues), tx) : r;
  } finally {
    opts?.signal?.removeEventListener("abort", abortHandler);
  }
}

type WorkerProgressMsg = Extract<WorkerResponse, { type: "progress" }>;

/**
 * Post one job to a single pool worker and resolve with its result, or null on
 * error, abort or pool termination (preemption by another compute).
 */
function runOnSingleWorker(
  message: { type: string; id: string } & Record<string, unknown>,
  signal?: AbortSignal,
  onProgressMsg?: (msg: WorkerProgressMsg) => void,
): Promise<BoltzmannWorkerResult | null> {
  if (signal?.aborted) return Promise.resolve(null);
  const [poolWorker] = getWorkerPool(1);
  if (!poolWorker) return Promise.resolve(null);
  const worker = poolWorker; // narrowed binding, visible inside the hoisted finish()

  return new Promise((resolve) => {
    const unregister = onPoolTerminate(() => finish(null));
    function finish(r: BoltzmannWorkerResult | null) {
      unregister();
      worker.onmessage = null;
      worker.onerror = null;
      resolve(r);
    }

    worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
      const msg = e.data;
      if (msg.id !== message.id) return;
      if (msg.type === "result") finish(msg);
      else if (msg.type === "error") finish(null);
      else if (msg.type === "progress") onProgressMsg?.(msg);
    };

    worker.onerror = () => {
      finish(null);
      dropFailedPool();
    };

    worker.postMessage(message);
  });
}

/** WabiSabi turbo mode - single worker, tier-decomposed, always fast (<1ms). */
function runWabiSabiCompute(
  id: string,
  inputValues: number[],
  outputValues: number[],
  fee: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<BoltzmannWorkerResult | null> {
  return runOnSingleWorker(
    { type: "compute-wabisabi", id, inputValues, outputValues, fee, timeoutMs },
    signal,
  );
}

/** JoinMarket turbo mode - single worker, always fast. */
function runJoinMarketCompute(
  id: string,
  inputValues: number[],
  outputValues: number[],
  fee: number,
  denomination: number,
  maxCjIntrafeesRatio: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<BoltzmannWorkerResult | null> {
  return runOnSingleWorker(
    {
      type: "compute-jm", id, inputValues, outputValues, fee,
      denomination, maxCjIntrafeesRatio, timeoutMs,
    },
    signal,
  );
}

/** Single-worker compute path (handles dual-run internally). */
function runSingleWorkerCompute(
  id: string,
  inputValues: number[],
  outputValues: number[],
  fee: number,
  maxCjIntrafeesRatio: number,
  timeoutMs: number,
  onProgress?: (p: BoltzmannProgress) => void,
  signal?: AbortSignal,
): Promise<BoltzmannWorkerResult | null> {
  return runOnSingleWorker(
    { type: "compute", id, inputValues, outputValues, fee, maxCjIntrafeesRatio, timeoutMs },
    signal,
    onProgress && ((msg) => {
      let estimatedRemainingMs: number | null = null;
      if (msg.runFraction !== undefined && msg.runFraction > 0.05 && msg.runElapsedMs !== undefined) {
        const runRemainingMs = (msg.runElapsedMs / msg.runFraction) * (1 - msg.runFraction);
        if (msg.hasDualRun && msg.runIndex === 0) {
          estimatedRemainingMs = null;
        } else {
          estimatedRemainingMs = Math.max(0, Math.round(runRemainingMs));
        }
      }
      onProgress({
        fraction: msg.fraction,
        elapsedMs: msg.elapsedMs,
        estimatedRemainingMs,
      });
    }),
  );
}

/** Progress with an ETA extrapolated from the elapsed time; `map` rescales the fraction onto the overall bar. */
function etaProgress(fraction: number, elapsedMs: number, map: (f: number) => number): BoltzmannProgress {
  const estimatedRemainingMs = fraction > 0.05
    ? Math.max(0, Math.round((elapsedMs / fraction) * (1 - fraction)))
    : null;
  return { fraction: map(fraction), elapsedMs, estimatedRemainingMs };
}

/** Multi-worker parallel compute path. */
async function runMultiWorkerCompute(
  id: string,
  inputValues: number[],
  outputValues: number[],
  fee: number,
  feesMaker: number,
  feesTaker: number,
  hasCjPattern: boolean,
  numWorkers: number,
  timeoutMs: number,
  onProgress?: (p: BoltzmannProgress) => void,
  signal?: AbortSignal,
): Promise<BoltzmannWorkerResult | null> {
  if (signal?.aborted) return null;

  const pool = getWorkerPool(numWorkers);
  if (pool.length < 2) {
    // Fallback to single worker
    return runSingleWorkerCompute(
      id, inputValues, outputValues, fee,
      hasCjPattern ? 0.005 : 0.0, timeoutMs, onProgress, signal,
    );
  }

  // A terminatePool() between the passes (preemption) leaves `pool` dead;
  // run 1 must not be posted to it, or it would wait forever.
  let preempted = false;
  const unregister = onPoolTerminate(() => { preempted = true; });

  try {
    const report = (map: (f: number) => number) => (fraction: number, elapsedMs: number) => {
      if (!signal?.aborted && onProgress) onProgress(etaProgress(fraction, elapsedMs, map));
    };

    // Run 0: no intrafees (the first half of the bar when a run 1 follows)
    const run0Result = await runParallelPass(
      pool, id, inputValues, outputValues, fee,
      0, 0, timeoutMs, report((f) => (hasCjPattern ? f * 0.5 : f)),
    );

    if (signal?.aborted || preempted) return null;

    // Run 1: with intrafees (if CoinJoin pattern detected and run 0 didn't timeout)
    if (hasCjPattern && !run0Result.timedOut && feesMaker > 0) {
      const run1Result = await runParallelPass(
        pool, id, inputValues, outputValues, fee,
        feesMaker, feesTaker, timeoutMs, report((f) => 0.5 + f * 0.5),
      );

      if (signal?.aborted) return null;

      return run1Result.nbCmbn > run0Result.nbCmbn
        ? run1Result
        : { ...run0Result, intraFeesMaker: 0, intraFeesTaker: 0 };
    }

    return { ...run0Result, intraFeesMaker: 0, intraFeesTaker: 0 };
  } catch {
    // runParallelPass already dropped the pool on worker errors; on preemption
    // the pool now belongs to another job and must not be terminated here.
    return null;
  } finally {
    unregister();
  }
}
