import { describe, it, expect } from "vitest";
import type { MempoolTransaction } from "@/lib/api/types";
import type { ClaimReadings } from "../payjoin-claim";
import { parsePayjoinClaim, formatPayjoinClaim, payjoinNet, withoutPj, outsiderReading } from "../payjoin-claim";

function tx(ins: number[], outs: number[], fee: number): MempoolTransaction {
  return {
    txid: "t", version: 2, locktime: 0, size: 0, weight: 0, fee,
    status: { confirmed: false },
    vin: ins.map((value, i) => ({
      txid: `p${i}`, vout: 0, scriptsig: "", scriptsig_asm: "", is_coinbase: false, sequence: 0,
      prevout: { scriptpubkey: "", scriptpubkey_asm: "", scriptpubkey_type: "v0_p2wpkh", scriptpubkey_address: `a${i}`, value },
    })),
    vout: outs.map((value, i) => ({ scriptpubkey: "", scriptpubkey_asm: "", scriptpubkey_type: value === 0 ? "op_return" : "v0_p2wpkh", scriptpubkey_address: `b${i}`, value })),
  };
}

describe("parsePayjoinClaim", () => {
  it("accepts a valid claim", () => expect(parsePayjoinClaim("1:sr:rs", 2, 2)).toEqual({ inputs: ["s", "r"], outputs: ["r", "s"] }));
  it.each([
    ["2:sr:rs", 2, 2],
    ["1:sr:rs", 3, 2],
    ["1:sr:r", 2, 2],
    ["1:sx:rs", 2, 2],
    ["1:ss:rs", 2, 2],
    ["1:rr:rs", 2, 2],
    ["1:SR:RS", 2, 2],
    ["1:sr:rs:", 2, 2],
    ["", 2, 2], [null, 2, 2],
  ])("rejects %s", (v, i, o) => expect(parsePayjoinClaim(v as string | null, i, o)).toBeNull());
  it("round-trips", () => expect(formatPayjoinClaim(parsePayjoinClaim("1:srs:rsr", 3, 3)!)).toBe("1:srs:rsr"));
});

describe("payjoinNet", () => {
  it("2-in/2-out", () => expect(payjoinNet(tx([60_000, 40_000], [70_000, 29_000], 1_000), parsePayjoinClaim("1:sr:rs", 2, 2)!))
    .toEqual({ senderIn: 60_000, senderBack: 29_000, senderNet: 31_000, recipientIn: 40_000, recipientOut: 70_000, recipientNet: 30_000, fee: 1_000 }));
  it("3-in/3-out with an OP_RETURN output tagged s", () => {
    const n = payjoinNet(tx([60_000, 30_000, 40_000], [70_000, 0, 59_000], 1_000), parsePayjoinClaim("1:ssr:rss", 3, 3)!);
    expect(n).toEqual({ senderIn: 90_000, senderBack: 59_000, senderNet: 31_000, recipientIn: 40_000, recipientOut: 70_000, recipientNet: 30_000, fee: 1_000 });
  });
  it("null when the sender gets back more than they put in", () => expect(payjoinNet(tx([10_000, 50_000], [5_000, 54_000], 1_000), parsePayjoinClaim("1:sr:rs", 2, 2)!)).toBeNull());
  it("null when the recipient nets nothing", () => expect(payjoinNet(tx([60_000, 40_000], [40_000, 59_000], 1_000), parsePayjoinClaim("1:sr:rs", 2, 2)!)).toBeNull());
  it("null when a prevout is missing", () => {
    const t = tx([60_000, 40_000], [70_000, 29_000], 1_000);
    t.vin[0]!.prevout = null;
    expect(payjoinNet(t, parsePayjoinClaim("1:sr:rs", 2, 2)!)).toBeNull();
  });
  it("null when the fee is negative", () => expect(payjoinNet(tx([60_000, 40_000], [70_000, 31_000], -1), parsePayjoinClaim("1:sr:rs", 2, 2)!)).toBeNull());
});

describe("withoutPj", () => {
  it("drops pj and keeps the rest", () => expect(withoutPj("tx=ab&pj=1:sr:rs&x=1")).toBe("tx=ab&x=1"));
  it("no pj, unchanged", () => expect(withoutPj("tx=ab")).toBe("tx=ab"));
  it("only pj leaves empty", () => expect(withoutPj("pj=1:sr:rs")).toBe(""));
});

type OutputReading = ClaimReadings["outputs"] extends Map<number, infer V> ? V : never;
const change: OutputReading = { kind: "change" };
const payment: OutputReading = { kind: "payment" };
const selfSend: OutputReading = { kind: "self-send" };
const blinded: OutputReading = { kind: "blinded" };
function readings(o: { cluster?: number; outputs?: Record<number, OutputReading> }): ClaimReadings {
  return {
    outputs: new Map(Object.entries(o.outputs ?? {}).map(([k, v]) => [Number(k), v])),
    cluster: o.cluster ? { inputCount: o.cluster } : null,
  };
}
const claim = (v: string, i = 2, o = 2) => parsePayjoinClaim(v, i, o)!;
const tx2x2 = tx([60_000, 40_000], [70_000, 29_000], 1_000);
const row = (r: ReturnType<typeof outsiderReading>, id: string) => r.readings.find((x) => x.id === id);

describe("outsiderReading", () => {
  it("change read on the sender's output is right", () => {
    const r = outsiderReading(tx2x2, claim("1:sr:rs"), readings({ cluster: 2, outputs: { 1: change } }));
    expect(row(r, "out-1")!.wrong).toBe(false);
    expect(row(r, "inputs")!.wrong).toBe(true);
    expect(row(r, "inputs")!.truth.params).toEqual({ k: 1, n: 2 });
    expect(r.summary.key).toBe("results.payjoin.reading.summaryClusterChange");
    expect(r.summary.params).toEqual({ n: 2, paidSat: 70_000, changeSat: 29_000 });
    expect(row(r, "spent")).toMatchObject({ wrong: true, outsider: { params: { apparentSat: 71_000 } }, truth: { params: { netSat: 31_000 } } });
  });
  it("change read on the recipient's output is wrong", () => {
    const r = outsiderReading(tx([60_000, 40_000], [29_000, 70_000], 1_000), claim("1:sr:sr"), readings({ cluster: 2, outputs: { 0: payment, 1: change } }));
    expect(row(r, "out-1")!.wrong).toBe(true);
    expect(row(r, "out-0")!.wrong).toBe(true);
  });
  it("no cluster reading, no inputs row", () => {
    const r = outsiderReading(tx2x2, claim("1:sr:rs"), readings({ outputs: { 1: change } }));
    expect(row(r, "inputs")).toBeUndefined();
    expect(r.summary.key).toBe("results.payjoin.reading.summaryChange");
  });
  it("address-reuse self-send on a recipient output is wrong", () => {
    const r = outsiderReading(tx2x2, claim("1:sr:rs"), readings({ outputs: { 0: selfSend } }));
    expect(row(r, "out-0")!.wrong).toBe(true);
    expect(row(r, "spent")).toBeUndefined();
    expect(r.summary.key).toBe("results.payjoin.reading.summaryNone");
  });
  it("3+ outputs with no change reading: only the inputs row, summaryCluster", () => {
    const t = tx([60_000, 30_000, 40_000], [70_000, 20_000, 39_000], 1_000);
    const r = outsiderReading(t, claim("1:ssr:rss", 3, 3), readings({ cluster: 3 }));
    expect(r.readings.map((x) => x.id)).toEqual(["inputs"]);
    expect(r.summary).toMatchObject({ key: "results.payjoin.reading.summaryCluster", params: { n: 3 } });
  });
  it("no spent row when payjoinNet is null", () => {
    const t = tx([10_000, 50_000], [5_000, 54_000], 1_000);
    const r = outsiderReading(t, claim("1:sr:rs"), readings({ outputs: { 1: change } }));
    expect(row(r, "spent")).toBeUndefined();
  });
  it("blinded readings are skipped", () => {
    const r = outsiderReading(tx2x2, claim("1:sr:rs"), readings({ outputs: { 0: blinded } }));
    expect(r.readings).toEqual([]);
  });
});
