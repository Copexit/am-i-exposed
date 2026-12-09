/**
 * Payjoin fit of coin selection plans (spec section 5): a score and chips per plan,
 * a stable sort by score within the advisor's order, and plans whose signed Original
 * would exceed the size limit left out.
 */
import { isRoundAmount } from "@/lib/analysis/heuristics/round-amount";
import type { CoinSelectionPlan } from "@/lib/analysis/coin-selection";
import { getAddressType } from "@/lib/bitcoin/address-type";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import { coinsLocked } from "./machine";
import { estimateSignedOriginalBytes, PJ_MAX_ORIGINAL_BYTES } from "./psbt";
import type { PayjoinLock } from "./store";

export interface PayjoinFit { sameType: boolean; oneInput: boolean; hasChange: boolean; fitsSize: boolean; roundAmount: boolean; score: number }

export function payjoinFit(plan: CoinSelectionPlan, walletType: ScriptType, recipientType: ScriptType): PayjoinFit {
  const sameType = walletType === recipientType;
  const oneInput = plan.selected.length === 1;
  const hasChange = plan.change > 0;
  const fitsSize = estimateSignedOriginalBytes(plan.selected.length, hasChange ? 2 : 1, walletType) <= PJ_MAX_ORIGINAL_BYTES;
  return { sameType, oneInput, hasChange, fitsSize, roundAmount: isRoundAmount(plan.paymentAmount), score: 4 * +sameType + 2 * +oneInput + 2 * +hasChange };
}

/**
 * Best fit first, ties in the given order; suggestions over the size limit are not offered
 * for Payjoin. The user's own selection (`mine`) stays, marked too large by its fit.
 */
export function rankForPayjoin<E extends { plan: CoinSelectionPlan; mine?: boolean }>(entries: readonly E[], fits: ReadonlyMap<CoinSelectionPlan, PayjoinFit>): E[] {
  return entries.filter((e) => e.mine || fits.get(e.plan)?.fitsSize).sort((a, b) => fits.get(b.plan)!.score - fits.get(a.plan)!.score);
}

/**
 * Script type of the recipient's own input, guessed from the payment address.
 * ponytail: P2SH is taken as P2SH-P2WPKH and P2WSH as P2WPKH; a multisig recipient's input is bigger.
 */
export function recipientScriptType(address: string): ScriptType {
  const t = getAddressType(address);
  return t === "p2tr" || t === "p2pkh" ? t : t === "p2sh" ? "p2sh-p2wpkh" : "p2wpkh";
}

/** Outpoints kept out of new payments by open sessions. */
export function lockedOutpoints(sessions: readonly { lock: PayjoinLock }[]): Set<string> {
  return new Set(sessions.filter((s) => coinsLocked(s.lock)).flatMap((s) => s.lock.outpoints));
}
