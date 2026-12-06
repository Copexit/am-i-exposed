import { describe, it, expect, beforeEach, vi } from "vitest";
import { computeNative, fromNative, type NativeRawResult } from "../boltzmann-native";
import { terminatePool } from "../boltzmann-pool";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args) as unknown,
  Channel: class {
    onmessage: ((v: number) => void) | null = null;
  },
}));

const RAW: NativeRawResult = {
  mat_lnk_combinations: [[3, 1], [1, 3], [2, 2], [2, 2]],
  mat_lnk_probabilities: [[1, 1 / 3], [1 / 3, 1], [2 / 3, 2 / 3], [2 / 3, 2 / 3]],
  nb_cmbn: 3,
  nb_cmbn_saturated: false,
  entropy: Math.log2(3),
  efficiency: 3 / 7,
  nb_cmbn_prfct_cj: 7,
  deterministic_links: [[0, 0], [1, 1]],
  timed_out: false,
  elapsed_ms: 1,
  n_inputs: 2,
  n_outputs: 4,
  fees: 60_000,
  intra_fees_maker: 0,
  intra_fees_taker: 0,
  model_links: [],
  method: "exact",
};

/** Resolves to "settled" if p settled, "pending" otherwise, after draining the task queue. */
async function state(p: Promise<unknown>): Promise<"settled" | "pending"> {
  let done = false;
  p.then(() => { done = true; }, () => { done = true; });
  await new Promise((r) => setImmediate(r));
  return done ? "settled" : "pending";
}

describe("native Boltzmann (Tauri command)", () => {
  beforeEach(() => {
    invoke.mockReset();
  });

  it("maps the Rust result to the worker's result shape", () => {
    expect(fromNative(RAW, "x")).toEqual({
      type: "result",
      id: "x",
      matLnkCombinations: RAW.mat_lnk_combinations,
      matLnkProbabilities: RAW.mat_lnk_probabilities,
      nbCmbn: 3,
      nbCmbnSaturated: false,
      entropy: RAW.entropy,
      efficiency: RAW.efficiency,
      nbCmbnPrfctCj: 7,
      deterministicLinks: [[0, 0], [1, 1]],
      timedOut: false,
      elapsedMs: 1,
      nInputs: 2,
      nOutputs: 4,
      fees: 60_000,
      intraFeesMaker: 0,
      intraFeesTaker: 0,
      modelLinks: [],
      method: "exact",
    });
  });

  it("invokes boltzmann_compute with the values, mode and timeout", async () => {
    invoke.mockResolvedValue(RAW);
    const r = await computeNative("id1", [10_000_000, 1_380_000], [100_000, 9_850_000, 100_000, 1_270_000], 60_000,
      { kind: "exact", maxCjIntrafeesRatio: 0 }, 5000);
    expect(r?.nbCmbn).toBe(3);
    expect(invoke).toHaveBeenCalledWith("boltzmann_compute", expect.objectContaining({
      inputs: [10_000_000, 1_380_000],
      fee: 60_000,
      mode: { kind: "exact", maxCjIntrafeesRatio: 0 },
      timeoutMs: 5000,
    }));
  });

  it("resolves null when the command fails", async () => {
    invoke.mockImplementation(() => Promise.reject(new Error("Transaction too complex for the Boltzmann engine")));
    expect(await computeNative("id2", [1, 2], [1, 2], 0, { kind: "wabisabi" }, 5000)).toBeNull();
  });

  it("a pool termination (cancel, preemption) settles with null and cancels the Rust job", async () => {
    invoke.mockImplementation((cmd: string) => (cmd === "boltzmann_compute" ? new Promise(() => {}) : Promise.resolve()));
    const p = computeNative("id3", [1, 2], [1, 2], 0, { kind: "exact", maxCjIntrafeesRatio: 0 }, 5000);
    expect(await state(p)).toBe("pending");
    terminatePool();
    expect(await p).toBeNull();
    await new Promise((r) => setImmediate(r));
    const job = (invoke.mock.calls.find(([c]) => c === "boltzmann_compute")?.[1] as { job: number }).job;
    expect(invoke).toHaveBeenCalledWith("boltzmann_cancel", { job });
  });

  it("an aborted signal never invokes", async () => {
    const ac = new AbortController();
    ac.abort();
    expect(await computeNative("id4", [1, 2], [1, 2], 0, { kind: "wabisabi" }, 5000, undefined, ac.signal)).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });
});
