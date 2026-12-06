/**
 * Electrum server backend (native apps only, roadmap 6.8).
 *
 * The configured backend URL is `ssl://host:50002` or `tcp://host:50001`. The
 * native fetch hook (platform.ts) hands every request for such a URL to
 * {@link electrumFetch}, which answers the mempool.space REST paths the app
 * uses from Electrum calls (src-tauri/src/electrum.rs). So the API client,
 * chain detection, broadcast, tip polling and the analysis run unchanged.
 *
 * Gaps (Electrum has no such data) answer 404, which every caller already
 * treats as "not available": see ELECTRUM_GAPS and docs/roadmap-native-apps.md (6.8).
 */
import { Address, OutScript, RawTx, NETWORK, TEST_NETWORK } from "@scure/btc-signer";
import { sha256 } from "@noble/hashes/sha2.js";
import { bech32, bech32m } from "@scure/base";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import { describeScript, scriptAsm, type BtcNetwork } from "@/lib/bitcoin/tx-convert";
import { chainFromGenesis } from "./backend-network";
import { normalizeElectrumUrl } from "./normalize-api-url";
import type { MempoolAddress, MempoolOutspend, MempoolTransaction, MempoolUtxo, MempoolVin, MempoolVout } from "./types";

export type ElectrumCall = { method: string; params: unknown[] };
export type ElectrumResponse = { result?: unknown; error?: unknown };
/** Pipelined calls to one server; one response object per call, in order. */
export type ElectrumTransport = (calls: ElectrumCall[]) => Promise<ElectrumResponse[]>;

type TxStatus = MempoolTransaction["status"];

/** What an Electrum server cannot answer, by mempool path. The app degrades as for any 404. */
export const ELECTRUM_GAPS = {
  price: "/v1/historical-price: no fiat prices (amounts show without a fiat value)",
  addressPrefix: "/address-prefix: no address autocomplete",
  testMempoolAccept: "/txs/test: checked locally (version, size, dust, missing or spent inputs, fee below the relay fee); scripts and signatures are not, so a pass answers 404 instead of \"would accept\"",
  explorer: "no block explorer pages: links fall back to mempool.space behind the leave-app prompt",
} as const;

/** Most transactions scanned for an address's funded/spent counts. */
const STATS_TX_CAP = 500;
/** Most candidate spenders fetched per output when looking for its spending tx. */
const OUTSPEND_CANDIDATE_CAP = 50;
const CHUNK = 100;
const HISTORY_TTL_MS = 30_000;
const RAW_CACHE_MAX = 5_000;

/** Server part of a request URL (`ssl://host:port/tx/...` -> `ssl://host:port`). */
function serverOf(url: string): { server: string; path: string } | null {
  const m = /^((?:ssl|tcp):\/\/[^/]+)(\/.*)?$/i.exec(url);
  const server = m?.[1] ? normalizeElectrumUrl(m[1]) : null;
  return server ? { server, path: m?.[2] ?? "/" } : null;
}

export class ElectrumError extends Error {
  constructor(message: string, public notFound = false) {
    super(message);
    this.name = "ElectrumError";
  }
}

function rpcError(e: unknown): ElectrumError {
  const message = typeof e === "string" ? e : typeof e === "object" && e && "message" in e ? String((e as { message: unknown }).message) : JSON.stringify(e);
  return new ElectrumError(message, /no such|not found|unknown (tx|transaction)|missing/i.test(message));
}

function sha256d(b: Uint8Array): Uint8Array {
  return sha256(sha256(b));
}
const revHex = (b: Uint8Array) => bytesToHex(Uint8Array.from(b).reverse());

/** Electrum's address key: SHA-256 of the output script, byte-reversed, hex. */
export function scriptHash(script: Uint8Array | string): string {
  return revHex(sha256(typeof script === "string" ? hexToBytes(script) : script));
}

export function addressScript(address: string): Uint8Array {
  // Segwit from the bech32 words: scure's OutScript rejects a taproot key off the curve, a valid (unspendable) address
  if (/^(bc|tb|bcrt)1/i.test(address)) {
    const m = bech32m.decodeUnsafe(address);
    const b = m ? undefined : bech32.decodeUnsafe(address);
    const [version = -1, ...rest] = (m ?? b)?.words ?? [];
    // v0 is bech32, v1-16 bech32m (BIP350)
    if (version < 0 || version > 16 || (version === 0) !== Boolean(b)) throw new Error("Invalid address");
    const program = bech32.fromWords(rest);
    if (program.length < 2 || program.length > 40 || (version === 0 && program.length !== 20 && program.length !== 32)) throw new Error("Invalid address");
    return Uint8Array.from([version ? 0x50 + version : 0, program.length, ...program]);
  }
  const net = /^[13]/.test(address) ? NETWORK : TEST_NETWORK;
  return OutScript.encode(Address(net).decode(address));
}

/** Block hash and time from an 80-byte header. */
export function parseHeader(hex: string): { hash: string; time: number } {
  const b = hexToBytes(hex);
  return { hash: revHex(sha256d(b)), time: new DataView(b.buffer, b.byteOffset).getUint32(68, true) };
}

const COINBASE_TXID = "0".repeat(64);

/** Raw tx -> mempool shape without prevouts, fee or status. Rejects a tx whose id is not `txid`. */
export function decodeTx(hex: string, net: BtcNetwork, txid?: string): MempoolTransaction {
  const bytes = hexToBytes(hex);
  const tx = RawTx.decode(bytes);
  const stripped = RawTx.encode({ ...tx, segwitFlag: false, witnesses: undefined });
  const id = revHex(sha256d(stripped));
  if (txid && id !== txid) throw new ElectrumError("Server returned a different transaction");
  const vin: MempoolVin[] = tx.inputs.map((inp, i) => {
    const prevTxid = bytesToHex(inp.txid);
    const witness = tx.witnesses?.[i]?.map(bytesToHex);
    return {
      txid: prevTxid,
      vout: inp.index,
      prevout: null,
      scriptsig: bytesToHex(inp.finalScriptSig),
      scriptsig_asm: scriptAsm(inp.finalScriptSig),
      ...(witness?.length ? { witness } : {}),
      is_coinbase: prevTxid === COINBASE_TXID && inp.index === 0xffffffff,
      sequence: inp.sequence,
    };
  });
  const vout: MempoolVout[] = tx.outputs.map((out) => {
    const d = describeScript(out.script, net);
    return {
      scriptpubkey: d.scriptpubkey,
      scriptpubkey_asm: scriptAsm(out.script),
      scriptpubkey_type: d.scriptpubkey_type,
      ...(d.scriptpubkey_address ? { scriptpubkey_address: d.scriptpubkey_address } : {}),
      value: Number(out.amount),
    };
  });
  return {
    txid: id,
    version: tx.version,
    locktime: tx.lockTime,
    size: bytes.length,
    weight: stripped.length * 3 + bytes.length,
    fee: 0,
    vin,
    vout,
    status: { confirmed: false },
  };
}

/** Last push of a script, as esplora takes the redeem script from a P2SH scriptSig. */
function lastPush(scriptHex: string): string | undefined {
  const b = hexToBytes(scriptHex);
  let last: Uint8Array | undefined;
  for (let i = 0; i < b.length; ) {
    const op = b[i++] ?? 0;
    let n = 0;
    if (op >= 1 && op <= 0x4b) n = op;
    else if (op === 0x4c) n = b[i++] ?? 0;
    else if (op === 0x4d) {
      n = (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8);
      i += 2;
    } else if (op === 0x4e) {
      if (i + 4 > b.length) return undefined;
      n = new DataView(b.buffer, b.byteOffset + i).getUint32(0, true);
      i += 4;
    } else {
      last = undefined;
      continue;
    }
    if (i + n > b.length) return undefined;
    last = b.subarray(i, i + n);
    i += n;
  }
  return last ? bytesToHex(last) : undefined;
}

/** Fill a vin's prevout and the inner script ASM esplora derives from it. */
function setPrevout(vin: MempoolVin, out: MempoolVout): void {
  vin.prevout = { ...out, scriptpubkey_address: out.scriptpubkey_address ?? "" };
  const type = out.scriptpubkey_type;
  let wsh = type === "v0_p2wsh";
  if (type === "p2sh" && vin.scriptsig) {
    const redeem = lastPush(vin.scriptsig);
    if (redeem) {
      vin.inner_redeemscript_asm = scriptAsm(hexToBytes(redeem));
      wsh = /^0020[0-9a-f]{64}$/.test(redeem);
    }
  }
  const ws = vin.witness?.at(-1);
  if (wsh && ws !== undefined) vin.inner_witnessscript_asm = scriptAsm(hexToBytes(ws));
  if (type === "v1_p2tr" && vin.witness) {
    // Script path: [..., script, control block] after dropping an annex (last item starting 0x50)
    const w = vin.witness.length >= 2 && vin.witness.at(-1)?.startsWith("50") ? vin.witness.slice(0, -1) : vin.witness;
    const script = w.length >= 2 ? w.at(-2) : undefined;
    if (script !== undefined) vin.inner_witnessscript_asm = scriptAsm(hexToBytes(script));
  }
}

/** Core's GetDustThreshold at the default 3000 sat/kvB: (output size + spending input size) * 3. */
export function dustThreshold(scriptHex: string): number {
  const s = hexToBytes(scriptHex);
  const isWitness = s.length >= 4 && s.length <= 42 && (s[0] === 0 || (s[0]! >= 0x51 && s[0]! <= 0x60)) && s[1] === s.length - 2;
  const outSize = 8 + (s.length < 0xfd ? 1 : 3) + s.length;
  return (outSize + (isWitness ? 32 + 4 + 1 + 26 + 4 : 32 + 4 + 1 + 107 + 4)) * 3;
}

interface HistoryItem { tx_hash: string; height: number }
interface UnspentItem { tx_hash: string; tx_pos: number; height: number; value: number }

/** History order of mempool.space: unconfirmed first, then newest block first. */
function newestFirst(h: HistoryItem[]): HistoryItem[] {
  const rank = (x: HistoryItem) => (x.height > 0 ? x.height : Infinity);
  return [...h].sort((a, b) => rank(a) - rank(b)).reverse();
}

/**
 * The mempool-API operations over an Electrum transport, with caches: raw
 * transactions and headers for the backend's lifetime, histories for 30 s.
 */
export function createElectrumBackend(transport: ElectrumTransport) {
  const raw = new Map<string, Promise<string>>();
  const headers = new Map<number, Promise<{ hash: string; time: number }>>();
  const histories = new Map<string, { at: number; value: Promise<HistoryItem[]> }>();
  let network: Promise<{ genesis: string; net: BtcNetwork }> | null = null;

  async function calls<T>(list: ElectrumCall[]): Promise<(T | ElectrumError)[]> {
    const out: (T | ElectrumError)[] = [];
    for (let i = 0; i < list.length; i += CHUNK) {
      const res = await transport(list.slice(i, i + CHUNK));
      for (const r of res) out.push(r.error !== undefined && r.error !== null ? rpcError(r.error) : (r.result as T));
    }
    return out;
  }
  async function call<T>(method: string, params: unknown[] = []): Promise<T> {
    const [r] = await calls<T>([{ method, params }]);
    if (r instanceof ElectrumError) throw r;
    return r as T;
  }

  /** One batch for every txid not cached yet; failures are not cached. */
  function rawTxs(txids: string[]): Promise<string>[] {
    const missing = [...new Set(txids.filter((t) => !raw.has(t)))];
    if (missing.length) {
      if (raw.size > RAW_CACHE_MAX) raw.clear(); // ponytail: wholesale reset, an LRU if long sessions thrash
      const batch = calls<string>(missing.map((t) => ({ method: "blockchain.transaction.get", params: [t] })));
      missing.forEach((t, i) => {
        const p = batch.then((r) => {
          const v = r[i];
          if (typeof v !== "string") throw v instanceof ElectrumError ? v : new ElectrumError("Bad transaction");
          return v;
        });
        p.catch(() => raw.delete(t));
        raw.set(t, p);
      });
    }
    return txids.map((t) => raw.get(t) as Promise<string>);
  }

  function blockHeaders(heights: number[]): Promise<{ hash: string; time: number }>[] {
    const missing = [...new Set(heights.filter((h) => !headers.has(h)))];
    if (missing.length) {
      const batch = calls<string>(missing.map((h) => ({ method: "blockchain.block.header", params: [h] })));
      missing.forEach((h, i) => {
        const p = batch.then((r) => {
          const v = r[i];
          if (typeof v !== "string") throw v instanceof ElectrumError ? v : new ElectrumError("Bad header");
          return parseHeader(v);
        });
        p.catch(() => headers.delete(h));
        headers.set(h, p);
      });
    }
    return heights.map((h) => headers.get(h) as Promise<{ hash: string; time: number }>);
  }

  function chain() {
    network ??= (async () => {
      const genesis = (await blockHeaders([0])[0]!).hash;
      return { genesis, net: chainFromGenesis(genesis) === "mainnet" ? NETWORK : TEST_NETWORK };
    })();
    network.catch(() => {
      network = null;
    });
    return network;
  }

  async function statuses(heights: number[]): Promise<TxStatus[]> {
    const hs = await Promise.all(blockHeaders(heights.filter((h) => h > 0)));
    let i = 0;
    return heights.map((h) => {
      if (h <= 0) return { confirmed: false };
      const hd = hs[i++]!;
      return { confirmed: true, block_height: h, block_hash: hd.hash, block_time: hd.time };
    });
  }

  function history(sh: string): Promise<HistoryItem[]> {
    const hit = histories.get(sh);
    if (hit && Date.now() - hit.at < HISTORY_TTL_MS) return hit.value;
    const value = call<HistoryItem[]>("blockchain.scripthash.get_history", [sh]);
    value.catch(() => histories.delete(sh));
    histories.set(sh, { at: Date.now(), value });
    return value;
  }

  const outScripts = (tx: MempoolTransaction) => tx.vout.filter((o) => o.scriptpubkey && o.scriptpubkey_type !== "op_return").map((o) => o.scriptpubkey);
  const prevoutScripts = (tx: MempoolTransaction) => tx.vin.flatMap((v) => (v.prevout ? [v.prevout.scriptpubkey] : []));

  /**
   * Height of a tx from the history of one of these scripts (Electrum has no tx->block
   * lookup). A script the server refuses (history over its limit) is skipped; null when
   * no history answered.
   */
  async function scriptHeight(txid: string, scripts: string[]): Promise<number | null> {
    let answered = 0;
    for (const s of [...new Set(scripts)].slice(0, 10)) {
      const hist = await history(scriptHash(s)).catch(() => null);
      if (!hist) continue;
      const hit = hist.find((h) => h.tx_hash === txid);
      if (hit) return hit.height;
      if (++answered >= 2) break;
    }
    return answered ? 0 : null;
  }

  /**
   * Height from the output scripts (`early`, started before the parents were fetched),
   * then the prevout scripts, then a verbose `transaction.get` (Fulcrum, electrs). Else an
   * error: a confirmed tx must never pass for unconfirmed.
   */
  async function heightOf(tx: MempoolTransaction, early?: Promise<number | null>): Promise<number> {
    const h = early
      ? ((await early) ?? (await scriptHeight(tx.txid, prevoutScripts(tx))))
      : await scriptHeight(tx.txid, [...outScripts(tx), ...prevoutScripts(tx)]);
    if (h !== null) return h;
    const v = await verboseHeight(tx.txid).catch(() => null);
    if (v !== null) return v;
    throw new ElectrumError("Too many history entries on every script of this transaction (server limit)");
  }

  /** Height from `transaction.get` verbose (bitcoind's confirmations), checked against the header. */
  async function verboseHeight(txid: string): Promise<number | null> {
    const [v, tip] = await Promise.all([
      call<{ confirmations?: number; blockhash?: string }>("blockchain.transaction.get", [txid, true]),
      call<{ height: number }>("blockchain.headers.subscribe"),
    ]);
    if (!v || typeof v !== "object") return null; // a server that ignores `verbose`
    if (!v.confirmations) return v.blockhash ? null : 0;
    const h0 = tip.height - v.confirmations + 1;
    for (const h of [h0, h0 - 1, h0 + 1]) { // a block found between the two answers
      if ((await blockHeaders([h])[0]!).hash === v.blockhash) return h;
    }
    return null;
  }

  /** Full mempool-shape transactions: prevouts from parent txs, fee, status. */
  async function fullTxs(items: { txid: string; height?: number }[]): Promise<MempoolTransaction[]> {
    const { net } = await chain();
    const txs = await Promise.all(rawTxs(items.map((i) => i.txid)).map(async (p, i) => decodeTx(await p, net, items[i]!.txid)));
    // Heights from the output scripts in parallel with the parents: one round trip less
    const early = txs.map((t, i) => (items[i]!.height === undefined ? scriptHeight(t.txid, outScripts(t)) : null));
    const parentIds = txs.flatMap((t) => t.vin.filter((v) => !v.is_coinbase).map((v) => v.txid));
    const parents = new Map<string, MempoolTransaction | null>();
    await Promise.all(
      rawTxs(parentIds).map(async (p, i) => {
        const id = parentIds[i]!;
        // A parent the server cannot give leaves that prevout null (enrich-prevouts may retry)
        parents.set(id, await p.then((h) => decodeTx(h, net, id), () => null));
      }),
    );
    for (const t of txs) {
      let inSum = 0;
      let known = true;
      for (const v of t.vin) {
        if (v.is_coinbase) continue;
        const out = parents.get(v.txid)?.vout[v.vout];
        if (out) {
          setPrevout(v, out);
          inSum += out.value;
        } else known = false;
      }
      const outSum = t.vout.reduce((s, o) => s + o.value, 0);
      t.fee = known && !t.vin.every((v) => v.is_coinbase) ? inSum - outSum : 0;
    }
    const heights = await Promise.all(txs.map((t, i) => items[i]!.height ?? heightOf(t, early[i] ?? undefined)));
    const st = await statuses(heights);
    txs.forEach((t, i) => {
      t.status = st[i]!;
    });
    return txs;
  }

  async function getTransaction(txid: string): Promise<MempoolTransaction> {
    return (await fullTxs([{ txid }]))[0]!;
  }

  async function addressHistory(address: string): Promise<HistoryItem[]> {
    return newestFirst(await history(scriptHash(addressScript(address))));
  }

  async function getAddress(address: string): Promise<MempoolAddress> {
    const script = bytesToHex(addressScript(address));
    const hist = await addressHistory(address);
    const empty = () => ({ funded_txo_count: 0, funded_txo_sum: 0, spent_txo_count: 0, spent_txo_sum: 0, tx_count: 0 });
    const chainStats = empty();
    const mempoolStats = empty();
    for (const h of hist) (h.height > 0 ? chainStats : mempoolStats).tx_count++;
    // ponytail: counts and sums from the newest STATS_TX_CAP txs only; tx_count stays exact
    const scanned = hist.slice(0, STATS_TX_CAP).reverse();
    const { net } = await chain();
    const txs = await Promise.all(rawTxs(scanned.map((h) => h.tx_hash)).map(async (p, i) => decodeTx(await p, net, scanned[i]!.tx_hash)));
    const funded = new Map<string, number>();
    txs.forEach((t, i) => {
      const s = scanned[i]!.height > 0 ? chainStats : mempoolStats;
      t.vout.forEach((o, n) => {
        if (o.scriptpubkey !== script) return;
        funded.set(`${t.txid}:${n}`, o.value);
        s.funded_txo_count++;
        s.funded_txo_sum += o.value;
      });
    });
    txs.forEach((t, i) => {
      const s = scanned[i]!.height > 0 ? chainStats : mempoolStats;
      for (const v of t.vin) {
        const value = funded.get(`${v.txid}:${v.vout}`);
        if (value === undefined) continue;
        s.spent_txo_count++;
        s.spent_txo_sum += value;
      }
    });
    return { address, chain_stats: chainStats, mempool_stats: mempoolStats };
  }

  /**
   * mempool.space pages: the first has up to 50 mempool txs and 50 confirmed ones, each
   * `/txs/chain/:after` page 25 confirmed txs after `after`.
   */
  async function getAddressTxs(address: string, after?: string): Promise<MempoolTransaction[]> {
    const hist = await addressHistory(address);
    let page: HistoryItem[];
    if (after) {
      const i = hist.findIndex((h) => h.tx_hash === after);
      page = i < 0 ? [] : hist.slice(i + 1).filter((h) => h.height > 0).slice(0, 25);
    } else {
      page = [...hist.filter((h) => h.height <= 0).slice(0, 50), ...hist.filter((h) => h.height > 0).slice(0, 50)];
    }
    return fullTxs(page.map((h) => ({ txid: h.tx_hash, height: h.height })));
  }

  async function getAddressUtxos(address: string): Promise<MempoolUtxo[]> {
    const list = await call<UnspentItem[]>("blockchain.scripthash.listunspent", [scriptHash(addressScript(address))]);
    const st = await statuses(list.map((u) => u.height));
    return list.map((u, i) => ({ txid: u.tx_hash, vout: u.tx_pos, value: u.value, status: st[i]! }));
  }

  /**
   * Spent or not is exact (listunspent of each output's script). The spending tx is
   * searched in that script's history: mempool txs, then confirmed ones from the funding
   * block on (spenders mostly follow soon), OUTSPEND_CANDIDATE_CAP candidates only. A
   * heavily reused script can leave a spent output without its spender.
   */
  async function getTxOutspends(txid: string): Promise<MempoolOutspend[]> {
    const tx = await getTransaction(txid);
    const height = tx.status.block_height ?? Infinity;
    const outs = tx.vout.map((o, n) => ({ n, sh: o.scriptpubkey_type === "op_return" ? null : scriptHash(o.scriptpubkey) }));
    const live = outs.filter((x): x is { n: number; sh: string } => x.sh !== null);
    const unspent = await calls<UnspentItem[]>(live.map((x) => ({ method: "blockchain.scripthash.listunspent", params: [x.sh] })));
    const result: MempoolOutspend[] = outs.map(() => ({ spent: false }));
    const spent = live.filter((x, i) => {
      const u = unspent[i];
      if (u instanceof ElectrumError) throw u;
      return !(u ?? []).some((e) => e.tx_hash === txid && e.tx_pos === x.n);
    });
    // A history over the server limit leaves that output spent without its spender
    const hists = await Promise.all(spent.map((x) => history(x.sh).catch((): HistoryItem[] => [])));
    const { net } = await chain();
    await Promise.all(
      spent.map(async (x, i) => {
        const others = hists[i]!.filter((h) => h.tx_hash !== txid);
        const cands = [
          ...others.filter((h) => h.height <= 0),
          ...others.filter((h) => h.height >= height).sort((a, b) => a.height - b.height),
        ].slice(0, OUTSPEND_CANDIDATE_CAP);
        result[x.n] = { spent: true };
        const raws = await Promise.all(rawTxs(cands.map((c) => c.tx_hash)).map((p) => p.catch(() => null)));
        for (const [j, h] of raws.entries()) {
          if (!h) continue;
          const c = decodeTx(h, net);
          const vin = c.vin.findIndex((v) => v.txid === txid && v.vout === x.n);
          if (vin >= 0) {
            const [status] = await statuses([cands[j]!.height]);
            result[x.n] = { spent: true, txid: c.txid, vin, status };
            break;
          }
        }
      }),
    );
    return result;
  }

  /** sat/vB from estimatefee (BTC/kvB); a target the server cannot estimate takes the next one. */
  async function getRecommendedFees() {
    const targets = [1, 3, 6, 144];
    const res = await calls<number>([
      ...targets.map((n) => ({ method: "blockchain.estimatefee", params: [n] })),
      { method: "blockchain.relayfee", params: [] },
    ]);
    const rate = (v: unknown) => (typeof v === "number" && v > 0 ? Math.round(v * 1e6) / 10 : null);
    const minimumFee = rate(res[4]) ?? 1;
    const est = targets.map((_, i) => rate(res[i]));
    for (let i = est.length - 2; i >= 0; i--) est[i] ??= est[i + 1] ?? null;
    const [fastestFee = minimumFee, halfHourFee = minimumFee, hourFee = minimumFee, economyFee = minimumFee] = est.map((v) => Math.max(v ?? minimumFee, minimumFee));
    return { fastestFee, halfHourFee, hourFee, economyFee, minimumFee };
  }

  /**
   * Local stand-in for `/txs/test` (Electrum has no testmempoolaccept): the policy checks
   * that need no script execution. Returns a rejection reason, or null when none was found
   * (signatures and scripts are not verified, so a pass is not "would accept").
   */
  async function policyReject(hex: string): Promise<string | null> {
    const { net } = await chain();
    const tx = decodeTx(hex, net);
    if (tx.version < 1 || tx.version > 3) return "version";
    if (tx.weight > 400_000) return "tx-size";
    // Dust at the default 3 sat/vB dust relay fee (Core's GetDustThreshold); v3 may carry ephemeral dust
    if (tx.version !== 3 && tx.vout.some((o) => o.scriptpubkey_type !== "op_return" && o.value < dustThreshold(o.scriptpubkey))) return "dust";
    const ins = tx.vin.filter((v) => !v.is_coinbase);
    const parents = await Promise.all(rawTxs(ins.map((v) => v.txid)).map((p, i) => p.then((h) => decodeTx(h, net, ins[i]!.txid), (e: unknown) => {
      if (e instanceof ElectrumError && e.notFound) return null;
      throw e;
    })));
    const prevouts = ins.map((v, i) => parents[i]?.vout[v.vout]);
    if (prevouts.some((o) => !o)) return "missing-inputs";
    // Spent already (chain or mempool): the outpoint is no longer in its script's unspent list
    const unspent = await calls<UnspentItem[]>(prevouts.map((o) => ({ method: "blockchain.scripthash.listunspent", params: [scriptHash(o!.scriptpubkey)] })));
    const spent = ins.some((v, i) => {
      const u = unspent[i];
      return !(u instanceof ElectrumError) && !(u ?? []).some((e) => e.tx_hash === v.txid && e.tx_pos === v.vout);
    });
    if (spent) return "missing-inputs";
    const fee = prevouts.reduce((s, o) => s + o!.value, 0) - tx.vout.reduce((s, o) => s + o.value, 0);
    if (fee < 0) return "bad-txns-in-belowout";
    const relay = await call<unknown>("blockchain.relayfee").catch(() => 0);
    const satPerKvB = typeof relay === "number" ? Math.round(relay * 1e8) : 0;
    if (fee < Math.ceil((satPerKvB * Math.ceil(tx.weight / 4)) / 1000)) return "min relay fee not met";
    return null;
  }

  async function getTxStatus(txid: string): Promise<TxStatus> {
    const { net } = await chain();
    const tx = decodeTx(await rawTxs([txid])[0]!, net, txid);
    const [status] = await statuses([await heightOf(tx)]);
    return status!;
  }

  return {
    chain,
    getTransaction,
    getTxHex: (txid: string) => rawTxs([txid])[0]!,
    getTxStatus,
    getAddress,
    getAddressTxs,
    getAddressUtxos,
    getTxOutspends,
    getRecommendedFees,
    policyReject,
    tipHeight: async () => (await call<{ height: number }>("blockchain.headers.subscribe")).height,
    broadcast: (hex: string) => call<string>("blockchain.transaction.broadcast", [hex]),
  };
}

export type ElectrumBackend = ReturnType<typeof createElectrumBackend>;

const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "Content-Type": "application/json" } });
const text = (v: string | number) => new Response(String(v), { status: 200, headers: { "Content-Type": "text/plain" } });
const notFound = () => new Response("Not found", { status: 404 });

const TXID = "([0-9a-f]{64})";
const ADDR = "([A-Za-z0-9]{14,90})";

/** Answer one mempool.space REST request from an Electrum backend. */
export async function routeElectrum(backend: ElectrumBackend, method: string, path: string, body: string | null): Promise<Response> {
  const p = (path.split("?")[0] ?? "").replace(/\/+$/, "");
  const m = (re: string) => new RegExp(`^${re}$`).exec(p);
  let r: RegExpExecArray | null;
  try {
    if (method === "POST" && p === "/txs/test" && body) {
      const [hex] = JSON.parse(body) as unknown[];
      if (typeof hex !== "string") return notFound();
      // A pass is a 404: unverified scripts, so never "your node would accept it"
      const reason = await backend.policyReject(hex.trim()).catch(() => null);
      return reason ? json([{ allowed: false, "reject-reason": reason }]) : notFound();
    }
    if (method === "POST") {
      if (p !== "/tx" || !body) return notFound();
      try {
        return text(await backend.broadcast(body.trim()));
      } catch (e) {
        // Node errors come back as the RPC message; broadcast.ts parses {"code":...} out of it
        if (e instanceof ElectrumError) return new Response(e.message, { status: 400 });
        throw e;
      }
    }
    if (p === "/blocks/tip/height") return text(await backend.tipHeight());
    if (p === "/block-height/0") return text((await backend.chain()).genesis);
    if (p === "/v1/fees/recommended") return json(await backend.getRecommendedFees());
    if ((r = m(`/tx/${TXID}`))) return json(await backend.getTransaction(r[1]!));
    if ((r = m(`/tx/${TXID}/hex`))) return text(await backend.getTxHex(r[1]!));
    if ((r = m(`/tx/${TXID}/status`))) return json(await backend.getTxStatus(r[1]!));
    if ((r = m(`/tx/${TXID}/outspends`))) return json(await backend.getTxOutspends(r[1]!));
    if ((r = m(`/address/${ADDR}`))) return json(await backend.getAddress(r[1]!));
    if ((r = m(`/address/${ADDR}/txs`))) return json(await backend.getAddressTxs(r[1]!));
    if ((r = m(`/address/${ADDR}/txs/chain/${TXID}`))) return json(await backend.getAddressTxs(r[1]!, r[2]!));
    if ((r = m(`/address/${ADDR}/utxo`))) return json(await backend.getAddressUtxos(r[1]!));
    return notFound(); // ELECTRUM_GAPS
  } catch (e) {
    if (e instanceof ElectrumError && e.notFound) return notFound();
    // A history over the server's limit ("Too many history entries"): final, as esplora's 400 for >500 UTXOs, never retried
    if (e instanceof ElectrumError && /too (many|large)/i.test(e.message)) return new Response(e.message, { status: 400 });
    // An address the decoder rejects (wrong network, bad checksum), as esplora answers it
    if (!(e instanceof ElectrumError) && p.startsWith("/address/")) return new Response("Invalid address", { status: 400 });
    throw e;
  }
}

// ── Native wiring ─────────────────────────────────────────────────────────────

const PIN_KEY = "ami-electrum-pins";

function readPins(): Record<string, string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(PIN_KEY) ?? "{}");
    return v && typeof v === "object" ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Certificate fingerprint the user confirmed for an ssl:// server (trust on first use). */
export function electrumPin(server: string): string | null {
  const v = readPins()[server];
  return typeof v === "string" && /^[0-9a-f]{64}$/.test(v) ? v : null;
}

export function setElectrumPin(server: string, fingerprint: string): void {
  localStorage.setItem(PIN_KEY, JSON.stringify({ ...readPins(), [server]: fingerprint.toLowerCase() }));
  backends.delete(server);
}

/** `TLS_UNTRUSTED:<fp>` (never seen) / `TLS_CHANGED:<fp>` (differs from the pin) from Rust. */
export function parseTlsError(message: string): { kind: "untrusted" | "changed"; fingerprint: string } | null {
  const m = /TLS_(UNTRUSTED|CHANGED):([0-9a-f]{64})/.exec(message);
  return m?.[2] ? { kind: m[1] === "CHANGED" ? "changed" : "untrusted", fingerprint: m[2] } : null;
}

/** Fired on window when a pinned server presents another certificate: the backend window reopens. */
export const ELECTRUM_TLS_EVENT = "ami-electrum-tls";

export function nativeTransport(server: string, proxy: string | null): ElectrumTransport {
  return async (list) => {
    const { invoke } = await import("@tauri-apps/api/core");
    try {
      return await invoke<ElectrumResponse[]>("electrum_call", { url: server, proxy, pin: electrumPin(server), calls: list });
    } catch (err) {
      const message = String(err);
      const tls = parseTlsError(message);
      // Only during use: the backend window's own test shows the prompt itself
      if (tls?.kind === "changed") window.dispatchEvent(new CustomEvent(ELECTRUM_TLS_EVENT, { detail: { ...tls, server } }));
      throw new ElectrumError(message);
    }
  };
}

const backends = new Map<string, { proxy: string | null; backend: ElectrumBackend }>();

/**
 * fetch() for `ssl://` / `tcp://` URLs (installed by platform.ts). A connection or
 * server failure rejects like a network error, so the caller's retry logic applies.
 */
export async function electrumFetch(url: string, init: RequestInit | undefined, proxy: string | null): Promise<Response> {
  const signal = init?.signal ?? undefined;
  signal?.throwIfAborted();
  const target = serverOf(url);
  if (!target) throw new TypeError("Invalid Electrum URL");
  let entry = backends.get(target.server);
  if (!entry || entry.proxy !== proxy) {
    entry = { proxy, backend: createElectrumBackend(nativeTransport(target.server, proxy)) };
    backends.set(target.server, entry);
  }
  const body = typeof init?.body === "string" ? init.body : null;
  const work = routeElectrum(entry.backend, (init?.method ?? "GET").toUpperCase(), target.path, body).catch((e: unknown) => {
    throw new TypeError(e instanceof Error ? e.message : String(e));
  });
  if (!signal) return work;
  work.catch(() => {}); // an abort wins the race; the late failure is nobody's to handle
  return Promise.race([
    work,
    new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true })),
  ]);
}
