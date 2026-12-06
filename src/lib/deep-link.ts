/**
 * Links the native apps are opened with, turned into the scan's URL hash:
 * am-i-exposed://tx/<txid>  -> #tx=<txid>
 * am-i-exposed://address/<addr> -> #addr=<addr>
 * bitcoin:<addr>[?...]       -> #check=<addr> (only with the opt-in handler on)
 * Anything else, or a value that does not validate, is ignored. A testnet or
 * signet address is accepted: the scan then switches network or explains the
 * mismatch, as for a typed address.
 */
import { Address, NETWORK, TEST_NETWORK } from "@scure/btc-signer";

function validAddress(addr: string): boolean {
  for (const net of [NETWORK, TEST_NETWORK]) {
    try {
      Address(net).decode(addr);
      return true;
    } catch {
      /* not this network */
    }
  }
  return false;
}

/** BIP21 QR codes use upper case bech32 (smaller QR alphanumeric mode). */
const normalize = (addr: string) => (/^(BC1|TB1)/.test(addr) ? addr.toLowerCase() : addr);

export function deepLinkHash(url: string, bitcoinHandler: boolean): string | null {
  const s = url.trim();
  const bip21 = /^bitcoin:([^?#/]+)(?:[?#].*)?$/i.exec(s);
  if (bip21) {
    if (!bitcoinHandler) return null;
    const addr = normalize(bip21[1]!);
    return validAddress(addr) ? `check=${addr}` : null;
  }
  const m = /^am-i-exposed:\/\/(tx|address)\/([^/?#]+)\/?$/i.exec(s);
  if (!m) return null;
  const kind = m[1]!.toLowerCase();
  const value = m[2]!;
  if (kind === "tx") return /^[0-9a-f]{64}$/i.test(value) ? `tx=${value.toLowerCase()}` : null;
  const addr = normalize(value);
  return validAddress(addr) ? `addr=${addr}` : null;
}
