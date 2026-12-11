import { descriptorChecksum, parseXpub, type ScriptType } from "@/lib/bitcoin/descriptor";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";

const PURPOSE: Record<ScriptType, number> = { p2pkh: 44, "p2sh-p2wpkh": 49, p2wpkh: 84, p2tr: 86 };
const WRAP: Record<ScriptType, [string, string]> = {
  p2pkh: ["pkh(", ")"],
  "p2sh-p2wpkh": ["sh(wpkh(", "))"],
  p2wpkh: ["wpkh(", ")"],
  p2tr: ["tr(", ")"],
};

/** BIP44/49/84/86 account path, e.g. m/84'/0'/0'. Coin type 0 on mainnet, 1 on testnet4 and signet. */
export function usbAccountPath(scriptType: ScriptType, network: BitcoinNetwork, account: number): string {
  if (!Number.isInteger(account) || account < 0 || account >= 2 ** 31) throw new Error("Invalid account number");
  return `m/${PURPOSE[scriptType]}'/${network === "mainnet" ? 0 : 1}'/${account}'`;
}

/** Multipath descriptor with key origin (h-style hardening) and checksum. Throws when the xpub network disagrees with the path's coin type. */
export function usbDescriptor(fingerprint: string, path: string, xpub: string, scriptType: ScriptType): string {
  if (!/^[0-9a-f]{8}$/i.test(fingerprint)) throw new Error("Invalid master fingerprint");
  const m = /^m\/\d+['h]\/(\d+)['h]\/\d+['h]$/.exec(path);
  if (!m) throw new Error("Invalid account path");
  if (m[1] !== "0" && m[1] !== "1") throw new Error("Unsupported coin type");
  const origin = path.slice(1).replace(/'/g, "h");
  const [open, close] = WRAP[scriptType];
  const body = `${open}[${fingerprint.toLowerCase()}${origin}]${xpub}/<0;1>/*${close}`;
  const sum = descriptorChecksum(body);
  if (!sum) throw new Error("Invalid descriptor");
  const descriptor = `${body}#${sum}`;
  // testnet4 and signet both read as "testnet"
  if (parseXpub(descriptor).network !== (m[1] === "0" ? "mainnet" : "testnet")) {
    throw new Error("Key network does not match the path's coin type");
  }
  return descriptor;
}
