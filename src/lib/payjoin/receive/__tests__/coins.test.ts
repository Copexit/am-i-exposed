import { describe, it, expect } from "vitest";
import { HDKey } from "@scure/bip32";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { MempoolUtxo } from "@/lib/api/types";
import { bytesToHex } from "@/lib/bitcoin/hex";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import { walletKey, walletPayment } from "@/lib/wallet/psbt-builder";
import { lockedOutpoints } from "../../plans";
import type { PayjoinLock, ReceiveLock } from "../../store";
import { feeCeiling, majorityType, pickCandidates } from "../coins";
import type { InputScriptType, OriginalInfo } from "../types";

const account = HDKey.fromMasterSeed(new Uint8Array(32).fill(3)).derive("m/84'/1'/0'");
const TPUB = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: account.publicKey!, chainCode: account.chainCode! }).publicExtendedKey;
const KEY = walletKey(`wpkh(${TPUB}/<0;1>/*)`, "p2wpkh");
const T = (n: number) => String(n).padStart(64, "c");
const op = (n: number) => `${T(n)}:0`;

const utxo = (n: number, value: number, confirmed = true): MempoolUtxo => ({ txid: T(n), vout: 0, value, status: { confirmed } } as MempoolUtxo);
/** One address per coin, the i-th coin at external index i. */
const infoFor = (u: MempoolUtxo, n: number) => ({
  derived: { path: `0/${n}`, address: walletPayment(KEY, 0, n).pay.address!, isChange: false, index: n },
  addressData: null, txs: [], utxos: [u],
}) as unknown as WalletAddressInfo;

function pick(utxos: MempoolUtxo[], over: Partial<Parameters<typeof pickCandidates>[0]> = {}) {
  return pickCandidates({
    utxos, walletType: "p2wpkh", senderType: "p2wpkh", frozen: new Set(), locked: new Set(), originalOutpoints: new Set(),
    payment: 50_000, maxFeeRate: 10, key: KEY, infos: utxos.map(infoFor), ...over,
  });
}

const orig = (types: InputScriptType[]) => ({ inputs: types.map((scriptType, i) => ({ outpoint: op(i), scriptHex: "", value: 1, scriptType })) }) as unknown as OriginalInfo;

describe("majorityType", () => {
  it("is the most common sender type, null on a tie or a type a receiving wallet cannot have", () => {
    expect(majorityType(orig(["p2wpkh", "p2wpkh", "p2tr"]))).toBe("p2wpkh");
    expect(majorityType(orig(["p2wpkh", "p2tr"]))).toBeNull();
    expect(majorityType(orig(["p2sh-p2wpkh"]))).toBe("p2sh-p2wpkh");
    expect(majorityType(orig(["p2pkh", "p2pkh", "p2wpkh"]))).toBeNull();
    expect(majorityType(orig([]))).toBeNull();
  });
});

describe("feeCeiling", () => {
  it("is min(50, max(1, fastest)), 50 when unknown", () => {
    expect(feeCeiling(20)).toBe(20);
    expect(feeCeiling(80)).toBe(50);
    expect(feeCeiling(null)).toBe(50);
    expect(feeCeiling(0.5)).toBe(1);
  });
});

describe("pickCandidates", () => {
  it("builds the candidate from the wallet's own derivation", () => {
    const [c] = pick([utxo(1, 60_000)]);
    expect(c).toEqual({ outpoint: op(1), value: 60_000, kind: "p2wpkh", scriptHex: bytesToHex(walletPayment(KEY, 0, 0).pay.script) });
  });

  it("carries the redeem script of a nested P2WPKH coin", () => {
    const nested = walletKey(`sh(wpkh(${TPUB}/<0;1>/*))`, "p2sh-p2wpkh");
    const u = utxo(1, 60_000);
    const info = { derived: { path: "1/4", address: walletPayment(nested, 1, 4).pay.address!, isChange: true, index: 4 }, addressData: null, txs: [], utxos: [u] } as unknown as WalletAddressInfo;
    const [c] = pick([u], { key: nested, walletType: "p2sh-p2wpkh", senderType: "p2sh-p2wpkh", infos: [info] });
    const pay = walletPayment(nested, 1, 4).pay as { script: Uint8Array; redeemScript?: Uint8Array };
    expect(c).toMatchObject({ kind: "p2sh-p2wpkh", scriptHex: bytesToHex(pay.script), redeemScriptHex: bytesToHex(pay.redeemScript!) });
  });

  it("excludes frozen, locked by a send or a receive session, unconfirmed, in the Original, and dust plus fee", () => {
    const send = { lock: { state: "waiting", outpoints: [op(2)] } as PayjoinLock };
    const recv = { lock: { state: "sign", reservedOutpoint: op(3) } as ReceiveLock };
    const ended = { lock: { state: "ended", reservedOutpoint: op(8) } as ReceiveLock };
    const locked = lockedOutpoints([send], [recv, ended]);
    expect([...locked].sort()).toEqual([op(2), op(3)]);
    // dust 294 + 68 vB * 10 sat/vB = 974: 974 is excluded, 975 is not
    const utxos = [utxo(1, 60_000), utxo(2, 60_000), utxo(3, 60_000), utxo(4, 60_000, false), utxo(5, 60_000), utxo(6, 974), utxo(7, 975), utxo(8, 60_000)];
    const got = pick(utxos, { frozen: new Set([op(1)]), locked, originalOutpoints: new Set([op(5)]) }).map(c => c.outpoint);
    expect(got).toEqual([op(8), op(7)]);
  });

  it("offers nothing when the sender's type differs from the wallet's", () => {
    expect(pick([utxo(1, 60_000)], { senderType: "p2tr" })).toEqual([]);
    expect(pick([utxo(1, 60_000)], { walletType: "p2tr" as ScriptType, senderType: "p2tr" })).toEqual([]);
  });

  it("skips a coin no scanned wallet address holds", () => {
    expect(pick([utxo(1, 60_000)], { infos: [] })).toEqual([]);
  });

  it("sorts by closeness to the payment and passes at most 10", () => {
    const values = [10_000, 49_000, 52_000, 200_000, 45_000, 50_500, 90_000, 30_000, 70_000, 60_000, 51_000, 1_000_000];
    const utxos = values.map((v, i) => utxo(i + 10, v));
    const got = pick(utxos).map(c => c.value);
    expect(got).toEqual([50_500, 49_000, 51_000, 52_000, 45_000, 60_000, 30_000, 70_000, 10_000, 90_000]);
  });
});
