import { describe, it, expect, vi } from "vitest";
import { traceWalletTxs } from "../scan";
import type { MempoolClient } from "@/lib/api/mempool";
import type { MempoolTransaction } from "@/lib/api/types";

describe("traceWalletTxs budget", () => {
  it("stops after the budget and returns what finished", async () => {
    vi.useFakeTimers();
    // A backend that never answers (until aborted)
    const hang = (_: string, signal?: AbortSignal) => new Promise((_r, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    const api = { getTx: hang, getTxOutspends: () => new Promise(() => {}) } as unknown as MempoolClient;
    const tx = { txid: "a".repeat(64), vin: [], vout: [] } as unknown as MempoolTransaction;
    const txs = new Map([[tx.txid, tx], ["b".repeat(64), { ...tx, txid: "b".repeat(64) }]]);
    const done = traceWalletTxs(txs, api, new AbortController().signal, { depth: 3, minSats: 0, concurrency: 1, budgetMs: 1000 }, () => {});
    await vi.advanceTimersByTimeAsync(1500);
    const out = await done;
    expect(out.size).toBeLessThanOrEqual(2);
    vi.useRealTimers();
  });
});
