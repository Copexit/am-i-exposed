import { describe, it, expect } from "vitest";
import * as btc from "@scure/btc-signer";
import { RawPSBTV0 } from "@scure/btc-signer/psbt.js";
import { HDKey } from "@scure/bip32";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import { buildPsbt, parsePath, RBF_SEQUENCE, toBase64, walletKey, type DraftCoin, type WalletKey } from "@/lib/wallet/psbt-builder";
import {
  checkSign2, claimFromSession, estimateSignedOriginalBytes, feeContribution, originalFeeRate, PJ_MAX_ORIGINAL_BYTES, rawToFinalizedPsbt,
  rebuildMetadata, stripForPayjoin, verifyRecipientInputs, type OwnInput,
} from "../psbt";

// Test-only master keys: the private sides exist here to play the sender's signer and the recipient's wallet.
const MASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(7));
const RMASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(9));
const FP = MASTER.fingerprint.toString(16).padStart(8, "0");
const PURPOSE: Record<ScriptType, number> = { p2pkh: 44, "p2sh-p2wpkh": 49, p2wpkh: 84, p2tr: 86 };
const WRAP: Record<ScriptType, (k: string) => string> = {
  p2pkh: k => `pkh(${k}/<0;1>/*)`, "p2sh-p2wpkh": k => `sh(wpkh(${k}/<0;1>/*))`, p2wpkh: k => `wpkh(${k}/<0;1>/*)`, p2tr: k => `tr(${k}/<0;1>/*)`,
};
const NET = btc.TEST_NETWORK;
const RAW_OPTS = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true } as const;
const RECIPIENT = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const PAY_SCRIPT = bytesToHex(btc.OutScript.encode(btc.Address(NET).decode(RECIPIENT)));
type Signer = Parameters<btc.Transaction["sign"]>[0];
const SIGNER = MASTER as unknown as Signer;

function wallet(type: ScriptType): WalletKey {
  const account = MASTER.derive(`m/${PURPOSE[type]}'/1'/0'`);
  const tpub = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: account.publicKey!, chainCode: account.chainCode!, depth: 3, index: account.index, parentFingerprint: account.parentFingerprint }).publicExtendedKey;
  return walletKey(WRAP[type](`[${FP}/${PURPOSE[type]}h/1h/0h]${tpub}`), type);
}

function funding(address: string, value: number, salt: number, version = 2) {
  const tx = new btc.Transaction({ allowUnknownInputs: true, version, allowUnknownVersion: true });
  tx.addOutputAddress(address, BigInt(value), NET);
  tx.addInput({ txid: new Uint8Array(32).fill(salt), index: 0, finalScriptSig: new Uint8Array([0x51]) });
  const raw = tx.toBytes(true, false);
  return { txid: btc.Transaction.fromRaw(raw, { allowUnknownInputs: true, allowUnknownVersion: true }).id, hex: bytesToHex(raw) };
}

function scriptOf(key: WalletKey, chain: 0 | 1, index: number) {
  const pub = key.hdKey.deriveChild(chain).deriveChild(index).publicKey!;
  switch (key.scriptType) {
    case "p2wpkh": return btc.p2wpkh(pub, NET);
    case "p2pkh": return btc.p2pkh(pub, NET);
    case "p2sh-p2wpkh": return btc.p2sh(btc.p2wpkh(pub, NET), NET);
    case "p2tr": return btc.p2tr(pub.subarray(1), undefined, NET);
  }
}

function coin(key: WalletKey, chain: 0 | 1, index: number, value: number, salt: number, version?: number): DraftCoin {
  const address = scriptOf(key, chain, index).address!;
  const f = funding(address, value, salt, version);
  return { txid: f.txid, vout: 0, value, address, chain, index, prevTxHex: f.hex };
}

const b64ToBytes = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const fromB64 = (s: string) => btc.Transaction.fromPSBT(b64ToBytes(s), RAW_OPTS);
type Raw = ReturnType<typeof RawPSBTV0.decode>;
/** Edits a PSBT below the Transaction class (as a hostile peer or a lossy signer could). */
function rawEdit(b64: string, fn: (p: Raw) => void): string {
  const p = RawPSBTV0.decode(b64ToBytes(b64));
  fn(p);
  return toBase64(RawPSBTV0.encode(p));
}

const CHANGE_INDEX = 3;
const R_VALUE = 30_000;
const CONTRIBUTION = 150;

interface Opts { nOwn?: 1 | 2; rType?: "p2wpkh" | "p2tr"; ownUtxo?: boolean; recipientFinal?: boolean; rSighash?: number; prevVersion?: number }

/** A sender wallet's signed Original and a recipient's proposal (one recipient input at index 1, payment +R, change -contribution). */
function scenario(type: ScriptType, opts: Opts = {}) {
  const { nOwn = 1, rType = "p2wpkh", ownUtxo = true, recipientFinal = true } = opts;
  const key = wallet(type);
  const coins = nOwn === 2 ? [coin(key, 0, 0, 60_000, 1), coin(key, 1, 2, 50_000, 2)] : [coin(key, 0, 0, 110_000, 1, opts.prevVersion)];
  const { psbt, draft } = buildPsbt({ key, coins, recipient: RECIPIENT, amount: 80_000, change: { value: 28_000, index: CHANGE_INDEX }, fee: 2_000, lockTime: 200_000, random: () => 0 });
  const unsignedB64 = toBase64(psbt);
  const signed = btc.Transaction.fromPSBT(psbt);
  signed.sign(SIGNER);
  signed.finalize();
  const originalB64 = toBase64(signed.toPSBT());
  const originalHex = bytesToHex(signed.extract());

  const rk = RMASTER.derive("m/84'/1'/0'/0/0");
  const rpub = rk.publicKey!;
  const rpay = rType === "p2tr" ? btc.p2tr(rpub.subarray(1), undefined, NET) : btc.p2wpkh(rpub, NET);
  const rf = funding(rpay.address!, R_VALUE, 50);

  const p = new btc.Transaction({ version: 2, lockTime: draft.lockTime, ...RAW_OPTS });
  const ownIns = draft.inputs.map(i => {
    const c = coins.find(c => c.txid === i.txid)!;
    return { txid: i.txid, index: i.vout, sequence: RBF_SEQUENCE, witnessUtxo: { script: scriptOf(key, c.chain, c.index).script, amount: BigInt(c.value) } };
  });
  const rIn = {
    txid: rf.txid, index: 0, sequence: RBF_SEQUENCE, witnessUtxo: { script: rpay.script, amount: BigInt(R_VALUE) },
    ...(rType === "p2tr" ? { tapInternalKey: rpub.subarray(1) } : {}),
    ...(opts.rSighash !== undefined ? { sighashType: opts.rSighash } : {}),
  };
  const ins = [ownIns[0]!, rIn, ...ownIns.slice(1)];
  for (const i of ins) p.addInput(i);
  for (const o of draft.outputs) {
    const amount = o.changeIndex !== undefined ? o.value - CONTRIBUTION : o.value + R_VALUE;
    p.addOutput({ script: hexToBytes(o.script), amount: BigInt(amount) });
  }
  p.signIdx(rk.privateKey!, 1, opts.rSighash !== undefined ? [opts.rSighash] : undefined);
  if (recipientFinal) p.finalizeIdx(1);
  let proposal = toBase64(p.toPSBT(0));
  if (!ownUtxo) proposal = rawEdit(proposal, r => { r.inputs.forEach((m, i) => { if (i !== 1) delete m.witnessUtxo; }); });

  const own: OwnInput[] = draft.inputs.map(i => {
    const c = coins.find(c => c.txid === i.txid)!;
    return { outpoint: `${i.txid}:${i.vout}`, chain: c.chain, index: c.index, value: c.value };
  });
  const prevTxHex = new Map(type === "p2tr" ? [] : coins.map(c => [c.txid, c.prevTxHex!] as const));
  return { key, coins, draft, unsignedB64, originalB64, originalHex, proposal, own, ownSet: new Set(own.map(o => o.outpoint)), prevTxHex, rf, rpay };
}

function signRebuilt(s: ReturnType<typeof scenario>) {
  const rebuilt = rebuildMetadata(s.proposal, s.key, s.own, CHANGE_INDEX, s.prevTxHex);
  const t = fromB64(rebuilt);
  const n = t.sign(SIGNER);
  return { rebuilt, signed: t, n, b64: toBase64(t.toPSBT()) };
}

describe("stripForPayjoin", () => {
  it("drops nonWitnessUtxo for segwit inputs, the xpub and every derivation; keeps witnessUtxo", () => {
    for (const type of ["p2wpkh", "p2sh-p2wpkh", "p2tr"] as const) {
      const s = scenario(type);
      for (const b64 of [s.unsignedB64, s.originalB64]) {
        const p = RawPSBTV0.decode(b64ToBytes(stripForPayjoin(b64)));
        expect(p.global.xpub).toBeUndefined();
        for (const i of p.inputs) {
          expect(i.witnessUtxo).toBeDefined();
          expect(i.nonWitnessUtxo).toBeUndefined();
          expect(i.bip32Derivation).toBeUndefined();
          expect(i.tapBip32Derivation).toBeUndefined();
          expect(i.tapInternalKey).toBeUndefined();
        }
        for (const o of p.outputs) {
          expect(o.bip32Derivation).toBeUndefined();
          expect(o.tapBip32Derivation).toBeUndefined();
          expect(o.redeemScript).toBeUndefined();
        }
      }
      // the unsigned copy really had them before
      const before = RawPSBTV0.decode(b64ToBytes(s.unsignedB64));
      expect(before.global.xpub).toBeDefined();
      if (type !== "p2tr") expect(RawPSBTV0.decode(b64ToBytes(s.originalB64)).inputs[0]!.nonWitnessUtxo).toBeDefined();
    }
  });

  it("keeps nonWitnessUtxo for p2pkh", () => {
    const s = scenario("p2pkh");
    const p = RawPSBTV0.decode(b64ToBytes(stripForPayjoin(s.originalB64)));
    expect(p.inputs[0]!.nonWitnessUtxo).toBeDefined();
    expect(p.global.xpub).toBeUndefined();
  });

  it("estimates the stripped signed Original size from above, closely", () => {
    for (const type of ["p2wpkh", "p2sh-p2wpkh", "p2tr"] as const) {
      for (const nOwn of [1, 2] as const) {
        const s = scenario(type, { nOwn });
        const actual = b64ToBytes(stripForPayjoin(s.originalB64)).length;
        const est = estimateSignedOriginalBytes(nOwn, 2, type);
        expect(est).toBeGreaterThanOrEqual(actual);
        expect(est - actual).toBeLessThan(40 * nOwn + 40);
      }
    }
    expect(estimateSignedOriginalBytes(25, 2, "p2wpkh")).toBeLessThan(PJ_MAX_ORIGINAL_BYTES);
    expect(estimateSignedOriginalBytes(40, 2, "p2wpkh")).toBeGreaterThan(PJ_MAX_ORIGINAL_BYTES);
    expect(estimateSignedOriginalBytes(1, 2, "p2pkh")).toBeGreaterThan(PJ_MAX_ORIGINAL_BYTES);
  });
});

describe("rawToFinalizedPsbt", () => {
  it("turns a raw signed tx into the finalized PSBT of the unsigned one", () => {
    for (const type of ["p2wpkh", "p2sh-p2wpkh", "p2tr"] as const) {
      const s = scenario(type, { nOwn: 2 });
      const out = fromB64(rawToFinalizedPsbt(s.unsignedB64, s.originalHex));
      expect(out.isFinal).toBe(true);
      expect(bytesToHex(out.extract())).toBe(s.originalHex);
    }
  });

  it("refuses a raw tx of another transaction or an unsigned one", () => {
    const s = scenario("p2wpkh");
    const other = scenario("p2wpkh", { nOwn: 2 });
    expect(() => rawToFinalizedPsbt(s.unsignedB64, other.originalHex)).toThrow();
    const unsignedRaw = bytesToHex(fromB64(s.unsignedB64).toBytes(true, false));
    expect(() => rawToFinalizedPsbt(s.unsignedB64, unsignedRaw)).toThrow();
  });
});

describe("rebuildMetadata", () => {
  for (const type of ["p2wpkh", "p2tr", "p2sh-p2wpkh"] as const) {
    it(`${type}: own inputs get what a signer needs, the reduced change its derivation`, () => {
      const s = scenario(type, { nOwn: 2 });
      const { rebuilt, n } = signRebuilt(s);
      expect(n).toBe(2);
      const t = fromB64(rebuilt);
      const account = parsePath(`m/${PURPOSE[type]}'/1'/0'`)!;
      for (const i of [0, 2]) {
        const inp = t.getInput(i);
        expect(inp.witnessUtxo).toBeDefined();
        if (type === "p2tr") {
          expect(inp.tapInternalKey).toBeDefined();
          expect(inp.tapBip32Derivation![0]![1].der.path.slice(0, 3)).toEqual(account);
          expect(inp.nonWitnessUtxo).toBeUndefined();
        } else {
          expect(inp.bip32Derivation![0]![1].fingerprint).toBe(MASTER.fingerprint);
          expect(inp.nonWitnessUtxo).toBeDefined();
          expect(inp.redeemScript !== undefined).toBe(type === "p2sh-p2wpkh");
        }
      }
      // recipient input untouched and still final
      expect(t.getInput(1).finalScriptWitness!.length).toBeGreaterThan(0);
      // change found by script (its value changed) regains its derivation
      const ci = s.draft.outputs.findIndex(o => o.changeIndex === CHANGE_INDEX);
      const change = t.getOutput(ci);
      expect(change.amount).toBe(BigInt(28_000 - CONTRIBUTION));
      const der = type === "p2tr" ? change.tapBip32Derivation![0]![1].der : change.bip32Derivation![0]![1];
      expect(der.path).toEqual([...account, 1, CHANGE_INDEX]);
      if (type === "p2sh-p2wpkh") expect(change.redeemScript).toBeDefined();
      const pay = t.getOutput(1 - ci);
      expect(pay.bip32Derivation).toBeUndefined();
      expect(pay.tapBip32Derivation).toBeUndefined();
      expect(RawPSBTV0.decode(b64ToBytes(rebuilt)).global.xpub![0]![1].fingerprint).toBe(MASTER.fingerprint);
    });
  }

  it("restores own UTXO data when the proposal has none", () => {
    const s = scenario("p2wpkh", { ownUtxo: false });
    expect(signRebuilt(s).n).toBe(1);
  });

  it("p2tr: an own input carrying a previous tx of non-standard version (added by the recipient) is rebuilt, not refused", () => {
    // Taproot coins are built without the previous tx, so its version is never checked at build
    const s = scenario("p2tr", { prevVersion: 4 });
    const withPrev = rawEdit(s.proposal, r => {
      r.inputs[0]!.nonWitnessUtxo = btc.RawTx.decode(hexToBytes(s.coins[0]!.prevTxHex!)) as unknown as typeof r.inputs[number]["nonWitnessUtxo"];
    });
    const t = fromB64(rebuildMetadata(withPrev, s.key, s.own, CHANGE_INDEX, s.prevTxHex));
    expect(t.sign(SIGNER)).toBe(1);
  });

  it("drops fields a recipient planted on own inputs and outputs", () => {
    const s = scenario("p2wpkh");
    const planted = rawEdit(s.proposal, r => {
      r.inputs[0]!.sighashType = btc.SigHash.NONE;
      r.outputs[0]!.bip32Derivation = [[Uint8Array.from(RMASTER.publicKey!), { fingerprint: MASTER.fingerprint, path: [1] }]];
    });
    const t = fromB64(rebuildMetadata(planted, s.key, s.own, CHANGE_INDEX, s.prevTxHex));
    expect(t.getInput(0).sighashType).toBeUndefined();
    const ci = s.draft.outputs.findIndex(o => o.changeIndex === CHANGE_INDEX);
    expect(t.getOutput(1 - ci).bip32Derivation).toBeUndefined();
  });

  it("refuses an own input whose UTXO does not pay this wallet", () => {
    const s = scenario("p2tr");
    const lied = rawEdit(s.proposal, r => { r.inputs[0]!.witnessUtxo = { script: s.rpay.script, amount: 1n }; });
    expect(() => rebuildMetadata(lied, s.key, s.own, CHANGE_INDEX, s.prevTxHex)).toThrow();
  });

  it("refuses an own taproot amount that differs from the wallet's coin (lowered or raised)", () => {
    const s = scenario("p2tr");
    const amount = (d: bigint) => rawEdit(s.proposal, r => { r.inputs[0]!.witnessUtxo = { ...r.inputs[0]!.witnessUtxo!, amount: r.inputs[0]!.witnessUtxo!.amount + d }; });
    expect(() => rebuildMetadata(amount(-1_000n), s.key, s.own, CHANGE_INDEX, s.prevTxHex)).toThrow(/amount/);
    expect(() => rebuildMetadata(amount(1_000n), s.key, s.own, CHANGE_INDEX, s.prevTxHex)).toThrow(/amount/);
    expect(() => rebuildMetadata(s.proposal, s.key, s.own.map(o => ({ ...o, value: o.value + 1 })), CHANGE_INDEX, s.prevTxHex)).toThrow(/amount/);
  });

  it("adds witnessUtxo to a legacy P2PKH recipient input only from nonWitnessUtxo, never as witnessUtxo", () => {
    const s = scenario("p2wpkh");
    const legacy = btc.p2pkh(RMASTER.derive("m/44'/1'/0'/0/0").publicKey!, NET);
    const lf = funding(legacy.address!, R_VALUE, 60);
    const swapped = rawEdit(s.proposal, r => {
      r.global.unsignedTx!.inputs[1]!.txid = hexToBytes(lf.txid);
      r.inputs[1] = {
        nonWitnessUtxo: btc.RawTx.decode(hexToBytes(lf.hex)) as unknown as typeof r.inputs[number]["nonWitnessUtxo"],
        finalScriptSig: new Uint8Array([0x51]),
      };
    });
    const t = fromB64(rebuildMetadata(swapped, s.key, s.own, CHANGE_INDEX, s.prevTxHex));
    expect(t.getInput(1).witnessUtxo).toBeUndefined();
    expect(t.getInput(1).nonWitnessUtxo).toBeDefined();
    const noData = rawEdit(swapped, r => { delete r.inputs[1]!.nonWitnessUtxo; r.inputs[1]!.witnessUtxo = { script: legacy.script, amount: BigInt(R_VALUE) }; });
    expect(() => rebuildMetadata(noData, s.key, s.own, CHANGE_INDEX, s.prevTxHex)).toThrow(/UTXO/);
  });

  it("refuses a proposal missing an own input or the change", () => {
    const s = scenario("p2wpkh");
    const extra: OwnInput = { outpoint: `${"ab".repeat(32)}:0`, chain: 0, index: 9, value: 1_000 };
    expect(() => rebuildMetadata(s.proposal, s.key, [...s.own, extra], CHANGE_INDEX, s.prevTxHex)).toThrow();
    expect(() => rebuildMetadata(s.proposal, s.key, s.own, CHANGE_INDEX + 1, s.prevTxHex)).toThrow();
  });

  it("derives the recipient's witnessUtxo from nonWitnessUtxo", () => {
    const s = scenario("p2wpkh");
    const only = rawEdit(s.proposal, r => {
      delete r.inputs[1]!.witnessUtxo;
      r.inputs[1]!.nonWitnessUtxo = btc.RawTx.decode(hexToBytes(s.rf.hex)) as unknown as typeof r.inputs[number]["nonWitnessUtxo"];
    });
    const t = fromB64(rebuildMetadata(only, s.key, s.own, CHANGE_INDEX, s.prevTxHex));
    const w = t.getInput(1).witnessUtxo!;
    expect(w.amount).toBe(BigInt(R_VALUE));
    expect(bytesToHex(w.script)).toBe(bytesToHex(s.rpay.script));
  });

  it("refuses a recipient input that is not finalized or has no UTXO data", () => {
    const s = scenario("p2wpkh", { recipientFinal: false });
    expect(() => rebuildMetadata(s.proposal, s.key, s.own, CHANGE_INDEX, s.prevTxHex)).toThrow(/finalized/);
    const s2 = scenario("p2wpkh");
    const bare = rawEdit(s2.proposal, r => { delete r.inputs[1]!.witnessUtxo; });
    expect(() => rebuildMetadata(bare, s2.key, s2.own, CHANGE_INDEX, s2.prevTxHex)).toThrow(/UTXO/);
  });
});

describe("verifyRecipientInputs", () => {
  const flip = (b64: string, byte: number) => rawEdit(b64, r => {
    const w = r.inputs[1]!.finalScriptWitness!;
    const sig = Uint8Array.from(w[0]!);
    sig[byte]! ^= 1;
    r.inputs[1]!.finalScriptWitness = [sig, ...w.slice(1).map(x => Uint8Array.from(x))];
  });

  it("P2WPKH: a valid signature passes, a tampered one fails", () => {
    const s = scenario("p2wpkh");
    expect(verifyRecipientInputs(s.proposal, s.ownSet)).toEqual([{ index: 1, result: "valid" }]);
    expect(verifyRecipientInputs(flip(s.proposal, 10), s.ownSet)).toEqual([{ index: 1, result: "invalid" }]);
  });

  it("P2TR key path: SIGHASH_DEFAULT and explicit ALL pass, a tampered one fails", () => {
    const s = scenario("p2tr", { rType: "p2tr", nOwn: 2 });
    expect(fromB64(s.proposal).getInput(1).finalScriptWitness![0]!.length).toBe(64);
    expect(verifyRecipientInputs(s.proposal, s.ownSet)).toEqual([{ index: 1, result: "valid" }]);
    expect(verifyRecipientInputs(flip(s.proposal, 5), s.ownSet)).toEqual([{ index: 1, result: "invalid" }]);
    const all = scenario("p2wpkh", { rType: "p2tr", rSighash: btc.SigHash.ALL });
    expect(fromB64(all.proposal).getInput(1).finalScriptWitness![0]!.length).toBe(65);
    expect(verifyRecipientInputs(all.proposal, all.ownSet)).toEqual([{ index: 1, result: "valid" }]);
  });

  it("a signature over another transaction fails (output changed after signing)", () => {
    const s = scenario("p2wpkh", { rType: "p2tr" });
    const moved = rawEdit(s.proposal, r => { r.global.unsignedTx!.outputs[0]!.amount -= 1n; });
    expect(verifyRecipientInputs(moved, s.ownSet)).toEqual([{ index: 1, result: "invalid" }]);
  });
});

describe("checkSign2", () => {
  it("accepts the signed proposal and returns the final tx with both parties' signatures", () => {
    for (const type of ["p2wpkh", "p2tr", "p2sh-p2wpkh"] as const) {
      const s = scenario(type, { nOwn: 2 });
      const { rebuilt, b64 } = signRebuilt(s);
      const res = checkSign2(rebuilt, b64, s.ownSet, "testnet4");
      expect(res.ok).toBe(true);
      if (!res.ok) continue;
      const tx = btc.Transaction.fromRaw(hexToBytes(res.finalTxHex), RAW_OPTS);
      expect(tx.inputsLength).toBe(3);
      for (let i = 0; i < 3; i++) expect(tx.getInput(i).finalScriptWitness!.length).toBeGreaterThan(0);
      // the final tx is the proposal plus signatures
      const final = fromB64(rawToFinalizedPsbt(rebuilt, res.finalTxHex));
      expect(final.isFinal).toBe(true);
    }
  });

  it("accepts a PSBT in hex and a raw tx return", () => {
    const s = scenario("p2wpkh");
    const { rebuilt, signed } = signRebuilt(s);
    expect(checkSign2(rebuilt, bytesToHex(signed.toPSBT()), s.ownSet, "testnet4").ok).toBe(true);
    signed.finalizeIdx(0); // the recipient's input is final already
    const raw = bytesToHex(signed.extract());
    expect(checkSign2(rebuilt, raw, s.ownSet, "testnet4")).toEqual({ ok: true, finalTxHex: raw });
  });

  it("accepts a signer that dropped the recipient's finals (re-inserted from the proposal)", () => {
    const s = scenario("p2tr", { rType: "p2tr" });
    const { rebuilt, b64 } = signRebuilt(s);
    const dropped = rawEdit(b64, r => { delete r.inputs[1]!.finalScriptWitness; delete r.inputs[1]!.witnessUtxo; });
    const full = checkSign2(rebuilt, b64, s.ownSet, "testnet4");
    expect(full.ok).toBe(true);
    expect(checkSign2(rebuilt, dropped, s.ownSet, "testnet4")).toEqual(full);
  });

  it("ignores altered recipient finals in the returned copy: the proposal's win", () => {
    const s = scenario("p2wpkh");
    const { rebuilt, b64 } = signRebuilt(s);
    const full = checkSign2(rebuilt, b64, s.ownSet, "testnet4");
    expect(full.ok).toBe(true);
    const altered = rawEdit(b64, r => {
      const w = r.inputs[1]!.finalScriptWitness!.map(x => Uint8Array.from(x));
      w[0]![10]! ^= 1;
      r.inputs[1]!.finalScriptWitness = w;
    });
    expect(checkSign2(rebuilt, altered, s.ownSet, "testnet4")).toEqual(full);
  });

  it("refuses an own input with an extra witness element", () => {
    const s = scenario("p2wpkh");
    const { rebuilt, signed } = signRebuilt(s);
    signed.finalizeIdx(0);
    const extra = rawEdit(toBase64(signed.toPSBT()), r => {
      r.inputs[0]!.finalScriptWitness = [...r.inputs[0]!.finalScriptWitness!.map(x => Uint8Array.from(x)), new Uint8Array([1])];
    });
    expect(checkSign2(rebuilt, extra, s.ownSet, "testnet4")).toEqual({ ok: false, diffs: ["unsigned-own-input"] });
  });

  it("refuses when the proposal lacks a prevout, whatever the returned copy carries", () => {
    const s = scenario("p2wpkh");
    const { rebuilt, b64 } = signRebuilt(s);
    const bare = rawEdit(rebuilt, r => { delete r.inputs[0]!.witnessUtxo; delete r.inputs[0]!.nonWitnessUtxo; });
    expect(checkSign2(bare, b64, s.ownSet, "testnet4")).toEqual({ ok: false, diffs: ["inputs"] });
  });

  it("refuses a tampered output, an extra input, reordered own inputs, other locktime/version/sequence", () => {
    const s = scenario("p2wpkh", { nOwn: 2 });
    const { rebuilt, b64 } = signRebuilt(s);
    const diffs = (fn: (r: Raw) => void) => {
      const res = checkSign2(rebuilt, rawEdit(b64, fn), s.ownSet, "testnet4");
      return res.ok ? [] : res.diffs;
    };
    expect(diffs(r => { r.global.unsignedTx!.outputs[0]!.amount += 1n; })).toEqual(["outputs"]);
    expect(diffs(r => { r.global.unsignedTx!.outputs[0]!.script = hexToBytes(PAY_SCRIPT.replace(/.$/, "0")); })).toContain("outputs");
    expect(diffs(r => {
      r.global.unsignedTx!.inputs.push({ txid: new Uint8Array(32).fill(3), index: 0, sequence: RBF_SEQUENCE, finalScriptSig: new Uint8Array() });
      r.inputs.push({});
    })).toContain("inputs");
    expect(diffs(r => {
      const ins = r.global.unsignedTx!.inputs;
      [ins[0], ins[2]] = [ins[2]!, ins[0]!];
      [r.inputs[0], r.inputs[2]] = [r.inputs[2]!, r.inputs[0]!];
    })).toEqual(["inputs"]);
    expect(diffs(r => { r.global.unsignedTx!.lockTime += 1; })).toEqual(["locktime"]);
    expect(diffs(r => { r.global.unsignedTx!.version = 1; })).toEqual(["version"]);
    expect(diffs(r => { r.global.unsignedTx!.inputs[0]!.sequence = 0xffffffff; })).toEqual(["sequence"]);
    expect(checkSign2(rebuilt, "not a tx", s.ownSet, "testnet4")).toEqual({ ok: false, diffs: ["not-tx"] });
  });

  it("refuses an unsigned or half-signed own input, and a non-ALL own signature", () => {
    const s = scenario("p2wpkh", { nOwn: 2 });
    const rebuilt = rebuildMetadata(s.proposal, s.key, s.own, CHANGE_INDEX, s.prevTxHex);
    expect(checkSign2(rebuilt, rebuilt, s.ownSet, "testnet4")).toEqual({ ok: false, diffs: ["unsigned-own-input"] });
    const half = rawEdit(signRebuilt(s).b64, r => { delete r.inputs[2]!.partialSig; });
    expect(checkSign2(rebuilt, half, s.ownSet, "testnet4")).toEqual({ ok: false, diffs: ["unsigned-own-input"] });

    const none = fromB64(rebuilt);
    for (const i of [0, 2]) none.updateInput(i, { sighashType: btc.SigHash.NONE });
    expect(none.sign(SIGNER, [btc.SigHash.NONE])).toBe(2);
    expect(checkSign2(rebuilt, toBase64(none.toPSBT()), s.ownSet, "testnet4")).toEqual({ ok: false, diffs: ["unsigned-own-input"] });
  });

  it("refuses an own signature that does not verify", () => {
    const s = scenario("p2tr");
    const { rebuilt, b64 } = signRebuilt(s);
    const bad = rawEdit(b64, r => { const sig = Uint8Array.from(r.inputs[0]!.tapKeySig!); sig[3]! ^= 1; r.inputs[0]!.tapKeySig = sig; });
    expect(checkSign2(rebuilt, bad, s.ownSet, "testnet4")).toEqual({ ok: false, diffs: ["unsigned-own-input"] });
  });
});

describe("claimFromSession", () => {
  it("original inputs and the original change are the sender's, the rest the recipient's", () => {
    const s = scenario("p2wpkh", { nOwn: 2 });
    const ci = s.draft.outputs.findIndex(o => o.changeIndex === CHANGE_INDEX);
    const claim = claimFromSession(s.originalHex, s.proposal, PAY_SCRIPT);
    expect(claim.inputs).toEqual(["s", "r", "s"]);
    expect(claim.outputs[ci]).toBe("s");
    expect(claim.outputs[1 - ci]).toBe("r");
  });
});

describe("originalFeeRate", () => {
  it("is the signed Original's fee over its weight, floored to whole sat/kwu (the engine's unit)", () => {
    for (const type of ["p2wpkh", "p2tr"] as const) {
      const s = scenario(type);
      const tx = btc.Transaction.fromRaw(hexToBytes(s.originalHex), RAW_OPTS);
      const rate = originalFeeRate(stripForPayjoin(s.originalB64));
      // fee 2,000 sats (scenario); what the engine sends: round(rate * 250) sat/kwu
      expect(Math.round(rate * 250)).toBe(Math.floor((2_000 * 1000) / tx.weight));
      expect(rate).toBeLessThanOrEqual((2_000 * 4) / tx.weight);
    }
  });
});

describe("feeContribution", () => {
  const CHANGE = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx"; // P2WPKH: dust 294
  it("is 0 without change", () => {
    expect(feeContribution(null, null, 10, "p2wpkh")).toBe(0);
    expect(feeContribution(null, CHANGE, 10, "p2wpkh")).toBe(0);
  });
  it("is the recommended amount for the recipient's input type, floored", () => {
    expect(feeContribution(10_000, CHANGE, 2.5, "p2wpkh")).toBe(170);
    expect(feeContribution(10_000, CHANGE, 1.1, "p2wpkh")).toBe(74);
    expect(feeContribution(10_000, CHANGE, 1, "p2sh-p2wpkh")).toBe(91);
    expect(feeContribution(10_000, CHANGE, 1, "p2tr")).toBe(58);
  });
  it("never takes the change below dust", () => {
    expect(feeContribution(400, CHANGE, 10, "p2wpkh")).toBe(106);
    expect(feeContribution(294, CHANGE, 10, "p2wpkh")).toBe(0);
    expect(feeContribution(200, CHANGE, 10, "p2wpkh")).toBe(0);
  });
});
