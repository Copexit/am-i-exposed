/**
 * The receiver's answers to the BIP78 checklist about a sender's Original (spec section 3).
 * Fail closed: an error never answers "not owned" or "not seen"; it fails the check.
 * Local only: prevouts come from the Original's own UTXO data (never looked up), and only
 * P2WPKH, P2SH-P2WPKH and P2TR key-path signatures are verified; other script types are left
 * to the network at broadcast.
 */
import * as btc from "@scure/btc-signer";
import { sha256 } from "@noble/hashes/sha2.js";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import { addressScript } from "@/lib/api/electrum";
import { bytesToHex } from "@/lib/bitcoin/hex";
import { verifyRecipientInputs } from "../psbt";
import type { CheckAnswers, OriginalInfo } from "./types";

/**
 * Hex SHA-256 of "txid:vout": the seen set's key, so it cannot be read back as a list of coins.
 * Lowercased first: the same coin written in another case must hit the same mark (else a replay passes).
 */
export function outpointHash(outpoint: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(outpoint.toLowerCase())));
}

/**
 * Every sender input final with UTXO data, P2WPKH / P2SH-P2WPKH / P2TR key-path signatures
 * valid (other types are left to the network), fee rate at least 1 sat/vB.
 */
export function localBroadcastOk(o: OriginalInfo): boolean {
  try {
    if (!(o.feeRateSatVb >= 1)) return false;
    const tx = btc.Transaction.fromPSBT(Uint8Array.from(atob(o.originalPsbtB64.trim()), c => c.charCodeAt(0)),
      { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
    for (let i = 0; i < tx.inputsLength; i++) {
      const inp = tx.getInput(i);
      if (!inp.finalScriptSig?.length && !inp.finalScriptWitness?.length) return false;
      if (!inp.witnessUtxo && !inp.nonWitnessUtxo?.outputs[inp.index!]) return false;
    }
    return tx.inputsLength > 0 && verifyRecipientInputs(o.originalPsbtB64, new Set()).every(c => c.result !== "invalid");
  } catch {
    return false;
  }
}

/**
 * `w.utxos`: the wallet's UTXO outpoints ("txid:vout"), frozen and unconfirmed ones included.
 * `cached`: the session's stored seen answer, reused so a resumed session never rejects its own sender.
 */
export async function answerChecks(
  o: OriginalInfo,
  w: { infos: readonly WalletAddressInfo[]; utxos: ReadonlySet<string> },
  isSeen: (hash: string) => Promise<boolean>,
  cached?: boolean[],
): Promise<CheckAnswers> {
  let owned: boolean[];
  let outputs: boolean[];
  try {
    const scripts = new Set(w.infos.map(i => bytesToHex(addressScript(i.derived.address))));
    const coins = new Set(w.utxos);
    for (const i of w.infos) for (const tx of i.txs) tx.vout.forEach((v, n) => {
      if (scripts.has(v.scriptpubkey.toLowerCase())) coins.add(`${tx.txid}:${n}`);
    });
    owned = o.inputs.map(i => coins.has(i.outpoint) || scripts.has(i.scriptHex.toLowerCase()));
    outputs = o.outputs.map(x => scripts.has(x.scriptHex.toLowerCase()));
  } catch {
    owned = o.inputs.map(() => true);
    outputs = o.outputs.map(() => false);
  }
  const seen = cached?.length === o.inputs.length
    ? cached
    : await Promise.all(o.inputs.map(i => isSeen(outpointHash(i.outpoint)).then(s => s, () => true)));
  return { broadcastOk: localBroadcastOk(o), owned, seen, outputs };
}
