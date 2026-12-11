/**
 * PSBT work on the receiver's side of a Payjoin (spec section 6): the engine's `to_sign`
 * prepared for the user's signer, the checks before signing, the compatibility copy, and
 * the strict check of what the signer returns.
 *
 * Money safety: `to_sign` comes from the engine over the sender's Original. The receiver's
 * input and output regain metadata from the wallet only; nothing is added for the sender's
 * inputs or outputs except a derived witnessUtxo. The signed copy must be the same unsigned
 * transaction with the receiver's input validly signed SIGHASH_ALL, and only that input's
 * final scripts reach `recv_finalize` (sender inputs bare: the library refuses any data there).
 */
import * as btc from "@scure/btc-signer";
import { RawPSBTV0 } from "@scure/btc-signer/psbt.js";
import { bytesToHex } from "@/lib/bitcoin/hex";
import { btcNetwork, toBase64, walletPayment, type WalletKey } from "@/lib/wallet/psbt-builder";
import {
  b64ToBytes, checkedPrevout, finalsOf, fromB64, ins, isFinal, isP2sh, isWitnessProgram, keyOrigin, outpointOf, outs, ownInputFields, ownOutputFields,
  RAW_OPTS, same, setGlobalXpub, signedOwnFinals, type OwnInput, type Sign2Mismatch,
} from "../psbt";
import type { OriginalInfo } from "./types";

/**
 * `to_sign` as a signer needs it: the own input regains derivation, UTXO data (the previous
 * tx from `prevTxHex` for non-taproot) and redeemScript; the session output regains its
 * derivation only when `ownOutput` re-derives to exactly its address; sender inputs carry
 * their UTXO data only, with a witnessUtxo derived from nonWitnessUtxo when absent (taproot
 * signers need every prevout); the account xpub goes in PSBT_GLOBAL_XPUB. Never stored.
 */
export function rebuildForReceive(
  toSignB64: string, key: WalletKey, own: OwnInput, ownOutput: { address: string; chain: 0; index: number }, prevTxHex: Map<string, string>,
): string {
  const origin = keyOrigin(key);
  const src = fromB64(toSignB64);
  const tx = new btc.Transaction({ version: src.version, lockTime: src.lockTime, ...RAW_OPTS });
  let found = false;
  for (const inp of ins(src)) {
    const op = outpointOf(inp);
    const base = { txid: inp.txid!, index: inp.index!, sequence: inp.sequence! };
    if (op === own.outpoint) {
      found = true;
      tx.addInput({ ...base, ...ownInputFields(key, origin, own, inp, prevTxHex) });
      continue;
    }
    const prev = checkedPrevout(inp);
    if (!prev) throw new Error(`Sender input ${op} has no UTXO data`);
    // witnessUtxo for segwit spends; legacy P2PKH keeps nonWitnessUtxo alone. A P2SH sender
    // input is nested segwit here: preSignCheck, run before this, refuses a session whose
    // engine-reported sender input types include "p2sh" (not nested) or "other".
    const segwit = isWitnessProgram(prev.script) || isP2sh(prev.script);
    tx.addInput({ ...base, ...(segwit ? { witnessUtxo: prev } : {}), ...(inp.nonWitnessUtxo ? { nonWitnessUtxo: inp.nonWitnessUtxo } : {}) });
  }
  if (!found) throw new Error("The own input is missing from the proposal");

  const mine = walletPayment(key, ownOutput.chain, ownOutput.index);
  // Compared by script: an address string can differ in case and still be the same output
  let tagged = !same(scriptOfAddress(ownOutput.address, key), mine.pay.script);
  for (const o of outs(src)) {
    const i = tx.addOutput({ script: o.script!, amount: o.amount! });
    if (tagged || !same(o.script, mine.pay.script)) continue;
    tagged = true;
    tx.updateOutput(i, ownOutputFields(key, origin, mine.pub, ownOutput.chain, ownOutput.index));
  }
  setGlobalXpub(tx, key, origin);
  return toBase64(tx.toPSBT(0));
}

const scriptOfAddress = (address: string, key: WalletKey): Uint8Array | undefined => {
  try {
    return btc.OutScript.encode(btc.Address(btcNetwork(key.network)).decode(address));
  } catch {
    return undefined;
  }
};

/**
 * Defence in depth over the library, before the sign screen (and before rebuildForReceive):
 * every sender input of a supported type (the engine's "p2sh" is a non-nested P2SH, "other"
 * unknown: refused); exactly the Original's inputs plus the reserved coin, with the wallet's
 * value for it; the Original's version, locktime and sender input sequences; the Original's
 * outputs in order, unchanged except the session output (raised by at most the coin's value)
 * and the sender's fee output (lowered by at most `maxAdditionalFeeSat`); the receiver's fee
 * share (the wallet's coin value minus the raise) at most `ceilingSat`. A refusal ends in fallback.
 */
export function preSignCheck(
  toSignB64: string, o: OriginalInfo, reserved: { outpoint: string; value: number }, sessionScriptHex: string, ceilingSat: number,
): { ok: true } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  try {
    if (o.inputs.some(i => i.scriptType === "p2sh" || i.scriptType === "other")) return no("sender-type");
    const tx = fromB64(toSignB64);
    const txIns = ins(tx);
    const res = reserved.outpoint.toLowerCase();
    const want = [...o.inputs.map(i => i.outpoint.toLowerCase()), res].sort();
    const got = txIns.map(outpointOf).sort();
    if (want.length !== got.length || want.some((x, i) => x !== got[i])) return no("inputs");
    const coinIn = txIns.find(i => outpointOf(i) === res)!;
    const coin = BigInt(reserved.value);
    if (checkedPrevout(coinIn)?.amount !== coin) return no("inputs");

    const orig = fromB64(o.originalPsbtB64);
    const seq = new Map(ins(orig).map(i => [outpointOf(i), i.sequence]));
    if (tx.version !== orig.version || tx.lockTime !== orig.lockTime) return no("tx");
    if (txIns.some(i => outpointOf(i) !== res && seq.get(outpointOf(i)) !== i.sequence)) return no("tx");

    const txOuts = outs(tx);
    if (txOuts.length !== o.outputs.length) return no("outputs");
    const session = sessionScriptHex.toLowerCase();
    let raise: bigint | null = null;
    for (let i = 0; i < txOuts.length; i++) {
      const was = o.outputs[i]!, now = txOuts[i]!;
      if (bytesToHex(now.script!) !== was.scriptHex.toLowerCase()) return no("outputs");
      const d = now.amount! - BigInt(was.value);
      if (raise === null && was.scriptHex.toLowerCase() === session) {
        if (d > coin) return no("outputs");
        raise = d;
      } else if (i === o.params.feeOutputIndex) {
        if (d > 0n || -d > BigInt(o.params.maxAdditionalFeeSat ?? 0)) return no("outputs");
      } else if (d !== 0n) {
        return no("outputs");
      }
    }
    if (raise === null) return no("outputs");
    if (coin - raise > BigInt(ceilingSat)) return no("fee");
    return { ok: true };
  } catch {
    return no("unreadable");
  }
}

/**
 * The rebuilt PSBT with the sender's final scripts from the Original copied onto the
 * sender's inputs as placeholders, for signers that accept only "every input mine or
 * finalized". Segwit sighashes do not commit to them; `checkReceiveSign` drops them.
 */
export function compatibilityCopy(rebuiltB64: string, originalPsbtB64: string): string {
  const finals = new Map(ins(fromB64(originalPsbtB64)).filter(isFinal).map(i => [outpointOf(i), finalsOf(i)]));
  const p = RawPSBTV0.decode(b64ToBytes(rebuiltB64));
  ins(fromB64(rebuiltB64)).forEach((inp, i) => {
    const f = finals.get(outpointOf(inp));
    if (f) Object.assign(p.inputs[i]!, f);
  });
  return toBase64(RawPSBTV0.encode(p));
}

/**
 * The signer's copy (PSBT base64/hex or a raw tx, Coldcard over QR) against `to_sign`: the
 * identical unsigned transaction and a valid SIGHASH_ALL (or taproot default) signature on
 * the own input. The result is `to_sign` with only the own input finalized (UTXO data plus
 * final scripts); every sender input stays as `to_sign` has it, so nothing the device put
 * there (placeholder finals, signatures) goes on.
 */
export function checkReceiveSign(
  toSignB64: string, returned: string, ownOutpoint: string,
): { ok: true; finalizedB64: string } | { ok: false; diffs: Sign2Mismatch[] } {
  const op = ownOutpoint.toLowerCase();
  const idx = ins(fromB64(toSignB64)).findIndex(i => outpointOf(i) === op);
  if (idx < 0) return { ok: false, diffs: ["inputs"] };
  const r = signedOwnFinals(toSignB64, returned, new Set([op]));
  if (!r.ok) return r;
  const p = RawPSBTV0.decode(b64ToBytes(toSignB64));
  const m = p.inputs[idx]!;
  // BIP174 finalizer: only the UTXO data stays next to the final scripts
  for (const k of Object.keys(m)) if (k !== "nonWitnessUtxo" && k !== "witnessUtxo") delete (m as Record<string, unknown>)[k];
  Object.assign(m, r.finals.get(idx)!);
  return { ok: true, finalizedB64: toBase64(RawPSBTV0.encode(p)) };
}
