import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Address, OutScript, RawTx, NETWORK } from "@scure/btc-signer";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import {
  addressScript,
  createElectrumBackend,
  decodeTx,
  dustThreshold,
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
  /** Script hashes whose history the server refuses (over its limit). */
  refused?: Set<string>;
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
          if (chain.refused?.has(p as string)) return { error: { code: 1, message: "Too many history entries" } };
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
  return { chain, A, scriptA, other, f1id, s1id };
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

describe("electrum adapter: mempool.space shapes on busy scripts", () => {
  /** `n` coinbase-funded txs paying A, heights from `from` upward (0 = mempool). */
  function busy(chain: Chain, scriptA: string, n: number, from: number) {
    const coinbaseIn = { txid: "0".repeat(64), vout: 0xffffffff, scriptsig: "0101", sequence: 0xffffffff };
    return Array.from({ length: n }, (_, i) => {
      const hex = encode(2, from + i + 1, [coinbaseIn], [{ scriptpubkey: scriptA, value: 1_000 + i }]);
      chain.txs.set(txidOf(hex), hex);
      return { tx_hash: txidOf(hex), height: from ? from + i : 0 };
    });
  }

  it("first address page: up to 50 mempool and 50 confirmed txs, then 25 per chain page", async () => {
    const { chain, A, scriptA } = walletChain();
    const items = [...busy(chain, scriptA, 3, 0), ...busy(chain, scriptA, 60, 200)];
    chain.history.set(scriptHash(scriptA), items);
    const b = createElectrumBackend(mockServer(chain));
    const first = await b.getAddressTxs(A);
    expect(first.length).toBe(53);
    expect(first.filter((t) => !t.status.confirmed).length).toBe(3);
    expect((await b.getAddressTxs(A, first.at(-1)!.txid)).length).toBe(10);
  });

  it("outspends: the spender is searched from the funding block on", async () => {
    const { chain, scriptA, f1id, s1id } = walletChain();
    // 60 later txs on the same script would push s1 out of a newest-first window
    chain.history.set(scriptHash(scriptA), [{ tx_hash: f1id, height: 100 }, { tx_hash: s1id, height: 101 }, ...busy(chain, scriptA, 60, 200)]);
    const o = await createElectrumBackend(mockServer(chain)).getTxOutspends(f1id);
    expect(o[0]).toMatchObject({ spent: true, txid: s1id, vin: 0, status: { confirmed: true, block_height: 101 } });
  });

  it("address scripts: segwit from bech32 words, an off-curve taproot key included", () => {
    for (const a of ["bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", "bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297", "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"]) {
      expect(bytesToHex(addressScript(a))).toBe(bytesToHex(OutScript.encode(Address(NETWORK).decode(a))));
    }
    // A valid address whose key is not on the curve (unspendable): esplora serves it, scure's encoder refuses it
    expect(bytesToHex(addressScript("bc1pes5mfje89xdr6uh4qu6p4m0r8d6nz3tvgagtwgv99yalqwzyhdzqrl3mnu"))).toMatch(/^5120[0-9a-f]{64}$/);
    expect(() => addressScript("bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdx")).toThrow();
  });
});

describe("electrum adapter: servers that refuse large histories", () => {
  it("tx height from another script when one history is refused", async () => {
    const { chain, scriptA, other, s1id } = walletChain();
    chain.history.set(scriptHash(scriptA), [{ tx_hash: s1id, height: 101 }]);
    chain.refused = new Set([scriptHash(other)]);
    const tx = await createElectrumBackend(mockServer(chain)).getTransaction(s1id);
    expect(tx.status).toMatchObject({ confirmed: true, block_height: 101 });
  });

  it("every history refused: a final 400, never a confirmed tx shown as unconfirmed", async () => {
    const { chain, scriptA, f1id } = walletChain();
    chain.refused = new Set([scriptHash(scriptA)]);
    const r = await routeElectrum(createElectrumBackend(mockServer(chain)), "GET", `/tx/${f1id}`, null);
    expect(r.status).toBe(400);
    expect(await r.text()).toMatch(/Too many/);
  });

  it("every history refused: the height from a verbose transaction.get (Fulcrum, electrs)", async () => {
    const { chain, scriptA, f1id } = walletChain();
    chain.refused = new Set([scriptHash(scriptA)]);
    const server = mockServer(chain);
    const verbose = async (calls: ElectrumCall[]) => {
      const res = await server(calls);
      return calls.map((c, i) =>
        c.method === "blockchain.transaction.get" && c.params[1] === true
          ? { result: { confirmations: 900_000 - 100 + 1, blockhash: parseHeader(header(100, 1_700_000_000)).hash } }
          : res[i]!,
      );
    };
    const tx = await createElectrumBackend(verbose).getTransaction(f1id);
    expect(tx.status).toMatchObject({ confirmed: true, block_height: 100, block_time: 1_700_000_000 });
  });

  it("outspends: a refused history keeps the spent flag without the spender", async () => {
    const { chain, other, s1id } = walletChain();
    chain.refused = new Set([scriptHash(other)]);
    expect(await createElectrumBackend(mockServer(chain)).getTxOutspends(s1id)).toEqual([{ spent: true }]);
  });
});

describe("electrum adapter: local /txs/test policy checks", () => {
  const witness = ["30".repeat(71), "02" + "11".repeat(32)];
  const test = async (vin: { txid: string; vout: number }[], vout: { scriptpubkey: string; value: number }[], version = 2) => {
    const { chain } = walletChain();
    const hex = encode(version, 0, vin.map((v) => ({ ...v, scriptsig: "", sequence: 0xfffffffd, witness })), vout);
    const r = await routeElectrum(createElectrumBackend(mockServer(chain)), "POST", "/txs/test", JSON.stringify([hex]));
    return r.status === 404 ? "pass" : ((await r.json()) as { "reject-reason": string }[])[0]!["reject-reason"];
  };

  it("passes a valid spend (a 404: scripts are not verified)", async () => {
    const { f1id, other } = walletChain();
    expect(await test([{ txid: f1id, vout: 1 }], [{ scriptpubkey: other, value: 19_000 }])).toBe("pass");
  });
  it("rejects spent, unknown and overspent inputs", async () => {
    const { f1id, other } = walletChain();
    expect(await test([{ txid: f1id, vout: 0 }], [{ scriptpubkey: other, value: 40_000 }])).toBe("missing-inputs");
    expect(await test([{ txid: "ab".repeat(32), vout: 0 }], [{ scriptpubkey: other, value: 1_000 }])).toBe("missing-inputs");
    expect(await test([{ txid: f1id, vout: 1 }], [{ scriptpubkey: other, value: 21_000 }])).toBe("bad-txns-in-belowout");
  });
  it("rejects a fee below the relay fee, dust and a bad version", async () => {
    const { f1id, other, scriptA } = walletChain();
    expect(await test([{ txid: f1id, vout: 1 }], [{ scriptpubkey: other, value: 19_950 }])).toBe("min relay fee not met");
    expect(await test([{ txid: f1id, vout: 1 }], [{ scriptpubkey: other, value: 18_000 }, { scriptpubkey: scriptA, value: 293 }])).toBe("dust");
    expect(await test([{ txid: f1id, vout: 1 }], [{ scriptpubkey: other, value: 19_000 }], 4)).toBe("version");
  });
  it("dust thresholds match Bitcoin Core", () => {
    expect(dustThreshold("76a914" + "00".repeat(20) + "88ac")).toBe(546); // P2PKH
    expect(dustThreshold("a914" + "00".repeat(20) + "87")).toBe(540); // P2SH
    expect(dustThreshold("0014" + "00".repeat(20))).toBe(294); // P2WPKH
    expect(dustThreshold("0020" + "00".repeat(32))).toBe(330); // P2WSH
    expect(dustThreshold("5120" + "00".repeat(32))).toBe(330); // P2TR
  });
});
