/**
 * Which address a Payjoin receive session pays to, and the limits around handing
 * addresses out. External chain only: change addresses are never shown to a sender.
 */
import * as btc from "@scure/btc-signer";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import { btcNetwork, walletPayment, type WalletKey } from "@/lib/wallet/psbt-builder";

/** Open receive sessions per wallet at once. */
export const MAX_OPEN_RECEIVE = 5;
/** Unused given-out addresses in a row past which a warning about wallet rescans shows. */
export const GAP_WARN = 20;

const isUsed = (i: WalletAddressInfo) => {
  const d = i.addressData;
  return i.txs.length > 0 || (!!d && d.chain_stats.tx_count + d.mempool_stats.tx_count > 0);
};

/**
 * First external address past the highest used one that no receive session was ever
 * given (`given` from the store's `givenOut`, which keeps addresses of ended sessions too).
 */
export function nextReceiveAddress(
  key: WalletKey, infos: readonly WalletAddressInfo[], given: ReadonlySet<string>,
): { address: string; index: number } {
  let index = 0;
  for (const i of infos) if (!i.derived.isChange && isUsed(i)) index = Math.max(index, i.derived.index + 1);
  for (;; index++) {
    const address = walletPayment(key, 0, index).pay.address!;
    if (!given.has(address)) return { address, index };
  }
}

/**
 * Consecutive unused given-out external addresses ending at the highest given index (0 when none).
 * Given addresses missing from `infos` lie past the scanned range (handed out in order, never
 * seen used): they count, and the run goes on down from the highest scanned index.
 */
export function unusedGivenRun(infos: readonly WalletAddressInfo[], given: ReadonlySet<string>): number {
  const external = new Map(infos.filter(i => !i.derived.isChange).map(i => [i.derived.index, i]));
  const known = new Set([...external.values()].map(i => i.derived.address));
  const beyond = [...given].filter(a => !known.has(a)).length;
  const top = beyond > 0
    ? Math.max(-1, ...external.keys())
    : Math.max(-1, ...[...external.values()].filter(i => given.has(i.derived.address)).map(i => i.derived.index));
  let run = beyond;
  for (let n = top; n >= 0; n--) {
    const i = external.get(n);
    if (!i || !given.has(i.derived.address) || isUsed(i)) break;
    run++;
  }
  return run;
}

/** Gap limit a scan needs to find a payment to any address of such a run. */
export const scanGapFor = (run: number) => run + 20;

/** The address is valid on the session's network; checked before `recvCreate` (the engine has no network). */
export function receiveAddressOnNetwork(address: string, network: BitcoinNetwork): boolean {
  try {
    btc.Address(btcNetwork(network)).decode(address);
    return true;
  } catch {
    return false;
  }
}
