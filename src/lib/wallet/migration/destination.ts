/**
 * The wallet a migration moves to: a single-sig xpub or descriptor on this network,
 * and the next change index nobody has used. Only derived addresses are queried.
 */
import { isExtendedPubkey, isXpubOrDescriptor, parseXpub, type ScriptType } from "@/lib/bitcoin/descriptor";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import { bytesToHex } from "@/lib/bitcoin/hex";
import { CHANGE_GAP, changeAddress, walletKey, type WalletKey } from "@/lib/wallet/psbt-builder";

/** A bare xpub or tpub says nothing about its address type (SLIP-132 prefixes and descriptors do): it must be chosen. */
export const needsScriptType = (input: string) => /^[xt]pub/.test(input.trim()) && isExtendedPubkey(input.trim());

/**
 * The destination's key. `scriptType` applies to a bare xpub/tpub only (never guessed as
 * P2PKH from its version bytes); ypub/zpub/upub/vpub and descriptors carry their own type.
 */
export function destinationKey(input: string, network: BitcoinNetwork, scriptType?: ScriptType): WalletKey | "invalid" | "multisig" | "network" | "type" {
  const s = input.trim();
  if (/\b(sorted)?multi(_a)?\(/.test(s)) return "multisig";
  if (!isXpubOrDescriptor(s)) return "invalid";
  const bare = needsScriptType(s);
  if (bare && !scriptType) return "type";
  let key: WalletKey;
  try { key = walletKey(s, bare ? scriptType! : parseXpub(s).scriptType); } catch { return "invalid"; }
  return (key.network === "mainnet") === (network === "mainnet") ? key : "network";
}

/** Same public key and chain code, whatever the script type or the encoding: the same seed's account. */
export function sameKey(a: WalletKey, b: WalletKey): boolean {
  const id = (k: WalletKey) => `${bytesToHex(k.hdKey.publicKey!)}:${bytesToHex(k.hdKey.chainCode!)}`;
  return id(a) === id(b);
}

export interface UsageReader { getAddress(address: string): Promise<{ chain_stats: { tx_count: number }; mempool_stats: { tx_count: number } }> }

/** One past the highest used change index (scanned until CHANGE_GAP unused in a row), at least `floor`. */
export async function nextUnusedChange(reader: UsageReader, key: WalletKey, floor: number): Promise<number> {
  let highest = -1;
  for (let i = 0; i - highest <= CHANGE_GAP; i++) {
    const a = await reader.getAddress(changeAddress(key, i));
    if (a.chain_stats.tx_count + a.mempool_stats.tx_count > 0) highest = i;
  }
  return Math.max(highest + 1, floor);
}
