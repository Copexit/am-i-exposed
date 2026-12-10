/**
 * Unsigned PSBT from a coin-selection plan, for a watch-only single-sig wallet,
 * and the check that a signed copy is still that transaction.
 *
 * Signers recognize their coins by master fingerprint + derivation path, so
 * every input and the change output carry both (BIP32 / BIP371 derivations),
 * plus the account xpub in PSBT_GLOBAL_XPUB. Non-taproot inputs also carry the
 * full previous transaction (hardware signers check amounts against it).
 * Keys never enter this module: it only reads the account xpub.
 */
import * as btc from "@scure/btc-signer";
import type { HDKey } from "@scure/bip32";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes, bytesToHex } from "@/lib/bitcoin/hex";
import { accountPathOf, parseXpub, type ScriptType } from "@/lib/bitcoin/descriptor";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";

const HARDENED = 0x80000000;
/** BIP125: replaceable, and lets nLockTime apply */
export const RBF_SEQUENCE = 0xfffffffd;
const RAW_OPTS = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true } as const;

export const btcNetwork = (n: BitcoinNetwork | "mainnet" | "testnet") => (n === "mainnet" ? btc.NETWORK : btc.TEST_NETWORK);

// ---------- Wallet key ----------

/** The account key of a single-sig wallet plus its key origin, as signers need it. */
export interface WalletKey {
  hdKey: HDKey;
  scriptType: ScriptType;
  network: "mainnet" | "testnet";
  /** Master fingerprint, 8 lowercase hex; null when the wallet was imported as a bare xpub */
  fingerprint: string | null;
  /** Account path as "m/84'/0'/0'"; null when unknown */
  accountPath: string | null;
  /** The path is the standard one guessed from the key depth and type, not given by a key origin */
  accountPathGuessed: boolean;
}

/** The wallet as scanned (its input string and the script type it was scanned as). */
export function walletKey(query: string, scriptType: ScriptType): WalletKey {
  const parsed = parseXpub(query, scriptType);
  return {
    hdKey: parsed.hdKey,
    scriptType: parsed.scriptType,
    network: parsed.network,
    fingerprint: parsed.fingerprint ?? null,
    accountPath: accountPathOf(parsed) ?? null,
    accountPathGuessed: !parsed.origin,
  };
}

export const isFingerprint = (s: string) => /^[0-9a-fA-F]{8}$/.test(s.trim());

/** "m/84'/0'/0'" (or h) -> BIP32 indexes; null when malformed. */
export function parsePath(path: string): number[] | null {
  const m = path.trim().replace(/^m/, "");
  if (m === "") return [];
  if (!/^(\/\d+['hH]?)+$/.test(m)) return null;
  const out = m.slice(1).split("/").map(p => {
    const hard = /['hH]$/.test(p);
    const n = parseInt(p, 10);
    return n >= HARDENED ? NaN : hard ? n + HARDENED : n;
  });
  return out.some(Number.isNaN) ? null : out;
}

// ---------- Scripts ----------

export function walletPayment(key: WalletKey, chain: 0 | 1, index: number) {
  const child = key.hdKey.deriveChild(chain).deriveChild(index);
  if (!child.publicKey) throw new Error(`Failed to derive ${chain}/${index}`);
  const pub = child.publicKey;
  const net = btcNetwork(key.network);
  switch (key.scriptType) {
    case "p2wpkh": return { pub, pay: btc.p2wpkh(pub, net) };
    case "p2pkh": return { pub, pay: btc.p2pkh(pub, net) };
    case "p2sh-p2wpkh": return { pub, pay: btc.p2sh(btc.p2wpkh(pub, net), net) };
    case "p2tr": return { pub, pay: btc.p2tr(pub.subarray(1), undefined, net) };
  }
}

// ---------- Build ----------

export interface DraftCoin {
  txid: string;
  vout: number;
  value: number;
  address: string;
  chain: 0 | 1;
  index: number;
  /** Raw previous transaction, required for non-taproot inputs */
  prevTxHex?: string;
}

export interface DraftOutput {
  /** Canonical (lowercase bech32) address, for display */
  address: string;
  /** Output script, hex: what the signed copy is compared with */
  script: string;
  value: number;
  /** Change back to this wallet, with its chain index */
  changeIndex?: number;
}

export interface Draft {
  /** Outpoints, in transaction order */
  inputs: { txid: string; vout: number; value: number }[];
  outputs: DraftOutput[];
  fee: number;
  lockTime: number;
}

export interface BuildRequest {
  key: WalletKey;
  /** Overrides key.fingerprint (asked for when the wallet is a bare xpub) */
  fingerprint?: string;
  /** Overrides key.accountPath */
  accountPath?: string;
  coins: DraftCoin[];
  recipient: string;
  amount: number;
  /** null: no change output (the leftover goes to the fee) */
  change: { value: number; index: number } | null;
  /** Fee the plan was reviewed with: the built transaction must pay exactly this */
  fee: number;
  lockTime: number;
  /** Random source for the shuffles (tests pass a fixed one) */
  random?: (n: number) => number;
}

export class PsbtBuildError extends Error {
  constructor(public reason: "no-fingerprint" | "bad-path" | "address-mismatch" | "prev-tx" | "fee-mismatch" | "dust" | "recipient", detail?: string) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = "PsbtBuildError";
  }
}

/** Uniform random integer in [0, n) from the platform CSPRNG. */
export function cryptoRandom(n: number): number {
  const max = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf); while (buf[0]! >= max);
  return buf[0]! % n;
}

function shuffle<T>(list: T[], random: (n: number) => number): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** Anti-fee-sniping (as Bitcoin Core): the tip height, or 10% of the time up to 99 blocks lower. */
export function antiSnipingLockTime(tip: number, random: (n: number) => number = cryptoRandom): number {
  return random(10) === 0 ? Math.max(0, tip - random(100)) : tip;
}

/** Smallest output a node relays without the dust rule (3 sat/vB of spend + output cost, rounded as Core). */
export function dustLimit(address: string): number {
  if (/^(bc1p|tb1p|bcrt1p)/i.test(address)) return 330;
  // v0: P2WPKH (42-44 characters) 294, P2WSH (62-64) 330
  if (/^(bc1q|tb1q|bcrt1q)/i.test(address)) return address.length > 50 ? 330 : 294;
  if (/^[3H2]/.test(address)) return 540;
  return 546;
}

export function buildPsbt(req: BuildRequest): { psbt: Uint8Array; draft: Draft } {
  const { key, recipient, amount, change, lockTime } = req;
  const random = req.random ?? cryptoRandom;
  const net = btcNetwork(key.network);
  const fpHex = (req.fingerprint ?? key.fingerprint ?? "").trim().toLowerCase();
  if (!isFingerprint(fpHex)) throw new PsbtBuildError("no-fingerprint");
  const fingerprint = parseInt(fpHex, 16);
  const account = parsePath(req.accountPath ?? key.accountPath ?? "");
  if (!account || account.length !== key.hdKey.depth) throw new PsbtBuildError("bad-path");

  let payTo: string;
  try { payTo = btc.Address(net).encode(btc.Address(net).decode(recipient.trim())); } catch { throw new PsbtBuildError("recipient"); }
  if (amount < dustLimit(payTo)) throw new PsbtBuildError("dust", "payment");
  const scriptOf = (address: string) => bytesToHex(btc.OutScript.encode(btc.Address(net).decode(address)));

  const inputTotal = req.coins.reduce((s, c) => s + c.value, 0);
  const changeValue = change?.value ?? 0;
  if (inputTotal - amount - changeValue !== req.fee) throw new PsbtBuildError("fee-mismatch", `${inputTotal - amount - changeValue} != ${req.fee}`);

  const tx = new btc.Transaction({ version: 2, lockTime });
  const der = (chain: 0 | 1, index: number) => ({ fingerprint, path: [...account, chain, index] });

  for (const coin of shuffle(req.coins, random)) {
    const { pub, pay } = walletPayment(key, coin.chain, coin.index);
    // The key derived from the xpub must produce the coin's address: never trust a cached address alone.
    if (pay.address !== coin.address) throw new PsbtBuildError("address-mismatch", `${coin.txid}:${coin.vout}`);
    const witnessUtxo = { script: pay.script, amount: BigInt(coin.value) };
    if (key.scriptType === "p2tr") {
      const xonly = pub.subarray(1);
      tx.addInput({
        txid: coin.txid, index: coin.vout, sequence: RBF_SEQUENCE, witnessUtxo,
        tapInternalKey: xonly,
        tapBip32Derivation: [[xonly, { hashes: [], der: der(coin.chain, coin.index) }]],
      });
      continue;
    }
    if (!coin.prevTxHex) throw new PsbtBuildError("prev-tx", `${coin.txid} missing`);
    const prev = hexToBytes(coin.prevTxHex);
    const prevTx = btc.Transaction.fromRaw(prev, RAW_OPTS);
    // A backend could serve another transaction: its hash must be the txid, its output this coin.
    const out = prevTx.id === coin.txid && coin.vout < prevTx.outputsLength ? prevTx.getOutput(coin.vout) : null;
    if (!out || out.amount !== BigInt(coin.value) || !out.script || bytesToHex(out.script) !== bytesToHex(pay.script)) {
      throw new PsbtBuildError("prev-tx", `${coin.txid}:${coin.vout}`);
    }
    tx.addInput({
      txid: coin.txid, index: coin.vout, sequence: RBF_SEQUENCE,
      nonWitnessUtxo: prev,
      ...(key.scriptType === "p2pkh" ? {} : { witnessUtxo }),
      ...(key.scriptType === "p2sh-p2wpkh" ? { redeemScript: (pay as { redeemScript: Uint8Array }).redeemScript } : {}),
      bip32Derivation: [[pub, der(coin.chain, coin.index)]],
    });
  }

  const outputs: DraftOutput[] = [{ address: payTo, script: scriptOf(payTo), value: amount }];
  if (change) {
    const { pay } = walletPayment(key, 1, change.index);
    if (change.value < dustLimit(pay.address!)) throw new PsbtBuildError("dust", "change");
    outputs.push({ address: pay.address!, script: bytesToHex(pay.script), value: change.value, changeIndex: change.index });
  }
  const ordered = shuffle(outputs, random);
  for (const o of ordered) {
    const i = tx.addOutputAddress(o.address, BigInt(o.value), net);
    if (o.changeIndex === undefined) continue;
    const { pub } = walletPayment(key, 1, o.changeIndex);
    tx.updateOutput(i, key.scriptType === "p2tr"
      ? { tapInternalKey: pub.subarray(1), tapBip32Derivation: [[pub.subarray(1), { hashes: [], der: der(1, o.changeIndex) }]] }
      : { bip32Derivation: [[pub, der(1, o.changeIndex)]], ...(key.scriptType === "p2sh-p2wpkh" ? { redeemScript: btc.p2wpkh(pub, net).script } : {}) });
  }

  if (tx.fee !== BigInt(req.fee)) throw new PsbtBuildError("fee-mismatch", String(tx.fee));

  // PSBT_GLOBAL_XPUB: the account xpub (standard xpub/tpub version bytes) with its origin.
  const k = key.hdKey;
  (tx as unknown as { global: { xpub?: unknown[] } }).global.xpub = [[{
    version: key.network === "mainnet" ? 0x0488b21e : 0x043587cf,
    depth: k.depth, parentFingerprint: k.parentFingerprint, childNumber: k.index,
    chainCode: k.chainCode!, publicKey: k.publicKey!,
  }, { fingerprint, path: account }]];

  const draft: Draft = {
    inputs: Array.from({ length: tx.inputsLength }, (_, i) => {
      const inp = tx.getInput(i);
      const txid = bytesToHex(inp.txid!);
      return { txid, vout: inp.index!, value: req.coins.find(c => c.txid === txid && c.vout === inp.index)!.value };
    }),
    outputs: ordered,
    fee: req.fee,
    lockTime,
  };
  return { psbt: tx.toPSBT(0), draft };
}

// ---------- Change address ----------

/** Next change index: one past the highest change address used on chain (or in the mempool) or reserved by an earlier draft. */
/** Unused change addresses a wallet may have in a row and still be found by a rescan (the common default gap). */
export const CHANGE_GAP = 20;

/**
 * Reservations past the gap are ignored, so a session of abandoned drafts never pushes
 * change beyond what this app's rescan or another wallet with the default gap would find.
 */
export function nextChangeIndex(infos: readonly WalletAddressInfo[], reserved: readonly number[] = []): number {
  let max = -1;
  for (const i of infos) {
    if (!i.derived.isChange) continue;
    const d = i.addressData;
    const used = d ? d.chain_stats.tx_count + d.mempool_stats.tx_count > 0 : i.txs.length > 0;
    if (used) max = Math.max(max, i.derived.index);
  }
  const used = max;
  for (const r of reserved) if (r < used + CHANGE_GAP) max = Math.max(max, r);
  return max + 1;
}

/** The address a change index pays to, derived from the xpub. */
export const changeAddress = (key: WalletKey, index: number) => walletPayment(key, 1, index).pay.address!;

/** Whether an address belongs to this wallet within the scanned addresses. */
export const isOwnAddress = (infos: readonly WalletAddressInfo[], address: string) => {
  const a = address.trim().toLowerCase();
  return infos.some(i => i.derived.address.toLowerCase() === a);
};

/**
 * Change indexes handed to drafts in this session, per wallet: two drafts never
 * pay change to one address. Memory only: an unused reserved address on chain is
 * just an unused address, and a broadcast one shows as used after a refresh.
 */
const reservations = new Map<string, number[]>();
export const walletId = (key: WalletKey) => bytesToHex(sha256(new TextEncoder().encode(`${key.hdKey.publicExtendedKey}:${key.scriptType}`))).slice(0, 16);
export const reservedChange = (key: WalletKey) => reservations.get(walletId(key)) ?? [];
export function reserveChange(key: WalletKey, index: number) {
  const id = walletId(key);
  reservations.set(id, [...(reservations.get(id) ?? []), index]);
}

// ---------- Signed copy check ----------

export type Mismatch =
  | { kind: "not-psbt" }
  | { kind: "inputs" }
  | { kind: "output-count"; expected: number; got: number }
  | { kind: "output"; index: number; expected: DraftOutput; got: { address: string; value: number } }
  | { kind: "locktime"; expected: number; got: number }
  | { kind: "sequence" }
  | { kind: "version" };

/** Transaction of a PSBT (base64 or hex) or raw signed tx hex; null when neither. */
export function parseAny(text: string): btc.Transaction | null {
  const t = text.trim();
  try {
    if (t.startsWith("cHNidP")) return btc.Transaction.fromPSBT(Uint8Array.from(atob(t), c => c.charCodeAt(0)), RAW_OPTS);
    if (/^70736274ff/i.test(t)) return btc.Transaction.fromPSBT(hexToBytes(t), RAW_OPTS);
    if (/^[0-9a-f]+$/i.test(t) && t.length % 2 === 0) return btc.Transaction.fromRaw(hexToBytes(t), RAW_OPTS);
  } catch { /* not a transaction */ }
  return null;
}

/**
 * Differences between the draft and a signed copy (PSBT or raw tx). Empty: same
 * inputs in the same order, same outputs (address and amount, same order), same
 * locktime, version and sequences, so the fee is the draft's too.
 */
export function matchSigned(draft: Draft, signed: string, network: BitcoinNetwork | "mainnet" | "testnet"): Mismatch[] {
  const tx = parseAny(signed);
  if (!tx) return [{ kind: "not-psbt" }];
  const net = btcNetwork(network);
  const out: Mismatch[] = [];
  const ins = Array.from({ length: tx.inputsLength }, (_, i) => tx.getInput(i));
  if (ins.length !== draft.inputs.length || ins.some((inp, i) => bytesToHex(inp.txid!) !== draft.inputs[i]!.txid || inp.index !== draft.inputs[i]!.vout)) {
    out.push({ kind: "inputs" });
  }
  if (ins.some(inp => inp.sequence !== RBF_SEQUENCE)) out.push({ kind: "sequence" });
  if (tx.outputsLength !== draft.outputs.length) {
    out.push({ kind: "output-count", expected: draft.outputs.length, got: tx.outputsLength });
  } else {
    for (let i = 0; i < tx.outputsLength; i++) {
      const o = tx.getOutput(i);
      const value = Number(o.amount);
      const exp = draft.outputs[i]!;
      if (!o.script || bytesToHex(o.script) !== exp.script || value !== exp.value) {
        let address = "?";
        try { address = btc.Address(net).encode(btc.OutScript.decode(o.script!)); } catch { /* non-standard script */ }
        out.push({ kind: "output", index: i, expected: exp, got: { address, value } });
      }
    }
  }
  if (tx.lockTime !== draft.lockTime) out.push({ kind: "locktime", expected: draft.lockTime, got: tx.lockTime });
  if (tx.version !== 2) out.push({ kind: "version" });
  return out;
}

// ---------- Fresh data ----------

export interface ChainReader {
  getAddressUtxos(address: string): Promise<{ txid: string; vout: number; value: number }[]>;
  getTxHex(txid: string): Promise<string>;
}

export class StaleCoinsError extends Error {
  constructor(public outpoints: string[]) {
    super("stale coins");
    this.name = "StaleCoinsError";
  }
}

/**
 * Re-read the coins from the backend right before building: every coin must
 * still be unspent with the same value; non-taproot coins get their previous
 * transaction (checked against the txid by buildPsbt).
 */
export async function freshCoins(reader: ChainReader, coins: Omit<DraftCoin, "prevTxHex">[], scriptType: ScriptType): Promise<DraftCoin[]> {
  const byAddress = new Map<string, { txid: string; vout: number; value: number }[]>();
  for (const address of new Set(coins.map(c => c.address))) byAddress.set(address, await reader.getAddressUtxos(address));
  const gone = coins.filter(c => !byAddress.get(c.address)!.some(u => u.txid === c.txid && u.vout === c.vout && u.value === c.value));
  if (gone.length > 0) throw new StaleCoinsError(gone.map(c => `${c.txid}:${c.vout}`));
  if (scriptType === "p2tr") return coins;
  const hex = new Map<string, string>();
  for (const txid of new Set(coins.map(c => c.txid))) hex.set(txid, await reader.getTxHex(txid));
  return coins.map(c => ({ ...c, prevTxHex: hex.get(c.txid)! }));
}

export const toBase64 = (bytes: Uint8Array) => btoa(Array.from(bytes, b => String.fromCharCode(b)).join(""));
