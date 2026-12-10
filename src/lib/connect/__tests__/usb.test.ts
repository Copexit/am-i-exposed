import { describe, it, expect } from "vitest";
import { HDKey } from "@scure/bip32";
import { descriptorChecksum, deriveOneAddress, parseXpub } from "@/lib/bitcoin/descriptor";
import { usbAccountPath, usbDescriptor } from "../usb";

const seed = new Uint8Array(32).fill(7);
const xpub = HDKey.fromMasterSeed(seed).derive("m/84'/0'/0'").publicExtendedKey;
const tpub = HDKey.fromMasterSeed(seed, { public: 0x043587cf, private: 0x04358394 }).derive("m/84'/1'/0'").publicExtendedKey;
const ZPUB = "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";

describe("usbAccountPath", () => {
  it("builds the four script types on mainnet and signet", () => {
    expect(usbAccountPath("p2pkh", "mainnet", 3)).toBe("m/44'/0'/3'");
    expect(usbAccountPath("p2sh-p2wpkh", "mainnet", 3)).toBe("m/49'/0'/3'");
    expect(usbAccountPath("p2wpkh", "mainnet", 3)).toBe("m/84'/0'/3'");
    expect(usbAccountPath("p2tr", "mainnet", 3)).toBe("m/86'/0'/3'");
    expect(usbAccountPath("p2pkh", "signet", 3)).toBe("m/44'/1'/3'");
    expect(usbAccountPath("p2sh-p2wpkh", "signet", 3)).toBe("m/49'/1'/3'");
    expect(usbAccountPath("p2wpkh", "signet", 3)).toBe("m/84'/1'/3'");
    expect(usbAccountPath("p2tr", "signet", 3)).toBe("m/86'/1'/3'");
  });
  it("uses coin type 1 on testnet4", () => {
    expect(usbAccountPath("p2wpkh", "testnet4", 0)).toBe("m/84'/1'/0'");
  });
  it("rejects negative and non-integer accounts", () => {
    expect(() => usbAccountPath("p2wpkh", "mainnet", -1)).toThrow();
    expect(() => usbAccountPath("p2wpkh", "mainnet", 1.5)).toThrow();
    expect(() => usbAccountPath("p2wpkh", "mainnet", NaN)).toThrow();
  });
});

describe("usbDescriptor", () => {
  const cases = [
    ["p2wpkh", "wpkh(", ")"],
    ["p2tr", "tr(", ")"],
    ["p2sh-p2wpkh", "sh(wpkh(", "))"],
    ["p2pkh", "pkh(", ")"],
  ] as const;
  it.each(cases)("%s parses with fingerprint, origin and a valid checksum", (type, open, close) => {
    const d = usbDescriptor("AABBCCDD", usbAccountPath(type, "mainnet", 0), xpub, type);
    const body = `${open}[aabbccdd/${usbAccountPath(type, "mainnet", 0).slice(2).replace(/'/g, "h")}]${xpub}/<0;1>/*${close}`;
    expect(d).toBe(`${body}#${descriptorChecksum(body)}`);
    const p = parseXpub(d);
    expect(p.scriptType).toBe(type);
    expect(p.fingerprint).toBe("aabbccdd");
    expect(p.origin).toMatch(new RegExp(`^/${{ p2pkh: 44, "p2sh-p2wpkh": 49, p2wpkh: 84, p2tr: 86 }[type]}h/0h/0h$`));
  });
  it("writes the origin with h", () => {
    expect(usbDescriptor("00112233", "m/84'/0'/0'", xpub, "p2wpkh")).toContain("[00112233/84h/0h/0h]");
  });
  it("accepts a tpub on a signet path", () => {
    const d = usbDescriptor("00112233", usbAccountPath("p2wpkh", "signet", 0), tpub, "p2wpkh");
    expect(parseXpub(d).network).toBe("testnet");
  });
  it("accepts a zpub inside tr() and sh(wpkh())", () => {
    expect(parseXpub(usbDescriptor("00112233", "m/86'/0'/0'", ZPUB, "p2tr")).scriptType).toBe("p2tr");
    expect(parseXpub(usbDescriptor("00112233", "m/49'/0'/0'", ZPUB, "p2sh-p2wpkh")).scriptType).toBe("p2sh-p2wpkh");
  });
  it("throws on a network mismatch in both directions", () => {
    expect(() => usbDescriptor("00112233", "m/84'/1'/0'", xpub, "p2wpkh")).toThrow(/network/i);
    expect(() => usbDescriptor("00112233", "m/84'/0'/0'", tpub, "p2wpkh")).toThrow(/network/i);
  });
  it("throws on a bad fingerprint or path", () => {
    expect(() => usbDescriptor("zz", "m/84'/0'/0'", xpub, "p2wpkh")).toThrow();
    expect(() => usbDescriptor("0011223", "m/84'/0'/0'", xpub, "p2wpkh")).toThrow();
    expect(() => usbDescriptor("00112233", "m/84'/0'/x", xpub, "p2wpkh")).toThrow();
  });
  it("refuses coin types other than 0 and 1", () => {
    expect(() => usbDescriptor("00112233", "m/84h/2h/0h", xpub, "p2wpkh")).toThrow("Unsupported coin type");
    expect(() => usbDescriptor("00112233", "m/84'/00'/0'", xpub, "p2wpkh")).toThrow("Unsupported coin type");
  });
  it("derives the same first receive address as the plain descriptor", () => {
    const viaUsb = deriveOneAddress(parseXpub(usbDescriptor("00112233", "m/84'/0'/0'", xpub, "p2wpkh")), 0, 0);
    const plain = deriveOneAddress(parseXpub(`wpkh(${xpub}/0/*)`), 0, 0);
    expect(viaUsb.address).toBe(plain.address);
    expect(viaUsb.address).toMatch(/^bc1q/);
  });
});
