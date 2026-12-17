/**
 * The wallet a migration moves to: a single-sig xpub or descriptor on this network,
 * and the next change index nobody has used. Only derived addresses are queried.
 */
import { isXpubOrDescriptor, parseXpub } from "@/lib/bitcoin/descriptor";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import { CHANGE_GAP, changeAddress, walletKey, type WalletKey } from "@/lib/wallet/psbt-builder";

export function destinationKey(input: string, network: BitcoinNetwork): WalletKey | "invalid" | "multisig" | "network" {
  const s = input.trim();
  if (/\b(sorted)?multi(_a)?\(/.test(s)) return "multisig";
  if (!isXpubOrDescriptor(s)) return "invalid";
  let key: WalletKey;
  try { key = walletKey(s, parseXpub(s).scriptType); } catch { return "invalid"; }
  return (key.network === "mainnet") === (network === "mainnet") ? key : "network";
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
