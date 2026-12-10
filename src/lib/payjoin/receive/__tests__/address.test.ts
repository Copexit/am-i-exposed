import { describe, it, expect } from "vitest";
import { HDKey } from "@scure/bip32";
import * as btc from "@scure/btc-signer";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import { walletKey, walletPayment } from "@/lib/wallet/psbt-builder";
import {
  GAP_WARN, MAX_OPEN_RECEIVE, nextReceiveAddress, receiveAddressOnNetwork, scanGapFor, unusedGivenRun,
} from "../address";

const account = HDKey.fromMasterSeed(new Uint8Array(32).fill(3)).derive("m/84'/1'/0'");
const TPUB = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: account.publicKey!, chainCode: account.chainCode! }).publicExtendedKey;
const KEY = walletKey(`wpkh(${TPUB}/<0;1>/*)`, "p2wpkh");
const addr = (index: number, chain: 0 | 1 = 0) => walletPayment(KEY, chain, index).pay.address!;

const info = (index: number, used: boolean, chain: 0 | 1 = 0) => ({
  derived: { path: `${chain}/${index}`, address: addr(index, chain), isChange: chain === 1, index },
  addressData: { chain_stats: { tx_count: used ? 1 : 0 }, mempool_stats: { tx_count: 0 } }, txs: [], utxos: [],
}) as unknown as WalletAddressInfo;

describe("receive address choice", () => {
  it("skips used and given-out addresses", () => {
    const infos = [info(0, true), info(1, true), info(2, true), info(3, false), info(4, false), info(5, false)];
    expect(nextReceiveAddress(KEY, infos, new Set([addr(3)]))).toEqual({ address: addr(4), index: 4 });
  });

  it("still skips a given-out address whose session ended (the given set never shrinks)", () => {
    // givenOut lists every address ever handed to a session, ended or not
    const infos = [info(0, true), info(1, false), info(2, false)];
    expect(nextReceiveAddress(KEY, infos, new Set([addr(1)])).index).toBe(2);
  });

  it("derives past the scanned addresses and ignores change", () => {
    const infos = [info(0, true), info(1, false), info(5, true, 1)];
    expect(nextReceiveAddress(KEY, infos, new Set([addr(1)]))).toEqual({ address: addr(2), index: 2 });
    expect(nextReceiveAddress(KEY, [], new Set()).index).toBe(0);
  });

  it("counts the unused given-out run ending at the highest given index", () => {
    const infos = [info(0, true), ...Array.from({ length: 20 }, (_, i) => info(i + 1, false))];
    const given = new Set(infos.slice(1).map(i => i.derived.address));
    expect(unusedGivenRun(infos, given)).toBe(20);
    // A used given address breaks the run
    const infos2 = infos.map(i => (i.derived.index === 15 ? info(15, true) : i));
    expect(unusedGivenRun(infos2, given)).toBe(5);
    expect(unusedGivenRun(infos, new Set())).toBe(0);
  });

  it("counts given-out addresses past the scanned range", () => {
    // Scanned 0..5 (0 used); given 4..12, of which 6..12 were never scanned
    const infos = Array.from({ length: 6 }, (_, i) => info(i, i === 0));
    const given = new Set(Array.from({ length: 9 }, (_, i) => addr(i + 4)));
    expect(unusedGivenRun(infos, given)).toBe(9);
    // Index 5 scanned and not given: the run is only the unscanned part
    const given2 = new Set(Array.from({ length: 7 }, (_, i) => addr(i + 6)));
    expect(unusedGivenRun(infos, given2)).toBe(7);
  });

  it("limits", () => {
    expect(scanGapFor(20)).toBe(40);
    expect(scanGapFor(0)).toBe(20);
    expect(MAX_OPEN_RECEIVE).toBe(5);
    expect(GAP_WARN).toBe(20);
  });

  it("refuses an address of another network before a session starts", () => {
    expect(receiveAddressOnNetwork(addr(0), "testnet4")).toBe(true);
    expect(receiveAddressOnNetwork(addr(0), "signet")).toBe(true);
    expect(receiveAddressOnNetwork(addr(0), "mainnet")).toBe(false);
    expect(receiveAddressOnNetwork("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "mainnet")).toBe(true);
    expect(receiveAddressOnNetwork("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "signet")).toBe(false);
    expect(receiveAddressOnNetwork("not an address", "mainnet")).toBe(false);
    // Regtest bech32 (same key, valid checksum) on test networks
    const regtest = btc.p2wpkh(walletPayment(KEY, 0, 0).pub, { ...btc.TEST_NETWORK, bech32: "bcrt" }).address!;
    expect(regtest.startsWith("bcrt1q")).toBe(true);
    expect(receiveAddressOnNetwork(regtest, "testnet4")).toBe(false);
    expect(receiveAddressOnNetwork(regtest, "signet")).toBe(false);
    // Mainnet legacy and P2SH on a test network, and the reverse
    expect(receiveAddressOnNetwork("1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2", "testnet4")).toBe(false);
    expect(receiveAddressOnNetwork("3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy", "signet")).toBe(false);
    expect(receiveAddressOnNetwork("1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2", "mainnet")).toBe(true);
    expect(receiveAddressOnNetwork("mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn", "mainnet")).toBe(false);
    expect(receiveAddressOnNetwork("n3GNqMveyvaPvUbH469vDRadqpJMPc84JA", "mainnet")).toBe(false);
    expect(receiveAddressOnNetwork("2MzQwSSnBHWHqSAqtTVQ6v47XtaisrJa1Vc", "mainnet")).toBe(false);
    expect(receiveAddressOnNetwork("mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn", "testnet4")).toBe(true);
    expect(receiveAddressOnNetwork("2MzQwSSnBHWHqSAqtTVQ6v47XtaisrJa1Vc", "signet")).toBe(true);
    // Taproot testnet on mainnet
    const tr = walletPayment(walletKey(`tr(${TPUB}/<0;1>/*)`, "p2tr"), 0, 0).pay.address!;
    expect(tr.startsWith("tb1p")).toBe(true);
    expect(receiveAddressOnNetwork(tr, "mainnet")).toBe(false);
    expect(receiveAddressOnNetwork(tr, "signet")).toBe(true);
  });
});
