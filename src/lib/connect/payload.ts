import { MULTISIG, walletJsonToPayload } from "@/lib/input/wallet-json";
import { UrDecoder, isUrPart } from "@/lib/input/ur";
import { isXpubOrDescriptor, parseXpub, type ParsedXpub } from "@/lib/bitcoin/descriptor";
import { detectInputType } from "@/lib/analysis/detect-input";

export type WalletPayloadResult =
  | { kind: "wallet"; payload: string; parsed: ParsedXpub }
  | { kind: "multisig" }
  | { kind: "transaction" }
  | { kind: "invalid" };

/**
 * Pasted text, a scanned QR or a loaded file -> a watch-only wallet payload, or a refusal.
 * Private keys and seed phrases are never matched by isXpubOrDescriptor, so they come out "invalid".
 */
export function toWalletPayload(text: string): WalletPayloadResult {
  let candidate = text.trim();
  const json = walletJsonToPayload(candidate);
  if (json === MULTISIG) return { kind: "multisig" };
  if (json) candidate = json;
  else if (isUrPart(candidate)) {
    const r = new UrDecoder().receive(candidate);
    if (r.kind === "error" && r.reason === "multisig") return { kind: "multisig" };
    if (r.kind === "done") candidate = r.payload;
  }
  if (/multi(_a)?\(/.test(candidate)) return { kind: "multisig" };
  if (isXpubOrDescriptor(candidate)) {
    try {
      return { kind: "wallet", payload: candidate, parsed: parseXpub(candidate) };
    } catch {
      return { kind: "invalid" };
    }
  }
  const type = detectInputType(candidate);
  return type === "txid" || type === "psbt" || type === "rawtx" ? { kind: "transaction" } : { kind: "invalid" };
}
