import { describe, it, expect } from "vitest";
import * as btc from "@scure/btc-signer";
import { RawPSBTV0 } from "@scure/btc-signer/psbt.js";
import { HDKey } from "@scure/bip32";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import { RBF_SEQUENCE, toBase64, walletKey, type WalletKey } from "@/lib/wallet/psbt-builder";
import { b64ToBytes, fromB64, RAW_OPTS } from "../../psbt";
import { checkReceiveSign, compatibilityCopy, preSignCheck, rebuildForReceive } from "../psbt";
import type { OriginalInfo } from "../types";

// Test-only master keys: the receiver's wallet (signs its own input) and the sender (signs the Original).
const RMASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(9));
const SMASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(7));
const FP = RMASTER.fingerprint.toString(16).padStart(8, "0");
const NET = btc.TEST_NETWORK;
type RType = Exclude<ScriptType, "p2pkh">;
const PURPOSE: Record<RType, number> = { "p2sh-p2wpkh": 49, p2wpkh: 84, p2tr: 86 };
const WRAP: Record<RType, (k: string) => string> = { "p2sh-p2wpkh": k => `sh(wpkh(${k}/<0;1>/*))`, p2wpkh: k => `wpkh(${k}/<0;1>/*)`, p2tr: k => `tr(${k}/<0;1>/*)` };
type Signer = Parameters<btc.Transaction["sign"]>[0];
const SIGNER = RMASTER as unknown as Signer;

const SESSION_INDEX = 5;
const COIN_INDEX = 2;
const COIN = 30_000;
const SHARE = 100;
const HELP = 200;

function wallet(type: RType): WalletKey {
  const account = RMASTER.derive(`m/${PURPOSE[type]}'/1'/0'`);
  const tpub = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: account.publicKey!, chainCode: account.chainCode!, depth: 3, index: account.index, parentFingerprint: account.parentFingerprint }).publicExtendedKey;
  return walletKey(WRAP[type](`[${FP}/${PURPOSE[type]}h/1h/0h]${tpub}`), type);
}

function payOf(key: WalletKey, chain: 0 | 1, index: number) {
  const pub = key.hdKey.deriveChild(chain).deriveChild(index).publicKey!;
  if (key.scriptType === "p2tr") return btc.p2tr(pub.subarray(1), undefined, NET);
  if (key.scriptType === "p2sh-p2wpkh") return btc.p2sh(btc.p2wpkh(pub, NET), NET);
  return btc.p2wpkh(pub, NET);
}

function funding(script: Uint8Array, value: number, salt: number) {
  const tx = new btc.Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true });
  tx.addOutput({ script, amount: BigInt(value) });
  tx.addInput({ txid: new Uint8Array(32).fill(salt), index: 0, finalScriptSig: new Uint8Array([0x51]) });
  const raw = tx.toBytes(true, false);
  return { txid: btc.Transaction.fromRaw(raw, RAW_OPTS).id, hex: bytesToHex(raw) };
}

type Raw = ReturnType<typeof RawPSBTV0.decode>;
const raw = (b64: string) => RawPSBTV0.decode(b64ToBytes(b64));
function rawEdit(b64: string, fn: (p: Raw) => void): string {
  const p = raw(b64);
  fn(p);
  return toBase64(RawPSBTV0.encode(p));
}
const keysOf = (m: object) => Object.keys(m).filter(k => (m as Record<string, unknown>)[k] !== undefined).sort();

/**
 * A sender's signed Original paying the receiver's session address, and the engine's to_sign:
 * the receiver's coin inserted at index 0, the session output raised by the coin minus its fee
 * share, the sender's change lowered by the fee help. Sender inputs carry witnessUtxo only.
 */
function scenario(type: RType) {
  const key = wallet(type);
  const session = payOf(key, 0, SESSION_INDEX);
  const spub = SMASTER.derive("m/84'/1'/0'/0/0");
  const spay = btc.p2wpkh(spub.publicKey!, NET);
  const sf = funding(spay.script, 110_000, 1);
  const schange = btc.p2wpkh(SMASTER.derive("m/84'/1'/0'/1/0").publicKey!, NET).script;

  const orig = new btc.Transaction({ version: 2, lockTime: 200_000, ...RAW_OPTS });
  orig.addInput({ txid: sf.txid, index: 0, sequence: RBF_SEQUENCE, witnessUtxo: { script: spay.script, amount: 110_000n } });
  orig.addOutput({ script: session.script, amount: 80_000n });
  orig.addOutput({ script: schange, amount: 28_000n });
  orig.signIdx(spub.privateKey!, 0);
  orig.finalizeIdx(0);
  const originalPsbtB64 = toBase64(orig.toPSBT(0));
  const senderOutpoint = `${sf.txid}:0`;

  const cpay = payOf(key, 0, COIN_INDEX);
  const cf = funding(cpay.script, COIN, 2);
  const ownOutpoint = `${cf.txid}:0`;
  const t = new btc.Transaction({ version: 2, lockTime: 200_000, ...RAW_OPTS });
  t.addInput({ txid: cf.txid, index: 0, sequence: RBF_SEQUENCE, witnessUtxo: { script: cpay.script, amount: BigInt(COIN) } });
  t.addInput({ txid: sf.txid, index: 0, sequence: RBF_SEQUENCE, witnessUtxo: { script: spay.script, amount: 110_000n } });
  t.addOutput({ script: session.script, amount: BigInt(80_000 + COIN - SHARE) });
  t.addOutput({ script: schange, amount: BigInt(28_000 - HELP) });
  const toSign = toBase64(t.toPSBT(0));

  const info: OriginalInfo = {
    originalPsbtB64, fallbackTxHex: bytesToHex(orig.extract()), feeRateSatVb: 18, version: 2,
    inputs: [{ outpoint: senderOutpoint, scriptHex: bytesToHex(spay.script), value: 110_000, scriptType: "p2wpkh" }],
    outputs: [{ scriptHex: bytesToHex(session.script), value: 80_000 }, { scriptHex: bytesToHex(schange), value: 28_000 }],
    params: { minFeeRateSatVb: 1, maxAdditionalFeeSat: 300, feeOutputIndex: 1, outputSubstitution: false },
  };
  const own = { outpoint: ownOutpoint, chain: 0 as const, index: COIN_INDEX, value: COIN };
  const ownOutput = { address: session.address!, chain: 0 as const, index: SESSION_INDEX };
  const prevTxHex = new Map(type === "p2tr" ? [] : [[cf.txid, cf.hex] as const]);
  const rebuilt = rebuildForReceive(toSign, key, own, ownOutput, prevTxHex);
  const reserved = { outpoint: ownOutpoint, value: COIN };
  return { reserved, key, session, sf, spay, cf, toSign, info, own, ownOutput, prevTxHex, rebuilt, ownOutpoint, senderOutpoint, originalPsbtB64 };
}

function sign(b64: string) {
  const t = fromB64(b64);
  expect(t.sign(SIGNER)).toBe(1);
  return t;
}

describe("rebuildForReceive", () => {
  for (const type of ["p2wpkh", "p2tr", "p2sh-p2wpkh"] as const) {
    it(`${type}: the own input regains derivation and UTXO data, the session output its derivation, sender fields untouched`, () => {
      const s = scenario(type);
      const p = raw(s.rebuilt);
      const path = [PURPOSE[type] + 0x80000000, 1 + 0x80000000, 0x80000000];
      const ownIn = p.inputs[0]!;
      expect(ownIn.witnessUtxo).toBeDefined();
      if (type === "p2tr") {
        expect(ownIn.tapBip32Derivation![0]![1].der.path).toEqual([...path, 0, COIN_INDEX]);
        expect(ownIn.nonWitnessUtxo).toBeUndefined();
        expect(p.outputs[0]!.tapBip32Derivation![0]![1].der.path).toEqual([...path, 0, SESSION_INDEX]);
      } else {
        expect(ownIn.bip32Derivation![0]![1].path).toEqual([...path, 0, COIN_INDEX]);
        expect(ownIn.nonWitnessUtxo).toBeDefined();
        expect(p.outputs[0]!.bip32Derivation![0]![1].path).toEqual([...path, 0, SESSION_INDEX]);
      }
      if (type === "p2sh-p2wpkh") expect(ownIn.redeemScript).toBeDefined();
      expect(keysOf(p.inputs[1]!)).toEqual(["witnessUtxo"]);
      expect(keysOf(p.outputs[1]!)).toEqual([]);
      expect(p.global.xpub).toHaveLength(1);
      // Same unsigned transaction as to_sign
      expect(fromB64(s.rebuilt).id).toBe(fromB64(s.toSign).id);
    });
  }

  it("tags the session output only when the address re-derives exactly", () => {
    const s = scenario("p2wpkh");
    const off = rebuildForReceive(s.toSign, s.key, s.own, { ...s.ownOutput, index: SESSION_INDEX + 1 }, s.prevTxHex);
    for (const o of raw(off).outputs) expect(keysOf(o)).toEqual([]);
  });

  it("derives witnessUtxo for a sender input carrying only nonWitnessUtxo, adds nothing else", () => {
    const s = scenario("p2tr");
    const only = rawEdit(s.toSign, r => { delete r.inputs[1]!.witnessUtxo; r.inputs[1]!.nonWitnessUtxo = btc.RawTx.decode(hexToBytes(s.sf.hex)) as NonNullable<Raw["inputs"][number]["nonWitnessUtxo"]>; });
    const p = raw(rebuildForReceive(only, s.key, s.own, s.ownOutput, s.prevTxHex));
    expect(keysOf(p.inputs[1]!)).toEqual(["nonWitnessUtxo", "witnessUtxo"]);
    expect(bytesToHex(p.inputs[1]!.witnessUtxo!.script)).toBe(bytesToHex(s.spay.script));
    expect(p.inputs[1]!.witnessUtxo!.amount).toBe(110_000n);
  });

  it("tags the session output given as an uppercase bech32 address (compared by script)", () => {
    const s = scenario("p2wpkh");
    const up = rebuildForReceive(s.toSign, s.key, s.own, { ...s.ownOutput, address: s.ownOutput.address.toUpperCase() }, s.prevTxHex);
    expect(raw(up).outputs[0]!.bip32Derivation).toHaveLength(1);
  });

  it("takes a sender prevout from its nonWitnessUtxo and refuses a witnessUtxo that disagrees", () => {
    const s = scenario("p2wpkh");
    const both = rawEdit(s.toSign, r => { r.inputs[1]!.nonWitnessUtxo = btc.RawTx.decode(hexToBytes(s.sf.hex)) as NonNullable<Raw["inputs"][number]["nonWitnessUtxo"]>; });
    expect(raw(rebuildForReceive(both, s.key, s.own, s.ownOutput, s.prevTxHex)).inputs[1]!.witnessUtxo!.amount).toBe(110_000n);
    const lied = rawEdit(both, r => { r.inputs[1]!.witnessUtxo = { ...r.inputs[1]!.witnessUtxo!, amount: 1n }; });
    expect(() => rebuildForReceive(lied, s.key, s.own, s.ownOutput, s.prevTxHex)).toThrow(/witnessUtxo/);
  });

  it("refuses a to_sign without the own input or with an own coin that is not the wallet's", () => {
    const s = scenario("p2wpkh");
    expect(() => rebuildForReceive(s.toSign, s.key, { ...s.own, outpoint: `${"00".repeat(32)}:0` }, s.ownOutput, s.prevTxHex)).toThrow();
    expect(() => rebuildForReceive(s.toSign, s.key, { ...s.own, value: COIN + 1 }, s.ownOutput, s.prevTxHex)).toThrow();
  });
});

describe("preSignCheck", () => {
  const CEILING = 3_400;
  it("accepts the engine's contribution", () => {
    const s = scenario("p2wpkh");
    expect(preSignCheck(s.toSign, s.info, s.reserved, bytesToHex(s.session.script), CEILING)).toEqual({ ok: true });
  });

  it("refuses an extra or missing input, a changed sender output, a fee share over the ceiling", () => {
    const s = scenario("p2wpkh");
    const script = bytesToHex(s.session.script);
    const check = (b64: string, ceiling = CEILING) => preSignCheck(b64, s.info, s.reserved, script, ceiling);
    const extra = rawEdit(s.toSign, r => {
      r.global.unsignedTx!.inputs.push({ txid: new Uint8Array(32).fill(3), index: 0, sequence: RBF_SEQUENCE, finalScriptSig: new Uint8Array() });
      r.inputs.push({ witnessUtxo: { script: s.spay.script, amount: 1n } });
    });
    expect(check(extra)).toEqual({ ok: false, reason: "inputs" });
    expect(preSignCheck(s.toSign, s.info, { ...s.reserved, outpoint: `${"00".repeat(32)}:0` }, script, CEILING)).toEqual({ ok: false, reason: "inputs" });
    // The sender's fee output lowered beyond the allowed help, or raised
    expect(check(rawEdit(s.toSign, r => { r.global.unsignedTx!.outputs[1]!.amount -= 101n; }))).toEqual({ ok: false, reason: "outputs" });
    expect(check(rawEdit(s.toSign, r => { r.global.unsignedTx!.outputs[1]!.amount += BigInt(HELP + 1); }))).toEqual({ ok: false, reason: "outputs" });
    expect(check(rawEdit(s.toSign, r => { r.global.unsignedTx!.outputs[1]!.script = s.spay.script; }))).toEqual({ ok: false, reason: "outputs" });
    // No fee output named: the change may not move at all
    expect(preSignCheck(s.toSign, { ...s.info, params: { ...s.info.params, feeOutputIndex: null } }, s.reserved, script, CEILING)).toEqual({ ok: false, reason: "outputs" });
    // The session output raised by more than the coin
    expect(check(rawEdit(s.toSign, r => { r.global.unsignedTx!.outputs[0]!.amount += BigInt(SHARE + 1); }))).toEqual({ ok: false, reason: "outputs" });
    expect(check(s.toSign, SHARE - 1)).toEqual({ ok: false, reason: "fee" });
    expect(check(s.toSign, SHARE)).toEqual({ ok: true });
    expect(check("garbage")).toEqual({ ok: false, reason: "unreadable" });
  });

  it("refuses a sender input the engine reports as non-nested P2SH or other", () => {
    const s = scenario("p2wpkh");
    const script = bytesToHex(s.session.script);
    for (const scriptType of ["p2sh", "other"] as const) {
      const info = { ...s.info, inputs: [{ ...s.info.inputs[0]!, scriptType }] };
      expect(preSignCheck(s.toSign, info, s.reserved, script, CEILING)).toEqual({ ok: false, reason: "sender-type" });
    }
  });

  it("takes the fee share from the wallet's coin value, not to_sign's, and refuses a disagreement", () => {
    const s = scenario("p2wpkh");
    const script = bytesToHex(s.session.script);
    // to_sign claims a larger coin: the share computed from it would hide a real share over the ceiling
    const inflated = rawEdit(s.toSign, r => { r.inputs[0]!.witnessUtxo = { ...r.inputs[0]!.witnessUtxo!, amount: BigInt(COIN + 5_000) }; });
    expect(preSignCheck(inflated, s.info, s.reserved, script, CEILING)).toEqual({ ok: false, reason: "inputs" });
    expect(preSignCheck(s.toSign, s.info, { ...s.reserved, value: COIN - 50 }, script, CEILING)).toEqual({ ok: false, reason: "inputs" });
  });

  it("refuses a to_sign whose version, locktime or sender sequence differs from the Original", () => {
    const s = scenario("p2wpkh");
    const check = (b64: string) => preSignCheck(b64, s.info, s.reserved, bytesToHex(s.session.script), CEILING);
    expect(check(rawEdit(s.toSign, r => { r.global.unsignedTx!.lockTime += 1; }))).toEqual({ ok: false, reason: "tx" });
    expect(check(rawEdit(s.toSign, r => { r.global.unsignedTx!.version = 1; }))).toEqual({ ok: false, reason: "tx" });
    expect(check(rawEdit(s.toSign, r => { r.global.unsignedTx!.inputs[1]!.sequence = 0xffffffff; }))).toEqual({ ok: false, reason: "tx" });
  });
});

describe("compatibilityCopy", () => {
  it("puts the Original's final scripts on the sender's inputs only", () => {
    const s = scenario("p2wpkh");
    const p = raw(compatibilityCopy(s.rebuilt, s.originalPsbtB64));
    const o = raw(s.originalPsbtB64);
    expect(p.inputs[1]!.finalScriptWitness!.map(bytesToHex)).toEqual(o.inputs[0]!.finalScriptWitness!.map(bytesToHex));
    expect(p.inputs[0]!.finalScriptWitness).toBeUndefined();
    expect(p.inputs[0]!.bip32Derivation).toBeDefined();
  });
});

describe("checkReceiveSign", () => {
  for (const type of ["p2wpkh", "p2tr", "p2sh-p2wpkh"] as const) {
    it(`${type}: accepts the signed copy; result is to_sign plus the own final scripts, sender inputs bare`, () => {
      const s = scenario(type);
      const res = checkReceiveSign(s.toSign, toBase64(sign(s.rebuilt).toPSBT()), s.ownOutpoint);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const p = raw(res.finalizedB64);
      expect(keysOf(p.inputs[0]!)).toEqual(type === "p2sh-p2wpkh" ? ["finalScriptSig", "finalScriptWitness", "witnessUtxo"] : ["finalScriptWitness", "witnessUtxo"]);
      expect(keysOf(p.inputs[1]!)).toEqual(["witnessUtxo"]);
      expect(p.global.xpub).toBeUndefined();
      if (type === "p2sh-p2wpkh") {
        // Nested P2WPKH: the scriptSig is the push of the witness program
        const program = btc.p2wpkh(s.key.hdKey.deriveChild(0).deriveChild(COIN_INDEX).publicKey!).script;
        expect(bytesToHex(p.inputs[0]!.finalScriptSig!)).toBe(bytesToHex(btc.Script.encode([program])));
        expect(p.inputs[0]!.finalScriptWitness).toHaveLength(2);
      }
    });
  }

  it("accepts a Coldcard raw tx from the compatibility copy and drops the sender placeholders", () => {
    const s = scenario("p2wpkh");
    const clean = checkReceiveSign(s.toSign, toBase64(sign(s.rebuilt).toPSBT()), s.ownOutpoint);
    const t = sign(compatibilityCopy(s.rebuilt, s.originalPsbtB64));
    t.finalizeIdx(0);
    const rawTx = bytesToHex(t.extract());
    expect(checkReceiveSign(s.toSign, rawTx, s.ownOutpoint)).toEqual(clean);
  });

  it("strips placeholder finals and partial sigs a device left on sender inputs", () => {
    const s = scenario("p2tr");
    const signed = toBase64(sign(compatibilityCopy(s.rebuilt, s.originalPsbtB64)).toPSBT());
    const dirty = rawEdit(signed, r => {
      r.inputs[1]!.partialSig = [[new Uint8Array(33).fill(2), new Uint8Array(71).fill(1)]];
      r.inputs[1]!.tapKeySig = new Uint8Array(64).fill(1);
    });
    expect(raw(dirty).inputs[1]!.finalScriptWitness).toBeDefined();
    const res = checkReceiveSign(s.toSign, dirty, s.ownOutpoint);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // Taproot signatures are randomized: compare the fields, not the bytes
    const p = raw(res.finalizedB64);
    expect(keysOf(p.inputs[0]!)).toEqual(["finalScriptWitness", "witnessUtxo"]);
    expect(keysOf(p.inputs[1]!)).toEqual(["witnessUtxo"]);
  });

  it("refuses a tampered output, an extra input, a missing or SIGHASH_NONE own signature, an unknown own coin", () => {
    const s = scenario("p2wpkh");
    const signed = toBase64(sign(s.rebuilt).toPSBT());
    const diffs = (returned: string, op = s.ownOutpoint) => { const r = checkReceiveSign(s.toSign, returned, op); return r.ok ? [] : r.diffs; };
    expect(diffs(rawEdit(signed, r => { r.global.unsignedTx!.outputs[1]!.amount += 1n; }))).toEqual(["outputs"]);
    expect(diffs(rawEdit(signed, r => {
      r.global.unsignedTx!.inputs.push({ txid: new Uint8Array(32).fill(3), index: 0, sequence: RBF_SEQUENCE, finalScriptSig: new Uint8Array() });
      r.inputs.push({});
    }))).toContain("inputs");
    expect(diffs(s.rebuilt)).toEqual(["unsigned-own-input"]);
    const none = fromB64(s.rebuilt);
    none.updateInput(0, { sighashType: btc.SigHash.NONE });
    expect(none.sign(SIGNER, [btc.SigHash.NONE])).toBe(1);
    expect(diffs(toBase64(none.toPSBT()))).toEqual(["unsigned-own-input"]);
    expect(diffs(signed, `${"00".repeat(32)}:0`)).toEqual(["inputs"]);
    expect(diffs("not a tx")).toEqual(["not-tx"]);
  });
});
