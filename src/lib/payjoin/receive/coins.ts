/** Script type match and the coins a receive session may contribute (spec section 3). */
import { INPUT_VB } from "@/lib/analysis/coin-selection";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { MempoolUtxo } from "@/lib/api/types";
import { bytesToHex } from "@/lib/bitcoin/hex";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import { dustLimit, walletPayment, type WalletKey } from "@/lib/wallet/psbt-builder";
import { vbKey } from "../psbt";
import type { Candidate, OriginalInfo } from "./types";

const MAX_CANDIDATES = 10;
const RECEIVE_TYPES: readonly ScriptType[] = ["p2wpkh", "p2tr", "p2sh-p2wpkh"];

/** Max fee rate the contributed input may be priced at: `min(50, max(1, fastest))`, 50 when unknown. */
export const feeCeiling = (fastest: number | null) => Math.min(50, Math.max(1, fastest ?? 50));

/** The sender's most common input script type; null on a tie or a type no receiving wallet has. */
export function majorityType(o: OriginalInfo): ScriptType | null {
  const counts = new Map<string, number>();
  for (const i of o.inputs) counts.set(i.scriptType, (counts.get(i.scriptType) ?? 0) + 1);
  const top = Math.max(0, ...counts.values());
  const best = [...counts].filter(([, n]) => n === top).map(([t]) => t);
  return best.length === 1 && (RECEIVE_TYPES as readonly string[]).includes(best[0]!) ? best[0] as ScriptType : null;
}

/**
 * Coins to offer, best first (the order is the fallback when no UIH2-safe coin exists):
 * confirmed, not frozen, not locked by a send or receive session, not in the Original,
 * of the sender's type, worth more than dust plus its own fee at the ceiling, closest to the
 * payment first, at most 10. Coins of another type than the wallet's are never offered.
 */
export function pickCandidates(p: {
  utxos: readonly MempoolUtxo[]; walletType: ScriptType; senderType: ScriptType;
  frozen: ReadonlySet<string>; locked: ReadonlySet<string>; originalOutpoints: ReadonlySet<string>;
  payment: number; maxFeeRate: number; key: WalletKey; infos: readonly WalletAddressInfo[];
}): Candidate[] {
  if (p.walletType !== p.senderType || p.key.scriptType !== p.walletType || !RECEIVE_TYPES.includes(p.walletType)) return [];
  const kind = p.walletType as Candidate["kind"];
  const owner = new Map<string, WalletAddressInfo>(p.infos.flatMap(i => i.utxos.map(u => [`${u.txid}:${u.vout}`, i] as const)));
  const fee = INPUT_VB[vbKey(p.walletType)] * p.maxFeeRate;
  const out: (Candidate & { gap: number })[] = [];
  for (const u of p.utxos) {
    const outpoint = `${u.txid}:${u.vout}`;
    const info = owner.get(outpoint);
    if (!info || !u.status.confirmed || p.frozen.has(outpoint) || p.locked.has(outpoint) || p.originalOutpoints.has(outpoint)) continue;
    if (u.value <= dustLimit(info.derived.address) + fee) continue;
    const { pay } = walletPayment(p.key, info.derived.isChange ? 1 : 0, info.derived.index);
    // A derivation that does not give the scanned address is not this wallet's coin to sign
    if (pay.address !== info.derived.address) continue;
    out.push({
      outpoint, value: u.value, scriptHex: bytesToHex(pay.script), kind,
      ...("redeemScript" in pay && pay.redeemScript ? { redeemScriptHex: bytesToHex(pay.redeemScript) } : {}),
      gap: Math.abs(u.value - p.payment),
    });
  }
  return out.sort((a, b) => a.gap - b.gap).slice(0, MAX_CANDIDATES).map(({ gap: _gap, ...c }) => c);
}
