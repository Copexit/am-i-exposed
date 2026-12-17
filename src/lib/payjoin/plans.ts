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
import { coinsLockedReceive } from "./receive/machine";
import type { PayjoinLock, ReceiveLock } from "./store";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import * as btc from "@scure/btc-signer";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import { btcNetwork } from "@/lib/wallet/psbt-builder";
import { migrationLockedOutpoints } from "@/lib/wallet/migration/store";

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

/**
 * Outpoints kept out of new payments by open send sessions, the coins receive sessions reserved
 * and (`others`, by default) the coins of signed migration rows (src/lib/wallet/migration/store.ts).
 */
export function lockedOutpoints(sessions: readonly { lock: PayjoinLock }[], receives: readonly { lock: ReceiveLock }[] = [], others: Iterable<string> = migrationLockedOutpoints()): Set<string> {
  return new Set([
    ...sessions.filter((s) => coinsLocked(s.lock)).flatMap((s) => s.lock.outpoints),
    ...receives.filter((r) => coinsLockedReceive(r.lock)).map((r) => r.lock.reservedOutpoint!),
    ...others,
  ]);
}

/**
 * Change indexes of this wallet that open sessions pay change to, read from each
 * session's signed original (the Payjoin keeps the sender's change output): passed
 * with reservedChange so a normal payment never reuses one, after a reload too.
 */
export function sessionChangeIndexes(sessions: readonly { lock: PayjoinLock }[], infos: readonly WalletAddressInfo[]): number[] {
  const out: number[] = [];
  for (const { lock } of sessions) {
    if (!coinsLocked(lock)) continue;
    try {
      const net = btcNetwork(lock.network);
      const change = new Map(infos.filter((i) => i.derived.isChange)
        .map((i) => [bytesToHex(btc.OutScript.encode(btc.Address(net).decode(i.derived.address))), i.derived.index]));
      const tx = btc.Transaction.fromRaw(hexToBytes(lock.originalTx), { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
      for (let i = 0; i < tx.outputsLength; i++) {
        const idx = change.get(bytesToHex(tx.getOutput(i).script!));
        if (idx !== undefined) out.push(idx);
      }
    } catch { /* unreadable original or another network's wallet: nothing to reserve */ }
  }
  return out;
}
