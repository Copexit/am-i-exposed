/**
 * PSBT work on the sender's side of a Payjoin: what goes to the recipient (stripped
 * Original), what comes back (proposal: metadata rebuilt from the wallet, recipient
 * signatures verified), and the check of the copy signed at Sign 2.
 *
 * Money safety: the proposal comes from the recipient. Own inputs and outputs are
 * rebuilt from a whitelist (fields the recipient set on them never reach the signer),
 * own UTXO data must pay this wallet's derived key, and the Sign 2 copy must be the
 * proposal's exact unsigned transaction with every own input validly signed SIGHASH_ALL.
 */
import * as btc from "@scure/btc-signer";
import { RawPSBTV0 } from "@scure/btc-signer/psbt.js";
import { secp256k1, schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ripemd160 } from "@noble/hashes/legacy.js";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import { INPUT_VB } from "@/lib/analysis/coin-selection";
import type { PayjoinClaim, Party } from "@/lib/view/payjoin-claim";
import { dustLimit, isFingerprint, parseAny, parsePath, toBase64, walletPayment, type WalletKey } from "@/lib/wallet/psbt-builder";

/** Signed Original after stripping, binary: message A (7168 bytes padded) carries it as base64 plus parameters. */
export const PJ_MAX_ORIGINAL_BYTES = 5200;

export const RAW_OPTS = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true } as const;
export type TxIn = ReturnType<btc.Transaction["getInput"]>;
export type Prevout = { script: Uint8Array; amount: bigint };

export const b64ToBytes = (s: string) => Uint8Array.from(atob(s.trim()), c => c.charCodeAt(0));
export const fromB64 = (s: string) => btc.Transaction.fromPSBT(b64ToBytes(s), RAW_OPTS);
export const ins = (tx: btc.Transaction) => Array.from({ length: tx.inputsLength }, (_, i) => tx.getInput(i));
export const outs = (tx: btc.Transaction) => Array.from({ length: tx.outputsLength }, (_, i) => tx.getOutput(i));
export const outpointOf = (i: TxIn) => `${bytesToHex(i.txid!)}:${i.index}`;
export const same = (a?: Uint8Array, b?: Uint8Array) => !!a && !!b && bytesToHex(a) === bytesToHex(b);
const hash160 = (b: Uint8Array) => ripemd160(sha256(b));

const isP2wpkh = (s: Uint8Array) => s.length === 22 && s[0] === 0x00 && s[1] === 0x14;
const isP2tr = (s: Uint8Array) => s.length === 34 && s[0] === 0x51 && s[1] === 0x20;
export const isP2sh = (s: Uint8Array) => s.length === 23 && s[0] === 0xa9 && s[1] === 0x14 && s[22] === 0x87;
export const isWitnessProgram = (s: Uint8Array) =>
  s.length >= 4 && s.length <= 42 && (s[0] === 0x00 || (s[0]! >= 0x51 && s[0]! <= 0x60)) && s[1] === s.length - 2;

/** Previous output from witnessUtxo, else from nonWitnessUtxo (its txid was checked by the parser). */
export function prevoutOf(i: TxIn): Prevout | null {
  if (i.witnessUtxo) return { script: i.witnessUtxo.script, amount: i.witnessUtxo.amount };
  const o = i.nonWitnessUtxo?.outputs[i.index!];
  return o ? { script: o.script, amount: o.amount } : null;
}

/**
 * Previous output for an input whose UTXO data came from a peer: from nonWitnessUtxo when
 * present (its hash checked against the input's txid), and a witnessUtxo that disagrees
 * with it is refused. Without nonWitnessUtxo, the witnessUtxo. Null when neither is there.
 */
export function checkedPrevout(i: TxIn): Prevout | null {
  if (!i.nonWitnessUtxo) return prevoutOf(i);
  // Any version: a coin funded by a non-standard-version tx is still spendable and its txid verifiable
  const ptx = btc.Transaction.fromRaw(btc.RawTx.encode(i.nonWitnessUtxo), { ...RAW_OPTS, allowUnknownVersion: true });
  const o = ptx.id === bytesToHex(i.txid!) && i.index! < ptx.outputsLength ? ptx.getOutput(i.index!) : null;
  if (!o) throw new Error(`nonWitnessUtxo of ${outpointOf(i)} is not its previous transaction`);
  const prev = { script: o.script!, amount: o.amount! };
  if (i.witnessUtxo && (!same(i.witnessUtxo.script, prev.script) || i.witnessUtxo.amount !== prev.amount)) {
    throw new Error(`witnessUtxo of ${outpointOf(i)} differs from its previous transaction`);
  }
  return prev;
}

export type Finals = { finalScriptSig?: Uint8Array; finalScriptWitness?: Uint8Array[] };
export const isFinal = (i: TxIn) => !!i.finalScriptSig?.length || !!i.finalScriptWitness?.length;
export const finalsOf = (i: TxIn): Finals => ({
  ...(i.finalScriptSig?.length ? { finalScriptSig: i.finalScriptSig } : {}),
  ...(i.finalScriptWitness?.length ? { finalScriptWitness: i.finalScriptWitness } : {}),
});

// ---------- Original ----------

/**
 * What the recipient may see: no xpub, no derivation or key origin, no extension fields,
 * and no nonWitnessUtxo on segwit inputs (witnessUtxo stays). Same rules as the engine.
 */
export function stripForPayjoin(psbtB64: string): string {
  const p = RawPSBTV0.decode(b64ToBytes(psbtB64));
  delete p.global.xpub;
  delete p.global.proprietary;
  delete p.global.unknown;
  for (const i of p.inputs) {
    const segwit = !!i.witnessUtxo && (!!i.finalScriptWitness?.length || isWitnessProgram(i.witnessUtxo.script) || (!!i.redeemScript && isWitnessProgram(i.redeemScript)));
    if (segwit) delete i.nonWitnessUtxo;
    delete i.bip32Derivation;
    delete i.tapBip32Derivation;
    delete i.tapInternalKey;
    delete i.proprietary;
    delete i.unknown;
  }
  for (const o of p.outputs) {
    delete o.bip32Derivation;
    delete o.tapBip32Derivation;
    delete o.tapInternalKey;
    delete o.redeemScript;
    delete o.witnessScript;
    delete o.tapTree;
    delete o.proprietary;
    delete o.unknown;
  }
  return toBase64(RawPSBTV0.encode(p));
}

/**
 * The txid the proposal's Payjoin gets once signed, so a broadcast seen before Sign 2
 * was saved is still recognised. Txids exclude witnesses, but not scriptSigs: the
 * recipient's inputs keep their final scriptSig from the proposal, own inputs take the
 * one of the signed original (the redeem script push for P2SH-P2WPKH, empty for native
 * segwit; Sign 2 must sign the same unsigned transaction). Null when it cannot be known.
 */
export function payjoinTxidOf(proposalB64: string, originalTxHex: string): string | null {
  try {
    const orig = btc.Transaction.fromRaw(hexToBytes(originalTxHex), RAW_OPTS);
    const own = new Map(ins(orig).map(i => [outpointOf(i), i.finalScriptSig]));
    const tx = fromB64(proposalB64);
    for (let i = 0; i < tx.inputsLength; i++) {
      const inp = tx.getInput(i);
      if (isFinal(inp)) continue;
      const op = outpointOf(inp);
      // Neither finalized by the recipient nor one of ours: its scriptSig is unknown
      if (!own.has(op)) return null;
      const sig = own.get(op);
      if (sig?.length) tx.updateInput(i, { finalScriptSig: sig }, true);
    }
    return tx.id;
  } catch {
    return null;
  }
}

export type Sign2Mismatch = "inputs" | "outputs" | "locktime" | "version" | "sequence" | "unsigned-own-input" | "not-tx";

/** Differences between two unsigned transactions: outpoints in order, sequences, outputs (script, value) in order, locktime, version. */
function unsignedDiffs(a: btc.Transaction, b: btc.Transaction): Sign2Mismatch[] {
  const d: Sign2Mismatch[] = [];
  const ia = ins(a), ib = ins(b);
  if (ia.length !== ib.length || ia.some((x, i) => outpointOf(x) !== outpointOf(ib[i]!))) d.push("inputs");
  else if (ia.some((x, i) => x.sequence !== ib[i]!.sequence)) d.push("sequence");
  const oa = outs(a), ob = outs(b);
  if (oa.length !== ob.length || oa.some((x, i) => !same(x.script, ob[i]!.script) || x.amount !== ob[i]!.amount)) d.push("outputs");
  if (a.lockTime !== b.lockTime) d.push("locktime");
  if (a.version !== b.version) d.push("version");
  return d;
}

/**
 * A raw finalized tx (Coldcard over QR) back into the finalized PSBT of the unsigned
 * one: each input keeps its UTXO data and gets the tx's scriptSig/witness.
 */
export function rawToFinalizedPsbt(unsignedPsbtB64: string, rawTxHex: string): string {
  const raw = btc.Transaction.fromRaw(hexToBytes(rawTxHex.trim()), RAW_OPTS);
  if (unsignedDiffs(fromB64(unsignedPsbtB64), raw).length > 0) throw new Error("The signed transaction is not the one to sign");
  const p = RawPSBTV0.decode(b64ToBytes(unsignedPsbtB64));
  p.inputs.forEach((m, i) => {
    const r = raw.getInput(i);
    if (!isFinal(r)) throw new Error(`Input ${i} is not signed`);
    // BIP174 finalizer: only the UTXO data stays next to the final scripts
    for (const k of Object.keys(m)) if (k !== "nonWitnessUtxo" && k !== "witnessUtxo") delete (m as Record<string, unknown>)[k];
    Object.assign(m, finalsOf(r));
  });
  return toBase64(RawPSBTV0.encode(p));
}

/**
 * Upper bound of the stripped signed Original in bytes. Outputs are sized as 34-byte
 * scripts, signatures as 72 bytes. P2PKH keeps the whole previous transaction
 * (size unknown here): Infinity, P2PKH wallets pay normally.
 */
export function estimateSignedOriginalBytes(nIn: number, nOut: number, scriptType: ScriptType): number {
  // per input: unsigned-tx entry 41 + witnessUtxo record + final record(s) + map separator 1
  const perInput = { p2wpkh: 41 + 34 + 111 + 1, p2tr: 41 + 46 + 70 + 1, "p2sh-p2wpkh": 41 + 35 + 111 + 26 + 1, p2pkh: Infinity }[scriptType];
  // magic 5, tx record key 2 + length 3, version 4, counts 3 + 3, locktime 4, separator 1
  return 25 + nIn * perInput + nOut * (43 + 1);
}

// ---------- Proposal ----------

/** An own coin of the Original: outpoint, derivation, and its value in sats as the wallet knows it. */
export interface OwnInput { outpoint: string; chain: 0 | 1; index: number; value: number }

/**
 * The proposal as a signer needs it. Own inputs are rebuilt from the wallet only
 * (derivation, UTXO data checked against the derived script, redeemScript), the change
 * output found by script regains its derivation, other outputs carry nothing, and the
 * account xpub goes in PSBT_GLOBAL_XPUB. Recipient inputs must be finalized and carry
 * UTXO data (witnessUtxo derived from nonWitnessUtxo when absent: taproot signers need
 * every prevout). `key` must carry the fingerprint and account path (as given at build).
 */
export function rebuildMetadata(proposalB64: string, key: WalletKey, own: OwnInput[], changeIndex: number | null, prevTxHex: Map<string, string>): string {
  const origin = keyOrigin(key);
  const prop = fromB64(proposalB64);
  const ownBy = new Map(own.map(o => [o.outpoint, o]));
  const tx = new btc.Transaction({ version: prop.version, lockTime: prop.lockTime, ...RAW_OPTS });
  // Final scripts go in after every input and output: a signed input freezes the transaction.
  const finals: [number, Finals][] = [];
  let found = 0;
  for (const inp of ins(prop)) {
    const op = outpointOf(inp);
    const base = { txid: inp.txid!, index: inp.index!, sequence: inp.sequence! };
    const mine = ownBy.get(op);
    if (!mine) {
      if (!isFinal(inp)) throw new Error(`Recipient input ${op} is not finalized`);
      const prev = prevoutOf(inp);
      if (!prev) throw new Error(`Recipient input ${op} has no UTXO data`);
      // witnessUtxo only for segwit spends (legacy P2PKH keeps nonWitnessUtxo alone)
      const segwit = isWitnessProgram(prev.script) || !!inp.finalScriptWitness?.length;
      if (!segwit && !inp.nonWitnessUtxo) throw new Error(`Recipient input ${op} has no UTXO data`);
      finals.push([tx.addInput({ ...base, ...(segwit ? { witnessUtxo: prev } : {}), ...(inp.nonWitnessUtxo ? { nonWitnessUtxo: inp.nonWitnessUtxo } : {}) }), finalsOf(inp)]);
      continue;
    }
    found++;
    tx.addInput({ ...base, ...ownInputFields(key, origin, mine, inp, prevTxHex) });
  }
  if (found !== own.length) throw new Error("An own input is missing from the proposal");

  const change = changeIndex === null ? null : walletPayment(key, 1, changeIndex);
  let changeFound = false;
  for (const o of outs(prop)) {
    const i = tx.addOutput({ script: o.script!, amount: o.amount! });
    if (!change || changeFound || !same(o.script, change.pay.script)) continue;
    changeFound = true;
    tx.updateOutput(i, ownOutputFields(key, origin, change.pub, 1, changeIndex!));
  }
  if (change && !changeFound) throw new Error("The change output is missing from the proposal");
  for (const [i, f] of finals) tx.updateInput(i, f, true);
  setGlobalXpub(tx, key, origin);
  return toBase64(tx.toPSBT(0));
}

// ---------- Rebuild helpers (shared with the receive side) ----------

export type KeyOrigin = { fingerprint: number; account: number[] };
type Der = { fingerprint: number; path: number[] };
type Bip32 = [Uint8Array, Der][];
type TapBip32 = [Uint8Array, { hashes: Uint8Array[]; der: Der }][];

/** The key's fingerprint and account path (as given at build), checked against the key's depth. */
export function keyOrigin(key: WalletKey): KeyOrigin {
  const fp = (key.fingerprint ?? "").toLowerCase();
  const account = parsePath(key.accountPath ?? "");
  if (!isFingerprint(fp)) throw new Error("no-fingerprint");
  if (!account || account.length !== key.hdKey.depth) throw new Error("bad-path");
  return { fingerprint: parseInt(fp, 16), account };
}

const derOf = (o: KeyOrigin, chain: 0 | 1, index: number): Der => ({ fingerprint: o.fingerprint, path: [...o.account, chain, index] });

/**
 * A wallet input's signer fields, from the wallet only: derivation, UTXO data checked
 * against the derived script and the wallet's amount (the previous tx, hash checked, wins
 * over what the PSBT says), redeemScript. Non-taproot inputs need the previous tx.
 */
export function ownInputFields(key: WalletKey, origin: KeyOrigin, mine: OwnInput, inp: TxIn, prevTxHex: Map<string, string>): Parameters<btc.Transaction["addInput"]>[0] {
  const op = outpointOf(inp);
  const { pub, pay } = walletPayment(key, mine.chain, mine.index);
  const hex = prevTxHex.get(bytesToHex(inp.txid!));
  let prevTx = inp.nonWitnessUtxo;
  let prev = checkedPrevout(inp);
  if (hex) {
    const ptx = btc.Transaction.fromRaw(hexToBytes(hex), RAW_OPTS);
    if (ptx.id !== bytesToHex(inp.txid!) || inp.index! >= ptx.outputsLength) throw new Error(`prev-tx ${op}`);
    prevTx = btc.RawTx.decode(hexToBytes(hex));
    const o = ptx.getOutput(inp.index!);
    prev = { script: o.script!, amount: o.amount! };
  }
  if (!prev || !same(prev.script, pay.script)) throw new Error(`Own input ${op} does not pay this wallet's key`);
  // A changed amount would mislead the device's fee display (and the Check summary).
  if (prev.amount !== BigInt(mine.value)) throw new Error(`Own input ${op} amount differs from the wallet's coin`);
  if (key.scriptType === "p2tr") {
    const xonly = pub.subarray(1);
    return { witnessUtxo: prev, tapInternalKey: xonly, tapBip32Derivation: [[xonly, { hashes: [], der: derOf(origin, mine.chain, mine.index) }]] as TapBip32 };
  }
  if (!prevTx) throw new Error(`prev-tx ${op} missing`);
  return {
    nonWitnessUtxo: prevTx,
    ...(key.scriptType === "p2pkh" ? {} : { witnessUtxo: prev }),
    ...(key.scriptType === "p2sh-p2wpkh" ? { redeemScript: (pay as { redeemScript: Uint8Array }).redeemScript } : {}),
    bip32Derivation: [[pub, derOf(origin, mine.chain, mine.index)]] as Bip32,
  };
}

/** A wallet output's signer fields: its derivation (and redeemScript for P2SH-P2WPKH). */
export function ownOutputFields(key: WalletKey, origin: KeyOrigin, pub: Uint8Array, chain: 0 | 1, index: number) {
  return key.scriptType === "p2tr"
    ? { tapInternalKey: pub.subarray(1), tapBip32Derivation: [[pub.subarray(1), { hashes: [], der: derOf(origin, chain, index) }]] as TapBip32 }
    : { bip32Derivation: [[pub, derOf(origin, chain, index)]] as Bip32, ...(key.scriptType === "p2sh-p2wpkh" ? { redeemScript: btc.p2wpkh(pub).script } : {}) };
}

/** The account xpub in PSBT_GLOBAL_XPUB. */
export function setGlobalXpub(tx: btc.Transaction, key: WalletKey, origin: KeyOrigin): void {
  const k = key.hdKey;
  (tx as unknown as { global: { xpub?: unknown[] } }).global.xpub = [[{
    version: key.network === "mainnet" ? 0x0488b21e : 0x043587cf,
    depth: k.depth, parentFingerprint: k.parentFingerprint, childNumber: k.index,
    chainCode: k.chainCode!, publicKey: k.publicKey!,
  }, { fingerprint: origin.fingerprint, path: origin.account }]];
}

// ---------- Signatures ----------

export type RecipientSigCheck = { index: number; result: "valid" | "invalid" | "unchecked" };

const SIGHASH_TYPES = new Set([0x01, 0x02, 0x03, 0x81, 0x82, 0x83]);

/**
 * Verifies input `i` of `tx` from its final scriptSig/witness: P2WPKH and P2SH-P2WPKH
 * (BIP143), P2TR key path (BIP341, needs every prevout). Returns the sighash type used.
 */
function checkSig(tx: btc.Transaction, i: number, prevouts: (Prevout | null)[]): { result: RecipientSigCheck["result"]; hashType?: number } {
  const inp = tx.getInput(i);
  const p = prevouts[i];
  if (!p) return { result: "unchecked" };
  const wit = inp.finalScriptWitness ?? [];
  const ss = inp.finalScriptSig ?? new Uint8Array();
  try {
    let program = p.script;
    if (isP2sh(p.script)) {
      // P2SH-P2WPKH: the scriptSig is exactly the push of the 22-byte witness program
      if (!(ss.length === 23 && ss[0] === 0x16 && isP2wpkh(ss.subarray(1)))) return { result: "unchecked" };
      program = ss.subarray(1);
      if (!same(hash160(program), p.script.subarray(2, 22))) return { result: "invalid" };
    } else if (!isP2wpkh(program) && !isP2tr(program)) {
      return { result: "unchecked" };
    } else if (ss.length) {
      return { result: "invalid" };
    }
    if (isP2wpkh(program)) {
      const [sig, pub] = wit;
      if (wit.length !== 2 || !sig || sig.length < 9 || pub?.length !== 33) return { result: "invalid" };
      if (!same(hash160(pub), program.subarray(2))) return { result: "invalid" };
      const hashType = sig[sig.length - 1]!;
      if (!SIGHASH_TYPES.has(hashType)) return { result: "invalid" };
      const scriptCode = btc.OutScript.encode({ type: "pkh", hash: program.subarray(2) });
      const h = tx.preimageWitnessV0(i, scriptCode, hashType, p.amount);
      const ok = secp256k1.verify(sig.subarray(0, -1), h, pub, { prehash: false, format: "der", lowS: true });
      return { result: ok ? "valid" : "invalid", hashType };
    }
    // P2TR: one witness element is the key path; script path or annex is left to the network
    if (wit.length === 0) return { result: "invalid" };
    if (wit.length !== 1) return { result: "unchecked" };
    const sig = wit[0]!;
    let hashType: number;
    if (sig.length === 64) hashType = 0x00;
    else if (sig.length === 65 && SIGHASH_TYPES.has(sig[64]!)) hashType = sig[64]!;
    else return { result: "invalid" };
    if (prevouts.some(x => !x)) return { result: "unchecked" };
    const all = prevouts as Prevout[];
    const msg = tx.preimageWitnessV1(i, all.map(x => x.script), hashType, all.map(x => x.amount));
    return { result: schnorr.verify(sig.subarray(0, 64), msg, program.subarray(2)) ? "valid" : "invalid", hashType };
  } catch {
    return { result: "invalid" };
  }
}

/** Recipient inputs' signatures, checked locally. Other script types: `unchecked` (the network checks them). */
export function verifyRecipientInputs(proposalB64: string, ownOutpoints: Set<string>): RecipientSigCheck[] {
  const tx = fromB64(proposalB64);
  const all = ins(tx);
  const prevouts = all.map(prevoutOf);
  return all.flatMap((inp, index) => (ownOutpoints.has(outpointOf(inp)) ? [] : [{ index, result: checkSig(tx, index, prevouts).result }]));
}

// ---------- Sign 2 ----------

/** An own input's final scripts from the signed copy: already final, or a single-sig P2WPKH / P2SH-P2WPKH / P2TR key-path signature. */
function ownFinals(r: TxIn, prev: Prevout | null, redeem?: Uint8Array): Finals | null {
  if (isFinal(r)) return finalsOf(r);
  if (!prev) return null;
  if (isP2tr(prev.script)) return r.tapKeySig ? { finalScriptWitness: [r.tapKeySig] } : null;
  if (r.partialSig?.length !== 1) return null;
  const [pub, sig] = r.partialSig[0]!;
  if (isP2wpkh(prev.script)) return { finalScriptWitness: [sig, pub] };
  if (isP2sh(prev.script) && redeem && isP2wpkh(redeem)) return { finalScriptSig: btc.Script.encode([redeem]), finalScriptWitness: [sig, pub] };
  return null;
}

/**
 * The own inputs' final scripts from a signed copy (PSBT base64/hex or raw tx), checked
 * against the PSBT that was signed (it must carry every prevout): the unsigned transaction
 * must be identical and every own input must carry a valid SIGHASH_ALL (or taproot default)
 * signature. Nothing else of the returned copy is used.
 */
export function signedOwnFinals(
  proposalB64: string, returned: string, ownOutpoints: Set<string>,
): { ok: true; finals: Map<number, Finals> } | { ok: false; diffs: Sign2Mismatch[] } {
  const prop = fromB64(proposalB64);
  const ret = parseAny(returned);
  if (!ret) return { ok: false, diffs: ["not-tx"] };
  const diffs = unsignedDiffs(prop, ret);
  if (diffs.length > 0) return { ok: false, diffs };

  const pIns = ins(prop), rIns = ins(ret);
  // Prevouts come from the proposal only: the returned copy's UTXO data is not trusted.
  const prevouts = pIns.map(prevoutOf);
  if (prevouts.some(p => !p)) return { ok: false, diffs: ["inputs"] };
  // Segwit sighashes commit to no other input's final scripts: own finals alone are enough to verify.
  const tx = new btc.Transaction({ version: prop.version, lockTime: prop.lockTime, ...RAW_OPTS });
  for (const p of pIns) tx.addInput({ txid: p.txid!, index: p.index!, sequence: p.sequence! });
  for (const o of outs(prop)) tx.addOutput({ script: o.script!, amount: o.amount! });
  const finals = new Map<number, Finals>();
  let unsigned = false;
  pIns.forEach((p, i) => {
    if (!ownOutpoints.has(outpointOf(p))) return;
    const f = ownFinals(rIns[i]!, prevouts[i]!, rIns[i]!.redeemScript ?? p.redeemScript);
    if (f) finals.set(i, f);
    else unsigned = true;
  });
  finals.forEach((f, i) => tx.updateInput(i, f, true));
  // SIGHASH_NONE/SINGLE/ANYONECANPAY on an own input would let others change the transaction.
  if (!unsigned) unsigned = [...finals.keys()].some(i => {
    const c = checkSig(tx, i, prevouts);
    return c.result !== "valid" || (c.hashType !== 0x00 && c.hashType !== 0x01);
  });
  return unsigned ? { ok: false, diffs: ["unsigned-own-input"] } : { ok: true, finals };
}

/**
 * The copy returned at Sign 2 (PSBT base64/hex or raw tx) against the proposal that was
 * signed (pass the rebuilt one: it has every prevout). The unsigned transaction must be
 * identical; every own input must carry a valid SIGHASH_ALL (or taproot default)
 * signature; recipient final scripts always come from the proposal.
 */
export function checkSign2(
  proposalB64: string, returned: string, ownOutpoints: Set<string>, _network: BitcoinNetwork,
): { ok: true; finalTxHex: string } | { ok: false; diffs: Sign2Mismatch[] } {
  const own = signedOwnFinals(proposalB64, returned, ownOutpoints);
  if (!own.ok && own.diffs[0] !== "unsigned-own-input") return own;
  const prop = fromB64(proposalB64);
  const pIns = ins(prop);
  const diffs: Sign2Mismatch[] = pIns.some(p => !ownOutpoints.has(outpointOf(p)) && !isFinal(p)) ? ["inputs"] : [];
  if (!own.ok) diffs.push(...own.diffs);
  if (diffs.length > 0 || !own.ok) return { ok: false, diffs };
  const final = new btc.Transaction({ version: prop.version, lockTime: prop.lockTime, ...RAW_OPTS });
  for (const p of pIns) final.addInput({ txid: p.txid!, index: p.index!, sequence: p.sequence! });
  for (const o of outs(prop)) final.addOutput({ script: o.script!, amount: o.amount! });
  pIns.forEach((p, i) => {
    const f = own.finals.get(i) ?? finalsOf(p);
    if (f.finalScriptSig || f.finalScriptWitness) final.updateInput(i, f, true);
  });
  return { ok: true, finalTxHex: bytesToHex(final.toBytes(true, true)) };
}

// ---------- Claim and fee ----------

/**
 * Who owns what in the proposal, from the session: original outpoints are the sender's;
 * an output whose script is an original non-payment output is the sender's, the rest
 * the recipient's. `paymentScriptHex` is the payment output script of the Original
 * (scripts alone cannot tell payment from change).
 */
export function claimFromSession(originalTxHex: string, proposalB64: string, paymentScriptHex: string): PayjoinClaim {
  const orig = btc.Transaction.fromRaw(hexToBytes(originalTxHex.trim()), RAW_OPTS);
  const prop = fromB64(proposalB64);
  const origOps = new Set(ins(orig).map(outpointOf));
  const pay = paymentScriptHex.toLowerCase();
  const senderScripts = new Set(outs(orig).map(o => bytesToHex(o.script!)).filter(s => s !== pay));
  return {
    inputs: ins(prop).map((i): Party => (origOps.has(outpointOf(i)) ? "s" : "r")),
    outputs: outs(prop).map((o): Party => (senderScripts.has(bytesToHex(o.script!)) ? "s" : "r")),
  };
}

/**
 * The signed Original's own fee rate in sat/vB, floored to the sat/kwu the engine sends.
 * The minimum fee rate given to the recipient must not be above it: the recipient takes
 * that rate for its input out of the fee help, and the sender's own check allows only the
 * Original's rate (the plan's rate can be a little higher than what the Original pays).
 */
export function originalFeeRate(signedB64: string): number {
  const tx = fromB64(signedB64);
  let fee = 0n;
  for (const i of ins(tx)) {
    const p = prevoutOf(i);
    if (!p) throw new Error(`No previous output for ${outpointOf(i)}`);
    fee += p.amount;
  }
  for (const o of outs(tx)) fee -= o.amount!;
  return Math.floor((Number(fee) * 1000) / tx.weight) / 250;
}

/** INPUT_VB key of a script type. */
export const vbKey = (t: ScriptType): keyof typeof INPUT_VB => (t === "p2sh-p2wpkh" ? "p2sh" : t);

/**
 * Most the recipient may take from the change for their input: the fee of one input of
 * their type (floored to whole sats), never leaving the change below dust. 0 without change.
 */
export function feeContribution(change: number | null, changeAddress: string | null, feeRate: number, recipientType: ScriptType): number {
  if (change === null || changeAddress === null) return 0;
  return Math.max(0, Math.min(Math.floor(feeRate * INPUT_VB[vbKey(recipientType)]), change - dustLimit(changeAddress)));
}

// ---------- Hand-off ----------

/** Previous outputs by outpoint: the UTXO data of a PSBT's inputs. */
export function prevoutsOfPsbt(psbtB64: string): Map<string, Prevout> {
  const m = new Map<string, Prevout>();
  for (const i of ins(fromB64(psbtB64))) {
    const p = prevoutOf(i);
    if (p) m.set(outpointOf(i), p);
  }
  return m;
}

/** Previous outputs by outpoint: every output of the given raw transactions. */
export function prevoutsOfTxs(rawHexes: readonly string[]): Map<string, Prevout> {
  const m = new Map<string, Prevout>();
  for (const hex of rawHexes) {
    const tx = btc.Transaction.fromRaw(hexToBytes(hex.trim()), RAW_OPTS);
    outs(tx).forEach((o, i) => m.set(`${tx.id}:${i}`, { script: o.script!, amount: o.amount! }));
  }
  return m;
}

/**
 * A finalized raw transaction as the finalized PSBT the normal send path takes, with
 * witnessUtxo on every input: the local result knows every prevout and the fee without
 * a backend lookup. Throws when an input's previous output is not in `prevouts`.
 */
export function finalizedPsbt(rawTxHex: string, prevouts: ReadonlyMap<string, Prevout>): string {
  const raw = btc.Transaction.fromRaw(hexToBytes(rawTxHex.trim()), RAW_OPTS);
  const tx = new btc.Transaction({ version: raw.version, lockTime: raw.lockTime, ...RAW_OPTS });
  const finals = ins(raw).map(i => {
    const prev = prevouts.get(outpointOf(i));
    if (!prev) throw new Error(`No previous output for ${outpointOf(i)}`);
    if (!isFinal(i)) throw new Error(`Input ${outpointOf(i)} is not signed`);
    tx.addInput({ txid: i.txid!, index: i.index!, sequence: i.sequence!, witnessUtxo: prev });
    return finalsOf(i);
  });
  for (const o of outs(raw)) tx.addOutput({ script: o.script!, amount: o.amount! });
  finals.forEach((f, i) => tx.updateInput(i, f, true));
  return toBase64(tx.toPSBT(0));
}
