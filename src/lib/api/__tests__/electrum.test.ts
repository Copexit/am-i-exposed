import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { RawTx, NETWORK } from "@scure/btc-signer";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import {
  addressScript,
  createElectrumBackend,
  decodeTx,
  parseHeader,
  parseTlsError,
  routeElectrum,
  scriptHash,
  type ElectrumCall,
  type ElectrumResponse,
} from "../electrum";
import { normalizeElectrumUrl } from "../normalize-api-url";
import type { MempoolTransaction, MempoolVin } from "../types";

const GENESIS_HEADER =
  "0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a29ab5f49ffff001d1dac2b7c";

/** An 80-byte header with the given time (hash differs from the real block, by design). */
function header(height: number, time: number): string {
  const b = new Uint8Array(80);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, 0x20000000, true);
  dv.setUint32(4, height, true); // makes each fake header unique
  dv.setUint32(68, time, true);
  return bytesToHex(b);
}

interface Chain {
  txs: Map<string, string>;
  history: Map<string, { tx_hash: string; height: number }[]>;
  unspent: Map<string, { tx_hash: string; tx_pos: number; height: number; value: number }[]>;
  times: Map<number, number>;
}

function mockServer(chain: Chain, log: ElectrumCall[] = []) {
  return async (calls: ElectrumCall[]): Promise<ElectrumResponse[]> =>
    calls.map((c) => {
      log.push(c);
      const p = c.params[0];
      switch (c.method) {
        case "blockchain.transaction.get": {
          const hex = chain.txs.get(p as string);
          return hex ? { result: hex } : { error: { code: 2, message: "No such mempool or blockchain transaction" } };
        }
        case "blockchain.block.header":
          return { result: p === 0 ? GENESIS_HEADER : header(p as number, chain.times.get(p as number) ?? 1_600_000_000) };
        case "blockchain.scripthash.get_history":
          return { result: chain.history.get(p as string) ?? [] };
        case "blockchain.scripthash.listunspent":
          return { result: chain.unspent.get(p as string) ?? [] };
        case "blockchain.headers.subscribe":
          return { result: { height: 900_000, hex: header(900_000, 1) } };
        case "blockchain.estimatefee":
          return { result: ({ 1: 0.0002, 3: 0.0001, 6: -1, 144: 0.00002 } as Record<number, number>)[p as number] ?? -1 };
        case "blockchain.relayfee":
          return { result: 0.00001 };
        case "blockchain.transaction.broadcast":
          return { error: { code: 1, message: 'sendrawtransaction RPC error: {"code":-26,"message":"min relay fee not met"}' } };
        default:
          return { error: { code: -32601, message: "unknown method" } };
      }
    });
}

const emptyChain = (): Chain => ({ txs: new Map(), history: new Map(), unspent: new Map(), times: new Map() });

/** Serialize a tx the way the node would, from mempool-shaped inputs and outputs. */
function encode(version: number, locktime: number, vin: Pick<MempoolVin, "txid" | "vout" | "scriptsig" | "sequence" | "witness">[], vout: { scriptpubkey: string; value: number }[]): string {
  const witnesses = vin.map((v) => (v.witness ?? []).map(hexToBytes));
  return bytesToHex(
    RawTx.encode({
      version,
      segwitFlag: witnesses.some((w) => w.length > 0),
      inputs: vin.map((v) => ({ txid: hexToBytes(v.txid), index: v.vout, finalScriptSig: hexToBytes(v.scriptsig), sequence: v.sequence })),
      outputs: vout.map((o) => ({ amount: BigInt(o.value), script: hexToBytes(o.scriptpubkey) })),
      witnesses,
      lockTime: locktime,
    }),
  );
}
const txidOf = (hex: string) => decodeTx(hex, NETWORK).txid;

/**
 * Rebuild a mempool.space fixture as raw transactions: synthetic parents that hold
 * each prevout at its index, and the child pointing at them. Returns the chain and
 * the fixture as mempool.space would return it for that child.
 */
function rebuild(fx: MempoolTransaction): { chain: Chain; expected: MempoolTransaction } {
  const chain = emptyChain();
  const parentFor = new Map<string, string>();
  for (const txid of new Set(fx.vin.filter((v) => !v.is_coinbase).map((v) => v.txid))) {
    const ins = fx.vin.filter((v) => v.txid === txid);
    const outs = Array.from({ length: Math.max(...ins.map((v) => v.vout)) + 1 }, () => ({ scriptpubkey: "6a", value: 0 }));
    for (const v of ins) if (v.prevout) outs[v.vout] = v.prevout;
    const hex = encode(2, 0, [{ txid: txid, vout: 0, scriptsig: "", sequence: 0xffffffff }], outs);
    parentFor.set(txid, txidOf(hex));
    chain.txs.set(txidOf(hex), hex);
  }
  const vin = fx.vin.map((v) => ({ ...v, txid: v.is_coinbase ? v.txid : parentFor.get(v.txid)! }));
  const hex = encode(fx.version, fx.locktime, vin, fx.vout);
  const txid = txidOf(hex);
  chain.txs.set(txid, hex);
  const height = fx.status.confirmed ? fx.status.block_height! : 0;
  if (fx.status.block_time) chain.times.set(height, fx.status.block_time);
  const out = fx.vout.find((o) => o.scriptpubkey_type !== "op_return") ?? fx.vout[0]!;
  chain.history.set(scriptHash(out.scriptpubkey), [{ tx_hash: txid, height }]);
  for (const v of fx.vin) if (v.prevout) chain.history.set(scriptHash(v.prevout.scriptpubkey), [{ tx_hash: txid, height }]);
  return { chain, expected: { ...fx, txid, vin } };
}

/** The fields the analysis reads, in a comparable form. */
function analysisInput(tx: MempoolTransaction) {
  return {
    txid: tx.txid,
    version: tx.version,
    locktime: tx.locktime,
    size: tx.size,
    weight: tx.weight,
    fee: tx.fee,
    status: { confirmed: tx.status.confirmed, block_height: tx.status.block_height, block_time: tx.status.block_time },
    vin: tx.vin.map((v) => ({
      txid: v.txid,
      vout: v.vout,
      scriptsig: v.scriptsig,
      scriptsig_asm: v.scriptsig_asm,
      witness: v.witness?.length ? v.witness : undefined,
      is_coinbase: v.is_coinbase,
      sequence: v.sequence,
      inner_redeemscript_asm: v.inner_redeemscript_asm,
      inner_witnessscript_asm: v.inner_witnessscript_asm,
      prevout: v.prevout && {
        scriptpubkey: v.prevout.scriptpubkey,
        scriptpubkey_asm: v.prevout.scriptpubkey_asm,
        scriptpubkey_type: v.prevout.scriptpubkey_type,
        scriptpubkey_address: v.prevout.scriptpubkey_address || undefined,
        value: v.prevout.value,
      },
    })),
    vout: tx.vout.map((o) => ({
      scriptpubkey: o.scriptpubkey,
      scriptpubkey_asm: o.scriptpubkey_asm,
      scriptpubkey_type: o.scriptpubkey_type,
      scriptpubkey_address: o.scriptpubkey_address || undefined,
      value: o.value,
    })),
  };
}

const FIXTURES = join(__dirname, "../../analysis/heuristics/__tests__/fixtures/api-responses");
function loadFixtures(): [string, MempoolTransaction][] {
  const files = [...readdirSync(FIXTURES).map((f) => join(FIXTURES, f)), ...readdirSync(join(FIXTURES, "corpus")).map((f) => join(FIXTURES, "corpus", f))];
  return files.flatMap((f): [string, MempoolTransaction][] => {
    if (!f.endsWith(".json")) return [];
    const raw: unknown = JSON.parse(readFileSync(f, "utf8"));
    const tx = (raw && typeof raw === "object" && "tx" in raw ? (raw as { tx: unknown }).tx : raw) as MempoolTransaction;
    if (!tx || !Array.isArray(tx.vin) || !Array.isArray(tx.vout)) return [];
    // Mainnet fixtures with every prevout known (the conversion needs them to rebuild parents)
    const addrs = [...tx.vout.map((o) => o.scriptpubkey_address), ...tx.vin.map((v) => v.prevout?.scriptpubkey_address)].filter(Boolean) as string[];
    if (addrs.some((a) => !/^(bc1|[13])/.test(a))) return [];
    if (tx.vin.some((v) => !v.is_coinbase && !v.prevout)) return [];
    return [[f.slice(FIXTURES.length + 1), tx]];
  });
}

describe("electrum adapter: conversion matches mempool.space", () => {
  const fixtures = loadFixtures();
  it("has fixtures to compare", () => expect(fixtures.length).toBeGreaterThan(20));
  it.each(fixtures)("%s", async (_name, fx) => {
    const { chain, expected } = rebuild(fx);
    const got = await createElectrumBackend(mockServer(chain)).getTransaction(expected.txid);
    expect(analysisInput(got)).toEqual(analysisInput(expected));
  });
});

describe("electrum adapter: helpers", () => {
  it("scripthash matches the Electrum protocol docs example", () => {
    const script = addressScript("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa");
    expect(bytesToHex(script)).toBe("76a91462e907b15cbf27d5425399ebf6f0fb50ebb88f1888ac");
    expect(scriptHash(script)).toBe("8b01df4e368ea28f8dc0423bcf7a4923e3a12d307c875e47a0cfbf90b5c39161");
  });
  it("parses block headers", () => {
    expect(parseHeader(GENESIS_HEADER)).toEqual({ hash: "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f", time: 1231006505 });
  });
  it("normalizes server URLs", () => {
    expect(normalizeElectrumUrl(" SSL://Node.Local:50002/ ")).toBe("ssl://node.local:50002");
    expect(normalizeElectrumUrl("tcp://abcdef.onion:50001")).toBe("tcp://abcdef.onion:50001");
    expect(normalizeElectrumUrl("ssl://node.local")).toBeNull();
    expect(normalizeElectrumUrl("http://node.local:50002")).toBeNull();
    expect(normalizeElectrumUrl("ssl://node.local:70000")).toBeNull();
  });
  it("reads TOFU errors from Rust", () => {
    const fp = "ab".repeat(32);
    expect(parseTlsError(`TLS_UNTRUSTED:${fp}`)).toEqual({ kind: "untrusted", fingerprint: fp });
    expect(parseTlsError(`Error: TLS_CHANGED:${fp}`)).toEqual({ kind: "changed", fingerprint: fp });
    expect(parseTlsError("Connection refused")).toBeNull();
  });
});

/** A small wallet history: address A funded by f1 (2 outputs to A), one spent by s1. */
function walletChain() {
  const chain = emptyChain();
  const A = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";
  const scriptA = bytesToHex(addressScript(A));
  const other = bytesToHex(addressScript("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"));
  const coinbaseIn = { txid: "0".repeat(64), vout: 0xffffffff, scriptsig: "0101", sequence: 0xffffffff };
  const f1 = encode(2, 0, [coinbaseIn], [{ scriptpubkey: scriptA, value: 50_000 }, { scriptpubkey: scriptA, value: 20_000 }]);
  const f1id = txidOf(f1);
  const s1 = encode(2, 0, [{ txid: f1id, vout: 0, scriptsig: "", sequence: 0xfffffffd, witness: ["00".repeat(71), "02" + "11".repeat(32)] }], [{ scriptpubkey: other, value: 49_000 }]);
  const s1id = txidOf(s1);
  chain.txs.set(f1id, f1).set(s1id, s1);
  chain.history.set(scriptHash(scriptA), [{ tx_hash: f1id, height: 100 }, { tx_hash: s1id, height: 0 }]);
  chain.history.set(scriptHash(other), [{ tx_hash: s1id, height: 0 }]);
  chain.unspent.set(scriptHash(scriptA), [{ tx_hash: f1id, tx_pos: 1, height: 100, value: 20_000 }]);
  chain.times.set(100, 1_700_000_000);
  return { chain, A, f1id, s1id };
}

describe("electrum adapter: address and outspend endpoints", () => {
  it("address stats from history (chain vs mempool)", async () => {
    const { chain, A } = walletChain();
    const a = await createElectrumBackend(mockServer(chain)).getAddress(A);
    expect(a.chain_stats).toEqual({ funded_txo_count: 2, funded_txo_sum: 70_000, spent_txo_count: 0, spent_txo_sum: 0, tx_count: 1 });
    expect(a.mempool_stats).toEqual({ funded_txo_count: 0, funded_txo_sum: 0, spent_txo_count: 1, spent_txo_sum: 50_000, tx_count: 1 });
  });

  it("address txs newest first, unconfirmed first, with prevouts and fee", async () => {
    const { chain, A, f1id, s1id } = walletChain();
    const txs = await createElectrumBackend(mockServer(chain)).getAddressTxs(A);
    expect(txs.map((t) => t.txid)).toEqual([s1id, f1id]);
    expect(txs[0]!.status).toEqual({ confirmed: false });
    expect(txs[0]!.fee).toBe(1_000);
    expect(txs[0]!.vin[0]!.prevout?.scriptpubkey_address).toBe(A);
    expect(txs[1]!.vin[0]!.is_coinbase).toBe(true);
    expect(txs[1]!.status).toMatchObject({ confirmed: true, block_height: 100, block_time: 1_700_000_000 });
    // chain/:last_seen pages continue with confirmed txs only
    expect((await createElectrumBackend(mockServer(chain)).getAddressTxs(A, s1id)).map((t) => t.txid)).toEqual([f1id]);
  });

  it("utxos with block status", async () => {
    const { chain, A, f1id } = walletChain();
    const u = await createElectrumBackend(mockServer(chain)).getAddressUtxos(A);
    expect(u).toEqual([{ txid: f1id, vout: 1, value: 20_000, status: expect.objectContaining({ confirmed: true, block_height: 100 }) }]);
  });

  it("outspends: exact spent flag, spender from the script history", async () => {
    const { chain, f1id, s1id } = walletChain();
    const o = await createElectrumBackend(mockServer(chain)).getTxOutspends(f1id);
    expect(o).toEqual([{ spent: true, txid: s1id, vin: 0, status: { confirmed: false } }, { spent: false }]);
  });

  it("raw transactions are fetched once and batched", async () => {
    const { chain, A } = walletChain();
    const log: ElectrumCall[] = [];
    const b = createElectrumBackend(mockServer(chain, log));
    await b.getAddressTxs(A);
    await b.getAddressTxs(A);
    const gets = log.filter((c) => c.method === "blockchain.transaction.get");
    expect(gets.length).toBe(2);
  });

  it("rejects a server that answers with another transaction", async () => {
    const { chain, f1id, s1id } = walletChain();
    chain.txs.set(f1id, chain.txs.get(s1id)!);
    await expect(createElectrumBackend(mockServer(chain)).getTransaction(f1id)).rejects.toThrow(/different transaction/);
  });
});

describe("electrum router: mempool REST paths", () => {
  const route = (path: string, method = "GET", body: string | null = null) => {
    const { chain } = walletChain();
    return routeElectrum(createElectrumBackend(mockServer(chain)), method, path, body);
  };

  it("tip height, genesis (chain detection) and fees", async () => {
    expect(await (await route("/blocks/tip/height")).text()).toBe("900000");
    expect(await (await route("/block-height/0")).text()).toBe("000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f");
    expect(await (await route("/v1/fees/recommended")).json()).toEqual({ fastestFee: 20, halfHourFee: 10, hourFee: 2, economyFee: 2, minimumFee: 1 });
  });

  it("unknown txid is a 404, gaps are 404", async () => {
    expect((await route(`/tx/${"ab".repeat(32)}`)).status).toBe(404);
    expect((await route("/v1/historical-price?currency=USD&timestamp=1")).status).toBe(404);
    expect((await route("/address-prefix/bc1q")).status).toBe(404);
    expect((await route("/txs/test", "POST", "[]")).status).toBe(404);
  });

  it("broadcast rejection keeps the node's RPC code for broadcast.ts", async () => {
    const r = await route("/tx", "POST", "0200");
    expect(r.status).toBe(400);
    expect(await r.text()).toContain('"code":-26');
  });

  it("tx JSON and hex", async () => {
    const { chain, f1id } = walletChain();
    const b = createElectrumBackend(mockServer(chain));
    expect(((await (await routeElectrum(b, "GET", `/tx/${f1id}`, null)).json()) as MempoolTransaction).txid).toBe(f1id);
    expect(await (await routeElectrum(b, "GET", `/tx/${f1id}/hex`, null)).text()).toBe(chain.txs.get(f1id));
    expect(await (await routeElectrum(b, "GET", `/tx/${f1id}/status`, null)).json()).toMatchObject({ confirmed: true, block_height: 100 });
  });
});
