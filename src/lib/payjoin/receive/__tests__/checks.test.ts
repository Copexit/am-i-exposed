import { describe, it, expect, vi } from "vitest";
import { HDKey } from "@scure/bip32";
import * as btc from "@scure/btc-signer";
import { sha256 } from "@noble/hashes/sha2.js";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import { bytesToHex } from "@/lib/bitcoin/hex";
import { toBase64, walletKey, walletPayment } from "@/lib/wallet/psbt-builder";
import { answerChecks, localBroadcastOk, outpointHash } from "../checks";
import type { OriginalInfo } from "../types";

const account = HDKey.fromMasterSeed(new Uint8Array(32).fill(3)).derive("m/84'/1'/0'");
const TPUB = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: account.publicKey!, chainCode: account.chainCode! }).publicExtendedKey;
const KEY = walletKey(`wpkh(${TPUB}/<0;1>/*)`, "p2wpkh");
const pay = (index: number, chain: 0 | 1 = 0) => walletPayment(KEY, chain, index).pay;
const script = (index: number, chain: 0 | 1 = 0) => bytesToHex(pay(index, chain).script);
const FOREIGN = "0014" + "11".repeat(20);
const T = (n: number) => String(n).padStart(64, "a");

const info = (index: number, txs: unknown[] = []) => ({
  derived: { path: `0/${index}`, address: pay(index).address!, isChange: false, index },
  addressData: null, txs, utxos: [],
}) as unknown as WalletAddressInfo;

function original(inputs: { outpoint: string; scriptHex: string }[], outputs: string[], over: Partial<OriginalInfo> = {}): OriginalInfo {
  return {
    originalPsbtB64: "", fallbackTxHex: "", feeRateSatVb: 2, version: 2,
    inputs: inputs.map(i => ({ ...i, value: 10_000, scriptType: "p2wpkh" as const })),
    outputs: outputs.map(scriptHex => ({ scriptHex, value: 5_000 })),
    params: { minFeeRateSatVb: 1, maxAdditionalFeeSat: null, feeOutputIndex: null, outputSubstitution: false },
    ...over,
  };
}

const never = vi.fn(async () => false);

describe("answerChecks", () => {
  it("counts an input owned by outpoint (UTXO set, frozen or unconfirmed included), by wallet tx output, or by script", async () => {
    // A wallet tx paying address 1 at vout 1: its output is owned even when it is not in the UTXO set (spent, or not scanned as one)
    const walletTx = { txid: T(2), vout: [{ scriptpubkey: FOREIGN }, { scriptpubkey: script(1) }] };
    const w = { infos: [info(0), info(1, [walletTx])], utxos: new Set([`${T(1)}:0`]) };
    const o = original([
      { outpoint: `${T(1)}:0`, scriptHex: FOREIGN },     // in the UTXO set (the frozen and unconfirmed coins are passed in it)
      { outpoint: `${T(2)}:1`, scriptHex: FOREIGN },     // output of a wallet tx paying a wallet address
      { outpoint: `${T(2)}:0`, scriptHex: FOREIGN },     // same tx, output not ours
      { outpoint: `${T(3)}:0`, scriptHex: script(0) },   // prevout script is a wallet address
    ], [script(1), FOREIGN]);
    const a = await answerChecks(o, w, never);
    expect(a.owned).toEqual([true, true, false, true]);
    expect(a.outputs).toEqual([true, false]);
  });

  it("asks the seen set by the outpoint's hash", async () => {
    const seenOne = outpointHash(`${T(5)}:1`);
    const isSeen = vi.fn(async (h: string) => h === seenOne);
    const a = await answerChecks(original([{ outpoint: `${T(4)}:0`, scriptHex: FOREIGN }, { outpoint: `${T(5)}:1`, scriptHex: FOREIGN }], [script(0)]), { infos: [info(0)], utxos: new Set() }, isSeen);
    expect(a.seen).toEqual([false, true]);
    expect(isSeen).toHaveBeenCalledTimes(2);
    expect(outpointHash("x:0")).toBe(bytesToHex(sha256(new TextEncoder().encode("x:0"))));
  });

  it("outpointHash lowercases: the same coin in another case hits the same mark", () => {
    expect(outpointHash(`${"AB".repeat(32)}:1`)).toBe(outpointHash(`${"ab".repeat(32)}:1`));
  });

  it("reuses a cached seen answer without asking the seen set", async () => {
    const isSeen = vi.fn(async () => true);
    const a = await answerChecks(original([{ outpoint: `${T(4)}:0`, scriptHex: FOREIGN }], [script(0)]), { infos: [info(0)], utxos: new Set() }, isSeen, [false]);
    expect(a.seen).toEqual([false]);
    expect(isSeen).not.toHaveBeenCalled();
  });

  it("fails closed: a seen-set error answers seen, unreadable wallet data answers owned", async () => {
    const o = original([{ outpoint: `${T(4)}:0`, scriptHex: FOREIGN }], [script(0)]);
    const bad = { derived: { address: "not an address", isChange: false, index: 0 }, txs: [], utxos: [] } as unknown as WalletAddressInfo;
    const a = await answerChecks(o, { infos: [bad], utxos: new Set() }, async () => { throw new Error("db"); });
    expect(a.seen).toEqual([true]);
    expect(a.owned).toEqual([true]);
    expect(a.outputs).toEqual([false]);
    expect(a.broadcastOk).toBe(false);
  });
});

describe("localBroadcastOk", () => {
  const priv = new Uint8Array(32).fill(5);
  const sender = btc.p2wpkh(secp256k1.getPublicKey(priv, true), btc.TEST_NETWORK);
  function signed(withUtxo = true): string {
    const tx = new btc.Transaction();
    tx.addInput({ txid: T(9), index: 0, ...(withUtxo ? { witnessUtxo: { script: sender.script, amount: 20_000n } } : {}) });
    tx.addOutput({ script: pay(0).script, amount: 19_000n });
    if (!withUtxo) return toBase64(tx.toPSBT(0));
    tx.sign(priv);
    tx.finalizeIdx(0);
    return toBase64(tx.toPSBT(0));
  }
  const o = (b64: string, feeRateSatVb = 2) => original([], [], { originalPsbtB64: b64, feeRateSatVb });

  it("accepts a final, validly signed Original at 1 sat/vB or more", () => {
    expect(localBroadcastOk(o(signed()))).toBe(true);
    expect(localBroadcastOk(o(signed(), 1))).toBe(true);
  });

  it("refuses a low fee rate, a missing UTXO or signature, a bad signature, and garbage", () => {
    expect(localBroadcastOk(o(signed(), 0.9))).toBe(false);
    expect(localBroadcastOk(o(signed(false)))).toBe(false);
    const tx = btc.Transaction.fromPSBT(Uint8Array.from(atob(signed()), c => c.charCodeAt(0)));
    const [sig, pub] = tx.getInput(0).finalScriptWitness!;
    const flipped = Uint8Array.from(sig!);
    flipped[10]! ^= 1;
    tx.updateInput(0, { finalScriptWitness: [flipped, pub!] }, true);
    expect(localBroadcastOk(o(toBase64(tx.toPSBT(0))))).toBe(false);
    expect(localBroadcastOk(o("not base64!"))).toBe(false);
  });
});
