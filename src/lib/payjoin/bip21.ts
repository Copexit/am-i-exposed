import * as btc from "@scure/btc-signer";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import { btcNetwork } from "@/lib/wallet/psbt-builder";

export interface PaymentRequest {
  address: string;
  amountSat: number | null;
  label: string | null;
  message: string | null;
  pj: string | null;
  pjos: boolean | null;
  /** The original text, trimmed (the engine needs the full URI). */
  uri: string;
}

export type Bip21Error = "not-bip21" | "bad-amount" | "unknown-required" | "network";

const SCHEME = /^bitcoin:/i;

/** Exact decimal BTC string to sats; null when malformed or finer than 1 sat. */
function btcToSats(s: string): number | null {
  const m = /^(\d+)(?:\.(\d{1,8}))?$/.exec(s);
  if (!m) return null;
  const sats = BigInt(m[1] ?? "0") * 100_000_000n + BigInt((m[2] ?? "").padEnd(8, "0"));
  return sats > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(sats);
}

function decode(s: string): string | null {
  try { return decodeURIComponent(s); } catch { return null; }
}

function decodes(address: string, network: BitcoinNetwork): boolean {
  try { btc.Address(btcNetwork(network)).decode(address); return true; } catch { return false; }
}

export function parseBip21(text: string, network: BitcoinNetwork): PaymentRequest | { error: Bip21Error } {
  const uri = text.trim();
  if (!SCHEME.test(uri)) return { error: "not-bip21" };
  const rest = uri.slice("bitcoin:".length);
  const q = rest.indexOf("?");
  let address = (q < 0 ? rest : rest.slice(0, q)).trim();
  const query = q < 0 ? "" : rest.slice(q + 1);
  if (!address) return { error: "not-bip21" };
  if (/^(bc1|tb1|bcrt1)/i.test(address)) address = address.toLowerCase();

  const out: PaymentRequest = { address, amountSat: null, label: null, message: null, pj: null, pjos: null, uri };
  for (const part of query.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const key = (eq < 0 ? part : part.slice(0, eq)).toLowerCase();
    const raw = eq < 0 ? "" : part.slice(eq + 1);
    const value = decode(raw);
    if (value === null) return { error: "not-bip21" };
    const k = key.startsWith("req-") ? key.slice(4) : key;
    if (k === "amount") {
      const sats = btcToSats(value);
      if (sats === null) return { error: "bad-amount" };
      out.amountSat = sats;
    } else if (k === "label") out.label = value;
    else if (k === "message") out.message = value;
    else if (k === "pj") out.pj = value;
    else if (k === "pjos") out.pjos = value === "1";
    else if (key.startsWith("req-")) return { error: "unknown-required" };
  }

  if (decodes(address, network)) return out;
  // Valid on another network: say so; otherwise it is not a payment request at all.
  const other = (["mainnet", "testnet4"] as const).some((n) => n !== network && decodes(address, n));
  return { error: other ? "network" : "not-bip21" };
}
