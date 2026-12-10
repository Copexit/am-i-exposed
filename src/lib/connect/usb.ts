import { descriptorChecksum, type ScriptType } from "@/lib/bitcoin/descriptor";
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

/** Multipath descriptor with key origin (h-style hardening) and checksum. */
export function usbDescriptor(fingerprint: string, path: string, xpub: string, scriptType: ScriptType): string {
  const origin = path.replace(/^m/, "").replace(/'/g, "h");
  const [open, close] = WRAP[scriptType];
  const body = `${open}[${fingerprint.toLowerCase()}${origin}]${xpub}/<0;1>/*${close}`;
  return `${body}#${descriptorChecksum(body)}`;
}
