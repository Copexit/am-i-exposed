import { describe, it, expect } from "vitest";
import { HDKey } from "@scure/bip32";
import { describeImport } from "../confirm";
import { toWalletPayload } from "../payload";
import { descriptorChecksum, deriveOneAddress, parseXpub } from "@/lib/bitcoin/descriptor";

const ZPUB = "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";
const seed = new Uint8Array(32).fill(7);
const tpub = HDKey.fromMasterSeed(seed, { public: 0x043587cf, private: 0x04358394 }).derive("m/44'/1'/0'").publicExtendedKey;
const xpubDepth4 = HDKey.fromExtendedKey(ZPUB, { public: 0x04b24746, private: 0x04b2430c }).deriveChild(0);
const XPUB4 = new HDKey({ ...{ versions: { public: 0x0488b21e, private: 0x0488ade4 } }, publicKey: xpubDepth4.publicKey!, chainCode: xpubDepth4.chainCode!, depth: 4, index: 0, parentFingerprint: xpubDepth4.parentFingerprint }).publicExtendedKey;

const info = (s: string, net: "mainnet" | "testnet4" | "signet" = "mainnet") => describeImport(parseXpub(s), net);

describe("describeImport", () => {
  it("descriptor with origin: fingerprint and path from it, not guessed", () => {
    const body = `wpkh([deadbeef/84h/0h/2h]${ZPUB}/<0;1>/*)`;
    const r = toWalletPayload(`${body}#${descriptorChecksum(body)}`);
    if (r.kind !== "wallet") throw new Error("not a wallet");
    expect(describeImport(r.parsed, "mainnet")).toMatchObject({
      fingerprint: "deadbeef", accountPath: "m/84'/0'/2'", pathGuessed: false, networkMismatch: false, scriptType: "p2wpkh",
    });
  });

  it("bare zpub at depth 3: no fingerprint, guessed path, BIP84 first address", () => {
    expect(info(ZPUB)).toMatchObject({
      fingerprint: null, accountPath: "m/84'/0'/0'", pathGuessed: true, keyNetwork: "mainnet",
      firstAddress: "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu",
    });
  });

  it("bare xpub at depth 4: path is null (never guessed)", () => {
    expect(info(XPUB4).accountPath).toBeNull();
  });

  it("tpub on mainnet: mismatch, tb1 first address", () => {
    const r = describeImport(parseXpub(tpub, "p2wpkh"), "mainnet");
    expect(r.networkMismatch).toBe(true);
    expect(r.keyNetwork).toBe("testnet");
    expect(r.firstAddress.startsWith("tb1")).toBe(true);
  });

  it("zpub on signet: mismatch", () => {
    expect(info(ZPUB, "signet").networkMismatch).toBe(true);
  });

  it("vpub-style testnet key on signet: no mismatch, tb1 first address", () => {
    const vpub = HDKey.fromMasterSeed(seed, { public: 0x045f1cf6, private: 0x045f18bc }).derive("m/84'/1'/0'").publicExtendedKey;
    const r = info(vpub, "signet");
    expect(r.networkMismatch).toBe(false);
    expect(r.firstAddress.startsWith("tb1")).toBe(true);
  });

  it("change-only descriptor: first address from chain 1", () => {
    const body = `wpkh([deadbeef/84h/0h/0h]${ZPUB}/1/*)`;
    const parsed = parseXpub(`${body}#${descriptorChecksum(body)}`);
    expect(parsed.singleChain).toBe(1);
    expect(describeImport(parsed, "mainnet").firstAddress).toBe(deriveOneAddress(parsed, 1, 0).address);
  });
});
