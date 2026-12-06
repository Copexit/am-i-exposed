/**
 * Native apps: Boltzmann through the Tauri command `boltzmann_compute`
 * (src-tauri/src/boltzmann.rs), boltzmann-rs on all cores instead of the WASM
 * worker pool. Resolves with the worker's result shape, or null on error,
 * abort or preemption, like the worker paths in boltzmann-compute.ts.
 */

import { onPoolTerminate, type BoltzmannMethod, type BoltzmannWorkerResult } from "./boltzmann-pool";

/** Engine to run, as the worker's message types (compute, compute-jm, compute-wabisabi). */
export type NativeMode =
  | { kind: "exact"; maxCjIntrafeesRatio: number }
  | { kind: "joinmarket"; denomination: number; maxCjIntrafeesRatio: number }
  | { kind: "wabisabi" };

/** boltzmann-rs BoltzmannResult as serde_json sends it (u64 arrive as JSON numbers). */
export interface NativeRawResult {
  mat_lnk_combinations: number[][];
  mat_lnk_probabilities: number[][];
  nb_cmbn: number;
  nb_cmbn_saturated: boolean;
  entropy: number;
  efficiency: number;
  nb_cmbn_prfct_cj: number;
  deterministic_links: [number, number][];
  timed_out: boolean;
  elapsed_ms: number;
  n_inputs: number;
  n_outputs: number;
  fees: number;
  intra_fees_maker: number;
  intra_fees_taker: number;
  model_links: [number, number][];
  method: BoltzmannMethod;
}

/** Same mapping as buildResultMessage in public/workers/boltzmann.worker.js. */
export function fromNative(raw: NativeRawResult, id: string): BoltzmannWorkerResult {
  return {
    type: "result",
    id,
    matLnkCombinations: raw.mat_lnk_combinations,
    matLnkProbabilities: raw.mat_lnk_probabilities,
    nbCmbn: raw.nb_cmbn,
    nbCmbnSaturated: raw.nb_cmbn_saturated === true,
    entropy: raw.entropy,
    efficiency: raw.efficiency,
    nbCmbnPrfctCj: raw.nb_cmbn_prfct_cj,
    deterministicLinks: raw.deterministic_links,
    timedOut: raw.timed_out,
    elapsedMs: raw.elapsed_ms,
    nInputs: raw.n_inputs,
    nOutputs: raw.n_outputs,
    fees: raw.fees,
    intraFeesMaker: raw.intra_fees_maker,
    intraFeesTaker: raw.intra_fees_taker,
    modelLinks: raw.model_links ?? [],
    method: raw.method,
  };
}

let lastJob = 0;

export function computeNative(
  id: string,
  inputValues: number[],
  outputValues: number[],
  fee: number,
  mode: NativeMode,
  timeoutMs: number,
  onFraction?: (fraction: number, elapsedMs: number) => void,
  signal?: AbortSignal,
): Promise<BoltzmannWorkerResult | null> {
  if (signal?.aborted) return Promise.resolve(null);
  const job = ++lastJob;
  const started = performance.now();

  return new Promise((resolve) => {
    let settled = false;
    const finish = (r: BoltzmannWorkerResult | null) => {
      if (settled) return;
      settled = true;
      unregister();
      resolve(r);
    };
    // Another compute (or cancel/abort) terminating the pool also stops this
    // job: one Boltzmann run at a time, as on the web.
    const unregister = onPoolTerminate(() => {
      finish(null);
      void import("@tauri-apps/api/core").then(({ invoke }) => invoke("boltzmann_cancel", { job }));
    });

    void import("@tauri-apps/api/core")
      .then(({ invoke, Channel }) => {
        if (settled) return null;
        const onProgress = new Channel<number>();
        onProgress.onmessage = (fraction) => {
          if (!settled) onFraction?.(fraction, performance.now() - started);
        };
        return invoke<NativeRawResult>("boltzmann_compute", {
          job, inputs: inputValues, outputs: outputValues, fee, mode, timeoutMs, onProgress,
        });
      })
      .then((raw) => finish(raw ? fromNative(raw, id) : null), () => finish(null));
  });
}
