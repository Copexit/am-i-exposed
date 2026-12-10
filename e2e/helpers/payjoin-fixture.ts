import type { MockTx } from "./mock-api";

/**
 * Synthetic 2-in/2-out P2WPKH Payjoin (made-up txid and keys, valid mainnet addresses).
 * Sender spends 60,000, recipient adds 40,000; outputs 70,000 (recipient) and 29,000
 * (sender change), fee 1,000. Served with mockExtraTxs; its parents are unknown (404).
 */
const p2wpkh = (hash: string, address: string, value: number) => ({
  scriptpubkey: `0014${hash}`,
  scriptpubkey_asm: `OP_0 OP_PUSHBYTES_20 ${hash}`,
  scriptpubkey_type: "v0_p2wpkh",
  scriptpubkey_address: address,
  value,
});

const input = (txid: string, prevout: ReturnType<typeof p2wpkh>) => ({
  txid,
  vout: 0,
  prevout,
  scriptsig: "",
  scriptsig_asm: "",
  witness: [`30440220${"11".repeat(32)}0220${"22".repeat(32)}01`, `02${"33".repeat(32)}`],
  is_coinbase: false,
  sequence: 4294967293,
});

export const PJ_TX: MockTx = {
  txid: "9a7c".repeat(16),
  version: 2,
  locktime: 0,
  vin: [
    input("e1".repeat(32), p2wpkh("a1".repeat(20), "bc1q5xs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp4gkthz", 60_000)),
    input("e2".repeat(32), p2wpkh("b2".repeat(20), "bc1qk2et9v4jk2et9v4jk2et9v4jk2et9v4jhzxjr8", 40_000)),
  ],
  vout: [
    p2wpkh("c3".repeat(20), "bc1qc0pu8s7rc0pu8s7rc0pu8s7rc0pu8s7rfdgfg5", 70_000),
    p2wpkh("d4".repeat(20), "bc1q6n2df4x56n2df4x56n2df4x56n2df4x56nessm", 29_000),
  ],
  size: 370,
  weight: 832,
  sigops: 2,
  fee: 1_000,
  status: { confirmed: true, block_height: 870_000, block_hash: "00".repeat(32), block_time: 1_730_000_000 },
};

/** Inputs: sender, recipient. Outputs: recipient (70,000), sender change (29,000). */
export const PJ_CLAIM = "1:sr:rs";
