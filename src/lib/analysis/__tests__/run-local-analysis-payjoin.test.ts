import { describe, it, expect, vi } from "vitest";
import { base64 } from "@scure/base";
import { bytesToHex } from "@/lib/bitcoin/hex";
import { buildPsbt } from "@/lib/input/__tests__/fixtures";
import { parseLocalTx, type LocalTx } from "@/lib/input/local-tx";
import type { PayjoinClaim } from "@/lib/view/payjoin-claim";
import { countLookups, runLocalAnalysis } from "../run-local-analysis";

vi.mock("@/lib/analysis/boltzmann-compute", () => ({
  isAutoComputable: () => false,
  computeBoltzmann: vi.fn().mockResolvedValue(null),
}));

const deps = { lookup: null, signal: new AbortController().signal, boltzmannTimeoutMs: 1000, isCustomApi: false };
const RECIPIENT_PARENT = "c".repeat(64);

/** A raw tx (no amounts) given a second input, the recipient's, as a Payjoin has. */
function payjoinLocal(): LocalTx {
  const t = buildPsbt({ sign: true }); t.finalize();
  const local = parseLocalTx(bytesToHex(t.extract()), "mainnet");
  const v0 = local.tx.vin[0]!;
  return { ...local, tx: { ...local.tx, vin: [v0, { ...v0, txid: RECIPIENT_PARENT, vout: 3 }] } };
}
const CLAIM: PayjoinClaim = { inputs: ["s", "r"], outputs: ["s", "r"] };

describe("runLocalAnalysis with a Payjoin claim", () => {
  it("never requests the recipient's parents or output addresses", async () => {
    const local = payjoinLocal();
    const lookup = {
      getTransaction: vi.fn().mockRejectedValue(new Error("offline")),
      getAddress: vi.fn().mockResolvedValue({ chain_stats: { tx_count: 1 }, mempool_stats: { tx_count: 0 } }),
    };
    await runLocalAnalysis(local, { ...deps, lookup: lookup as never, claim: CLAIM });
    expect(lookup.getTransaction.mock.calls.map((c) => c[0])).toEqual([local.tx.vin[0]!.txid]);
    expect(lookup.getAddress.mock.calls.map((c) => c[0])).toEqual([local.tx.vout[0]!.scriptpubkey_address]);
  });

  it("countLookups matches", () => {
    const local = payjoinLocal();
    expect(countLookups(local)).toEqual({ inputs: 2, addresses: 2 });
    expect(countLookups(local, CLAIM)).toEqual({ inputs: 1, addresses: 1 });
  });

  it("a finalized PSBT with every prevout: totals with zero backend requests", async () => {
    const local = parseLocalTx(base64.encode(buildPsbt({ sign: false }).toPSBT()), "mainnet");
    const r = await runLocalAnalysis(local, { ...deps, claim: CLAIM });
    expect(r.lookedUp).toBe(false);
    expect(r.tx.fee).toBeGreaterThan(0);
    expect(r.result.findings.some((f) => f.id === "local-needs-amounts")).toBe(false);
  });
});
