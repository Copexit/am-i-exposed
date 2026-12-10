import { describe, expect, it } from "vitest";
import * as btc from "@scure/btc-signer";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import { toBase64 } from "@/lib/wallet/psbt-builder";
import type { PayjoinRecord } from "@/lib/payjoin/store";
import { explainProposal } from "../payjoin/CheckStep";

const OPTS = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true } as const;
const ME = btc.p2wpkh(hexToBytes("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"), btc.TEST_NETWORK);
const PAY = btc.p2wpkh(hexToBytes("02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5"), btc.TEST_NETWORK);
const EXTRA = btc.p2wpkh(hexToBytes("02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9"), btc.TEST_NETWORK);
const A = "a".repeat(64), B = "b".repeat(64);

describe("explainProposal", () => {
  it("Sign 2's payment line names the output paying the request's script, even after another recipient output", () => {
    const orig = new btc.Transaction(OPTS);
    orig.addInput({ txid: A, index: 0 });
    orig.addOutput({ script: PAY.script, amount: 10_000n });
    orig.addOutput({ script: ME.script, amount: 39_000n });
    const prop = new btc.Transaction(OPTS);
    prop.addInput({ txid: A, index: 0, witnessUtxo: { script: ME.script, amount: 50_000n } });
    prop.addInput({ txid: B, index: 1, witnessUtxo: { script: EXTRA.script, amount: 30_000n } });
    prop.addOutput({ script: EXTRA.script, amount: 5_000n }); // the recipient's own output first
    prop.addOutput({ script: PAY.script, amount: 35_000n });
    prop.addOutput({ script: ME.script, amount: 38_500n });
    const rec: PayjoinRecord = {
      lock: {
        id: "s1", network: "testnet4", outpoints: [`${A}:0`], recipient: { address: PAY.address!, amount: 10_000 },
        mailboxHash: "ab", originalTx: bytesToHex(orig.toBytes(true, false)), originalTxid: orig.id,
        state: "proposal", createdAt: 1, expiresAt: 2, updatedAt: 1,
      },
      progress: {
        id: "s1", uri: "", relay: "", options: { feeContribution: 500, lockOutput: true, feeRate: 2 },
        inputs: [{ outpoint: `${A}:0`, chain: 0, index: 0, value: 50_000 }], events: [], engineVersion: "1",
      },
    };
    const e = explainProposal(toBase64(prop.toPSBT(0)), rec, "testnet4");
    expect(e.substituted).toBeNull();
    expect(e.payment).toEqual({ address: PAY.address, sats: 35_000 });
  });
});
