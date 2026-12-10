import { describe, it, expect } from "vitest";
import * as btc from "@scure/btc-signer";
import { RawPSBTV0 } from "@scure/btc-signer/psbt.js";
import { HDKey } from "@scure/bip32";
import { bytesToHex } from "@/lib/bitcoin/hex";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import { psbtToLocalTx } from "@/lib/input/local-tx";
import {
  antiSnipingLockTime, buildPsbt, changeAddress, dustLimit, freshCoins, matchSigned, nextChangeIndex, parsePath,
  PsbtBuildError, RBF_SEQUENCE, StaleCoinsError, toBase64, walletKey, type DraftCoin, type WalletKey,
} from "../psbt-builder";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import { adviseCoinSelection, type CoinSelectionInput } from "@/lib/analysis/coin-selection";
import { getAddressType } from "@/lib/bitcoin/address-type";

// Test-only master key: the private side exists here to play the hardware signer.
const MASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(7));
const FP = MASTER.fingerprint.toString(16).padStart(8, "0");
const PURPOSE: Record<ScriptType, number> = { p2pkh: 44, "p2sh-p2wpkh": 49, p2wpkh: 84, p2tr: 86 };
const WRAP: Record<ScriptType, (k: string) => string> = {
  p2pkh: k => `pkh(${k}/<0;1>/*)`, "p2sh-p2wpkh": k => `sh(wpkh(${k}/<0;1>/*))`, p2wpkh: k => `wpkh(${k}/<0;1>/*)`, p2tr: k => `tr(${k}/<0;1>/*)`,
};
const NET = btc.TEST_NETWORK;

function wallet(type: ScriptType, withOrigin = true) {
  const path = `m/${PURPOSE[type]}'/1'/0'`;
  const account = MASTER.derive(path);
  // tpub version bytes (the script type comes from the descriptor wrapper)
  const tpub = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: account.publicKey!, chainCode: account.chainCode!, depth: 3, index: account.index, parentFingerprint: account.parentFingerprint }).publicExtendedKey;
  const origin = withOrigin ? `[${FP}/${PURPOSE[type]}h/1h/0h]` : "";
  return { key: walletKey(WRAP[type](`${origin}${tpub}`), type), account, tpub };
}

/** A funding transaction paying `value` to `address`, so the prev tx is real and hashes to its txid. */
function funding(address: string, value: number, salt: number) {
  const tx = new btc.Transaction({ allowUnknownInputs: true });
  tx.addOutputAddress(address, BigInt(value), NET);
  tx.addInput({ txid: new Uint8Array(32).fill(salt), index: 0, finalScriptSig: new Uint8Array([0x51]) });
  const raw = tx.toBytes(true, false);
  return { txid: btc.Transaction.fromRaw(raw, { allowUnknownInputs: true }).id, hex: bytesToHex(raw) };
}

function coin(key: WalletKey, chain: 0 | 1, index: number, value: number, salt: number): DraftCoin {
  const address = changeOrReceive(key, chain, index);
  const f = funding(address, value, salt);
  return { txid: f.txid, vout: 0, value, address, chain, index, prevTxHex: f.hex };
}
const changeOrReceive = (key: WalletKey, chain: 0 | 1, index: number) => {
  const pub = key.hdKey.deriveChild(chain).deriveChild(index).publicKey!;
  switch (key.scriptType) {
    case "p2wpkh": return btc.p2wpkh(pub, NET).address!;
    case "p2pkh": return btc.p2pkh(pub, NET).address!;
    case "p2sh-p2wpkh": return btc.p2sh(btc.p2wpkh(pub, NET), NET).address!;
    case "p2tr": return btc.p2tr(pub.subarray(1), undefined, NET).address!;
  }
};

const RECIPIENT = "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx";
const fixed = () => 0;

describe("psbt-builder", () => {
  for (const type of ["p2wpkh", "p2tr", "p2sh-p2wpkh", "p2pkh"] as const) {
    it(`${type}: builds a PSBT a signer can sign, and the signed copy matches`, () => {
      const { key } = wallet(type);
      const coins = [coin(key, 0, 0, 60_000, 1), coin(key, 1, 2, 50_000, 2)];
      const { psbt, draft } = buildPsbt({ key, coins, recipient: RECIPIENT, amount: 80_000, change: { value: 28_000, index: 3 }, fee: 2_000, lockTime: 200_000, random: fixed });

      const tx = btc.Transaction.fromPSBT(psbt);
      expect(tx.fee).toBe(2_000n);
      expect(tx.lockTime).toBe(200_000);
      expect(tx.version).toBe(2);
      for (let i = 0; i < tx.inputsLength; i++) {
        const inp = tx.getInput(i);
        expect(inp.sequence).toBe(RBF_SEQUENCE);
        const der = type === "p2tr" ? inp.tapBip32Derivation![0]![1].der : inp.bip32Derivation![0]![1];
        expect(der.fingerprint).toBe(MASTER.fingerprint);
        expect(der.path.slice(0, 3)).toEqual(parsePath(`m/${PURPOSE[type]}'/1'/0'`));
        if (type === "p2tr") expect(inp.nonWitnessUtxo).toBeUndefined();
        else expect(inp.nonWitnessUtxo).toBeDefined();
      }
      // The change output carries its derivation, so the signer shows it as the user's own.
      const changeIdx = draft.outputs.findIndex(o => o.changeIndex === 3);
      const out = tx.getOutput(changeIdx);
      const outDer = type === "p2tr" ? out.tapBip32Derivation![0]![1].der : out.bip32Derivation![0]![1];
      expect(outDer.path.slice(-2)).toEqual([1, 3]);
      expect(draft.outputs[changeIdx]!.address).toBe(changeAddress(key, 3));

      // Sign with the master key (as a hardware signer would), finalize, and check.
      const signed = btc.Transaction.fromPSBT(psbt);
      expect(signed.sign(MASTER as unknown as Parameters<btc.Transaction["sign"]>[0])).toBe(2);
      const b64 = toBase64(signed.toPSBT());
      expect(matchSigned(draft, b64, "testnet")).toEqual([]);
      expect(psbtToLocalTx(b64, "testnet4").status).toBe("signed");
      signed.finalize();
      expect(matchSigned(draft, bytesToHex(signed.extract()), "testnet")).toEqual([]);
    });
  }

  it("writes the account xpub in PSBT_GLOBAL_XPUB", () => {
    const { key, account } = wallet("p2wpkh");
    const { psbt } = buildPsbt({ key, coins: [coin(key, 0, 0, 10_000, 3)], recipient: RECIPIENT, amount: 9_000, change: null, fee: 1_000, lockTime: 1, random: fixed });
    const raw = RawPSBTV0.decode(psbt);
    const [x, origin] = raw.global.xpub![0]!;
    expect(bytesToHex(x.publicKey)).toBe(bytesToHex(account.publicKey!));
    expect(origin.fingerprint).toBe(MASTER.fingerprint);
  });

  it("refuses a bare xpub without a fingerprint, and accepts one typed in", () => {
    const { key } = wallet("p2wpkh", false);
    expect(key.fingerprint).toBeNull();
    const req = { key, coins: [coin(key, 0, 0, 10_000, 4)], recipient: RECIPIENT, amount: 9_000, change: null, fee: 1_000, lockTime: 1, random: fixed };
    expect(() => buildPsbt(req)).toThrow(PsbtBuildError);
    const { psbt } = buildPsbt({ ...req, fingerprint: FP.toUpperCase() });
    const signed = btc.Transaction.fromPSBT(psbt);
    expect(signed.sign(MASTER as unknown as Parameters<btc.Transaction["sign"]>[0])).toBe(1);
  });

  it("refuses a previous transaction that does not hash to the txid or pay the coin", () => {
    const { key } = wallet("p2wpkh");
    const good = coin(key, 0, 0, 10_000, 5);
    const other = coin(key, 0, 0, 10_000, 6);
    const base = { key, recipient: RECIPIENT, amount: 9_000, change: null, fee: 1_000, lockTime: 1, random: fixed };
    expect(() => buildPsbt({ ...base, coins: [{ ...good, prevTxHex: other.prevTxHex }] })).toThrow(/prev-tx/);
    expect(() => buildPsbt({ ...base, coins: [{ ...good, value: 10_001 }], fee: 1_001 })).toThrow(/prev-tx/);
  });

  it("refuses a coin whose address the xpub does not derive", () => {
    const { key } = wallet("p2wpkh");
    const c = coin(key, 0, 0, 10_000, 7);
    expect(() => buildPsbt({ key, coins: [{ ...c, index: 1 }], recipient: RECIPIENT, amount: 9_000, change: null, fee: 1_000, lockTime: 1 })).toThrow(/address-mismatch/);
  });

  it("refuses when amounts do not add up to the reviewed fee, a dust payment, or a bad recipient", () => {
    const { key } = wallet("p2wpkh");
    const c = coin(key, 0, 0, 10_000, 8);
    const base = { key, coins: [c], change: null, lockTime: 1 };
    expect(() => buildPsbt({ ...base, recipient: RECIPIENT, amount: 9_000, fee: 999 })).toThrow(/fee-mismatch/);
    expect(() => buildPsbt({ ...base, recipient: RECIPIENT, amount: 100, fee: 9_900 })).toThrow(/dust/);
    expect(() => buildPsbt({ ...base, recipient: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", amount: 9_000, fee: 1_000 })).toThrow(/recipient/);
  });

  it("flags a signed copy that differs from the draft", () => {
    const { key } = wallet("p2wpkh");
    const coins = [coin(key, 0, 0, 60_000, 9)];
    const { psbt, draft } = buildPsbt({ key, coins, recipient: RECIPIENT, amount: 30_000, change: { value: 29_000, index: 0 }, fee: 1_000, lockTime: 5, random: fixed });

    // An output redirected (same count, other address)
    const tampered = new btc.Transaction({ version: 2, lockTime: 5 });
    const orig = btc.Transaction.fromPSBT(psbt);
    tampered.addInput({ ...orig.getInput(0) });
    for (let i = 0; i < orig.outputsLength; i++) {
      const o = orig.getOutput(i);
      tampered.addOutput(draft.outputs[i]!.changeIndex !== undefined ? { script: btc.OutScript.encode(btc.Address(NET).decode(RECIPIENT)), amount: o.amount! } : { script: o.script!, amount: o.amount! });
    }
    expect(matchSigned(draft, toBase64(tampered.toPSBT()), "testnet")).toEqual([expect.objectContaining({ kind: "output" })]);

    const lower = new btc.Transaction({ version: 2, lockTime: 6 });
    lower.addInput({ ...orig.getInput(0) });
    for (let i = 0; i < orig.outputsLength; i++) lower.addOutput({ ...orig.getOutput(i) });
    expect(matchSigned(draft, toBase64(lower.toPSBT()), "testnet").map(m => m.kind)).toEqual(["locktime"]);

    expect(matchSigned(draft, "not a psbt", "testnet")).toEqual([{ kind: "not-psbt" }]);
  });

  it("an uppercase bech32 recipient still matches its signed copy", () => {
    const { key } = wallet("p2wpkh");
    const { psbt, draft } = buildPsbt({ key, coins: [coin(key, 0, 0, 10_000, 11)], recipient: RECIPIENT.toUpperCase(), amount: 9_000, change: null, fee: 1_000, lockTime: 1, random: fixed });
    expect(draft.outputs[0]!.address).toBe(RECIPIENT);
    const signed = btc.Transaction.fromPSBT(psbt);
    signed.sign(MASTER as unknown as Parameters<btc.Transaction["sign"]>[0]);
    expect(matchSigned(draft, toBase64(signed.toPSBT()), "testnet")).toEqual([]);
  });

  it("uses the P2WSH dust limit for long bech32 v0 addresses", () => {
    expect(dustLimit("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4")).toBe(294);
    expect(dustLimit("bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3")).toBe(330);
  });

  it("next change index skips used and reserved addresses", () => {
    const info = (index: number, isChange: boolean, txs: number) => ({
      derived: { path: `${isChange ? 1 : 0}/${index}`, address: `a${index}${isChange}`, isChange, index },
      addressData: { chain_stats: { tx_count: txs }, mempool_stats: { tx_count: 0 } }, txs: [], utxos: [],
    }) as unknown as WalletAddressInfo;
    const infos = [info(0, true, 2), info(1, true, 0), info(4, true, 1), info(9, false, 3)];
    expect(nextChangeIndex(infos)).toBe(5);
    expect(nextChangeIndex(infos, [7])).toBe(8);
    expect(nextChangeIndex([])).toBe(0);
    // Reservations past the gap (20 after the last used, index 4) are ignored
    expect(nextChangeIndex(infos, [23])).toBe(24);
    expect(nextChangeIndex(infos, [24, 30])).toBe(5);
  });

  it("anti-fee-sniping locktime is the tip, sometimes a little lower", () => {
    expect(antiSnipingLockTime(900_000, n => (n === 10 ? 1 : 0))).toBe(900_000);
    expect(antiSnipingLockTime(900_000, n => (n === 10 ? 0 : 42))).toBe(899_958);
  });

  it("parses derivation paths", () => {
    expect(parsePath("m/84'/0'/0'")).toEqual([0x80000054, 0x80000000, 0x80000000]);
    expect(parsePath("m/84h/1h/2h")).toEqual([0x80000054, 0x80000001, 0x80000002]);
    expect(parsePath("m")).toEqual([]);
    expect(parsePath("m/84'/x")).toBeNull();
  });

  it("fresh coins: refuses a spent coin, fetches previous transactions", async () => {
    const { key } = wallet("p2wpkh");
    const c = coin(key, 0, 0, 10_000, 10);
    const { prevTxHex, ...bare } = c;
    const reader = { getAddressUtxos: async () => [{ txid: c.txid, vout: 0, value: 10_000 }], getTxHex: async () => prevTxHex! };
    expect((await freshCoins(reader, [bare], "p2wpkh"))[0]!.prevTxHex).toBe(prevTxHex);
    await expect(freshCoins({ ...reader, getAddressUtxos: async () => [] }, [bare], "p2wpkh")).rejects.toBeInstanceOf(StaleCoinsError);
  });
});

describe("advisor fee estimate vs the signed transaction", () => {
  // Recipients of every output type (a key of the test master, any one will do).
  const pub = MASTER.derive("m/0'/0").publicKey!;
  const RECIPIENTS = {
    p2wpkh: btc.p2wpkh(pub, NET).address!,
    p2tr: btc.p2tr(pub.subarray(1), undefined, NET).address!,
    p2sh: btc.p2sh(btc.p2wpkh(pub, NET), NET).address!,
    p2pkh: btc.p2pkh(pub, NET).address!,
    p2wsh: btc.p2wsh(btc.p2pk(pub), NET).address!,
  };

  it("never underpays: the fee covers the signed vsize x rate (1 sat/vB and 0.5, honoured), change or not", () => {
    for (const type of ["p2wpkh", "p2tr", "p2sh-p2wpkh"] as const) {
      const { key } = wallet(type);
      for (const n of [1, 2, 3]) {
        const draftCoins = Array.from({ length: n }, (_, i) => coin(key, 0, i, 40_000, 30 + i));
        const inputs: CoinSelectionInput[] = draftCoins.map(c => ({ utxo: { txid: c.txid, vout: c.vout, value: c.value, status: { confirmed: true } }, address: c.address }));
        // Two amounts per set: one leaving change, one taking all coins with no change.
        for (const [amount, rate] of [[n * 40_000 - 20_000, 1], [n * 40_000 - 400, 1], [n * 40_000 - 20_000, 0.5]] as const) {
          const advice = adviseCoinSelection(inputs, amount, rate, 0, { recipientType: "p2wpkh" });
          if (advice.kind !== "plans") throw new Error(advice.kind);
          const plan = advice.plans.find(p => p.selected.length === n)!;
          const { psbt } = buildPsbt({ key, coins: draftCoins, recipient: RECIPIENTS.p2wpkh, amount, change: plan.change > 0 ? { value: plan.change, index: 0 } : null, fee: plan.fee, lockTime: 1, random: fixed });
          const signed = btc.Transaction.fromPSBT(psbt);
          signed.sign(MASTER as unknown as Parameters<btc.Transaction["sign"]>[0]);
          signed.finalize();
          expect(plan.fee, `${type} ${n} inputs, ${amount} at ${rate}`).toBeGreaterThanOrEqual(Math.ceil(signed.vsize * rate));
          if (rate < 1) expect(plan.fee).toBeLessThan(signed.vsize); // honoured, not raised to 1
        }
      }
    }
  }, 30_000); // signs 27 transactions: slow on a loaded machine

  for (const type of ["p2tr", "p2wpkh", "p2sh-p2wpkh", "p2pkh"] as const) {
    for (const [rtype, recipient] of Object.entries(RECIPIENTS)) {
      it(`${type} wallet paying ${rtype}: the plan's fee at 1 sat/vB is the signed vsize, never under, within 1 vB`, () => {
        const { key } = wallet(type);
        // Neither coin pays alone: a 2-input plan with change.
        const draftCoins = [coin(key, 0, 0, 60_000, 21), coin(key, 0, 1, 50_000, 22)];
        const inputs: CoinSelectionInput[] = draftCoins.map(c => ({ utxo: { txid: c.txid, vout: c.vout, value: c.value, status: { confirmed: true } }, address: c.address }));
        const advice = adviseCoinSelection(inputs, 80_000, 1, 0, { recipientType: getAddressType(recipient) });
        if (advice.kind !== "plans") throw new Error(advice.kind);
        const plan = advice.plans.find(p => p.change > 0)!;
        const coins = draftCoins.filter(c => plan.selected.some(s => s.utxo.txid === c.txid));
        const { psbt } = buildPsbt({ key, coins, recipient, amount: 80_000, change: { value: plan.change, index: 0 }, fee: plan.fee, lockTime: 1, random: fixed });
        const signed = btc.Transaction.fromPSBT(psbt);
        signed.sign(MASTER as unknown as Parameters<btc.Transaction["sign"]>[0]);
        signed.finalize();
        const over = plan.fee - signed.vsize;
        // Never under the signed size (1 sat/vB: the minimum relay fee), at most 1 vB over for segwit
        // (P2TR inputs, 57.5 vB, are sized 58); legacy inputs assume the largest signature.
        expect(over).toBeGreaterThanOrEqual(0);
        expect(over).toBeLessThanOrEqual(type === "p2pkh" ? coins.length + 1 : 1);
      });
    }
  }
});
