import { describe, it, expect } from "vitest";
import { HDKey } from "@scure/bip32";
import { descriptorChecksum, parseXpub } from "@/lib/bitcoin/descriptor";
import { usbAccountPath, usbDescriptor } from "../usb";

const seed = new Uint8Array(32).fill(7);
const xpub = HDKey.fromMasterSeed(seed).derive("m/84'/0'/0'").publicExtendedKey;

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
    expect(p.origin).toMatch(/^\/\d+h\/0h\/0h$/);
  });
  it("writes the origin with h", () => {
    expect(usbDescriptor("00112233", "m/84'/0'/0'", xpub, "p2wpkh")).toContain("[00112233/84h/0h/0h]");
  });
});
