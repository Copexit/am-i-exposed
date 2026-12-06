/**
 * Electrum vs mempool.space parity, against REAL servers (network, slow).
 * Not part of `pnpm test` or CI. Run: `pnpm parity:electrum`.
 *
 * Env: ELECTRUM_MAINNET (default ssl://electrum.blockstream.info:50002),
 * ELECTRUM_SIGNET / ELECTRUM_TESTNET4 (default mempool.space's electrs, skipped when unreachable),
 * PARITY_ONLY=paths|analysis|wallet, PARITY_HEAVY=1 adds the heavily reused addresses,
 * PARITY_TRACE_TIMEOUT=<s> raises the chain trace budget (default 30 s) on both sides,
 * PARITY_FILTER=<prefix,...> limits the txids and addresses.
 *
 * For each public example from docs/testing-reference.md it diffs every mempool REST
 * path the app calls (field by field, minus ALLOWED) and the app's own analysis
 * (runTxidAnalysis / runAddressAnalysis / wallet scan + auditWallet) on both backends.
 * Fiat prices are blocked on both sides: Electrum has none (ELECTRUM_GAPS.price).
 */
import tls from "node:tls";
import net from "node:net";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { createElectrumBackend, routeElectrum, type ElectrumTransport, type ElectrumResponse } from "@/lib/api/electrum";
import { createMempoolClient } from "@/lib/api/mempool";
import { runTxidAnalysis } from "@/lib/analysis/run-txid-analysis";
import { runAddressAnalysis } from "@/lib/analysis/run-address-analysis";
import { DEFAULT_ANALYSIS_SETTINGS, saveAnalysisSettings } from "@/lib/analysis/settings";
import { parseXpub } from "@/lib/bitcoin/descriptor";
import { scanChain, walletChains } from "@/lib/wallet/scan";
import { auditWallet, type WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { ApiClient } from "@/lib/api/client";
import type { Finding } from "@/lib/types";

// Happy eyeballs' default 250 ms per address fails on slow links (fetch and sockets)
net.setDefaultAutoSelectFamilyAttemptTimeout(5000);

// ── Node Electrum transport (newline JSON-RPC, pipelined, one connection) ──────

function nodeTransport(url: string): ElectrumTransport {
  const m = /^(ssl|tcp):\/\/([^:/]+):(\d+)$/.exec(url);
  if (!m) throw new Error(`Bad Electrum URL ${url}`);
  const [, proto, host, port] = m as unknown as [string, string, string, string];
  let sock: net.Socket | null = null;
  let ready: Promise<void> | null = null;
  let nextId = 1;
  const pending = new Map<number, (r: ElectrumResponse) => void>();

  function send(method: string, params: unknown[]): Promise<ElectrumResponse> {
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      sock!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  function connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      // Public data only: certificates are not checked (many public Fulcrum servers are self-signed)
      const opts = { host, port: +port };
      const s = proto === "ssl" ? tls.connect({ ...opts, servername: host, rejectUnauthorized: false }) : net.connect(opts);
      s.setTimeout(120_000, () => s.destroy(new Error("Electrum timeout")));
      let buf = "";
      s.on("data", (d) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
          const cb = msg.id !== undefined ? pending.get(msg.id) : undefined;
          if (cb) {
            pending.delete(msg.id!);
            cb(msg);
          }
        }
      });
      const fail = (e: Error) => {
        sock = null;
        ready = null;
        for (const cb of pending.values()) cb({ error: { message: e.message } });
        pending.clear();
        reject(e);
      };
      s.on("error", fail);
      s.on("close", () => fail(new Error("Electrum connection closed")));
      s.once(proto === "ssl" ? "secureConnect" : "connect", () => {
        sock = s;
        send("server.version", ["am-i-exposed-parity", "1.4"]).then(() => resolve(), reject);
      });
    });
  }
  const transport: ElectrumTransport = async (list) => {
    ready ??= connect();
    await ready;
    return Promise.all(list.map((c) => send(c.method, c.params)));
  };
  return transport;
}

// ── fetch routing: ssl:// and tcp:// go to the Electrum backend ───────────────

const backends = new Map<string, ReturnType<typeof createElectrumBackend>>();
const realFetch = globalThis.fetch;
globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  // Fiat prices: an Electrum gap, blocked on both sides so the rest compares like for like
  if (url.includes("/v1/historical-price")) return new Response("Not found", { status: 404 });
  const m = /^((?:ssl|tcp):\/\/[^/]+)(\/.*)$/.exec(url);
  if (!m) return realFetch(input, init);
  const server = m[1]!;
  let b = backends.get(server);
  if (!b) backends.set(server, (b = createElectrumBackend(nodeTransport(server))));
  try {
    return await routeElectrum(b, (init?.method ?? "GET").toUpperCase(), m[2]!, typeof init?.body === "string" ? init.body : null);
  } catch (e) {
    throw new TypeError(e instanceof Error ? e.message : String(e));
  }
};

// ── Diffs ─────────────────────────────────────────────────────────────────────

/** Fields Electrum cannot know or that move between two requests. */
const ALLOWED: RegExp[] = [
  /\.sigops$/, // not in MempoolTransaction, no caller reads it
];

function diff(a: unknown, b: unknown, path: string, out: string[]): void {
  if (ALLOWED.some((re) => re.test(path))) return;
  if (a === b) return;
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) diff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`, out);
    return;
  }
  out.push(`${path}: mempool=${JSON.stringify(a)?.slice(0, 80)} electrum=${JSON.stringify(b)?.slice(0, 80)}`);
}

async function getBoth(mempool: string, electrum: string, path: string): Promise<[unknown, unknown]> {
  const one = async (base: string) => {
    for (let i = 0; ; i++) {
      const r = await fetch(base + path).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
      // Network flakes (mempool.space under load) and rate limits are retried, server answers are not
      if (typeof r === "string" && r === "fetch failed" && i < 5) {
        await new Promise((res) => setTimeout(res, 2000 * (i + 1)));
        continue;
      }
      if (typeof r === "string") return `ERROR ${r}`;
      if (r.status === 429 && i < 5) {
        await new Promise((res) => setTimeout(res, 2000 * (i + 1)));
        continue;
      }
      const t = await r.text();
      if (!r.ok) return `HTTP ${r.status}`;
      try {
        return JSON.parse(t) as unknown;
      } catch {
        return t;
      }
    }
  };
  return Promise.all([one(mempool), one(electrum)]);
}

type Row = { path: string; status: string };
const rows: Row[] = [];
const analysisRows: string[] = [];

/** Lists of txs: order and membership first, then each tx by txid. */
async function comparePath(mempool: string, electrum: string, path: string, label = path) {
  const [a, b] = await getBoth(mempool, electrum, path);
  const out: string[] = [];
  const isTxList = (v: unknown): v is { txid: string }[] => Array.isArray(v) && v.every((x) => x && typeof x === "object" && "txid" in x);
  if (isTxList(a) && isTxList(b) && !path.endsWith("/outspends")) {
    // esplora lists UTXOs in no particular order
    const key = (x: { txid: string; vout?: unknown }) => x.txid + (typeof x.vout === "number" ? `:${x.vout}` : "");
    const ka = a.map(key);
    const kb = b.map(key);
    const sortedSame = [...ka].sort().join() === [...kb].sort().join();
    if (!sortedSame) out.push(`members differ: mempool ${ka.length} [${ka.slice(0, 3).join(" ")}...] electrum ${kb.length} [${kb.slice(0, 3).join(" ")}...]`);
    else if (!path.endsWith("/utxo") && ka.join() !== kb.join()) {
      const i = ka.findIndex((k, j) => k !== kb[j]);
      const h = (v: unknown) => (v as { status?: { block_height?: number } }).status?.block_height;
      out.push(`order differs at ${i}: mempool ${ka[i]?.slice(0, 8)}@${h(a[i])} electrum ${kb[i]?.slice(0, 8)}@${h(b[i])}`);
    }
    const byKey = new Map(b.map((x, i) => [kb[i], x]));
    a.forEach((x, i) => {
      const y = byKey.get(ka[i]);
      if (y) diff(x, y, `[${ka[i]!.slice(0, 8)}]`, out);
    });
  } else diff(a, b, "", out);
  rows.push({ path: label, status: out.length ? out.slice(0, 8).join("\n    ") + (out.length > 8 ? `\n    (+${out.length - 8} more)` : "") : "match" });
  return out;
}

const findingKey = (f: Finding) => `${f.id}(${f.scoreImpact > 0 ? "+" : ""}${f.scoreImpact})`;
function compareFindings(label: string, a: { grade: string; score: number; findings: Finding[] } | null, b: typeof a) {
  if (!a || !b) {
    analysisRows.push(`${label}: mempool=${a ? `${a.grade} ${a.score}` : "none"} electrum=${b ? `${b.grade} ${b.score}` : "none"}`);
    process.stdout.write(`${analysisRows.at(-1)}\n`);
    return;
  }
  const fa = a.findings.map(findingKey).sort();
  const fb = b.findings.map(findingKey).sort();
  const onlyA = fa.filter((x) => !fb.includes(x));
  const onlyB = fb.filter((x) => !fa.includes(x));
  const same = a.grade === b.grade && a.score === b.score && !onlyA.length && !onlyB.length;
  analysisRows.push(
    same
      ? `${label}: MATCH ${a.grade} ${a.score} (${fa.length} findings)`
      : `${label}: DIFF mempool ${a.grade} ${a.score} / electrum ${b.grade} ${b.score}; only mempool: ${onlyA.join(", ") || "-"}; only electrum: ${onlyB.join(", ") || "-"}`,
  );
  process.stdout.write(`${analysisRows.at(-1)}\n`);
}

// ── Cases (public examples from docs/testing-reference.md and src/lib/constants.ts) ──

const MAINNET = { mempool: "https://mempool.space/api", electrum: process.env.ELECTRUM_MAINNET ?? "ssl://electrum.blockstream.info:50002" };
/** PARITY_FILTER=<prefix>,<prefix>: only the txids and addresses starting with one of them. */
const pick = (s: string) => !process.env.PARITY_FILTER || process.env.PARITY_FILTER.split(",").some((p) => s.startsWith(p));
const TXIDS = [
  "323df21f0b0756f98336437aa3d2fb87e02b59f1946b714a7b09df04d429dec2", // Whirlpool
  "4f112abd2eefe3484a7bbf7c1731f784cba19de677468835145e9c448fb18b7d", // JoinMarket
  "0bf67b1f05326afbd613e11631a2b86466ac7e255499f6286e31b9d7d889cee7", // Taproot + OP_RETURN
  "60a20bd93aa49ab4b28d514ec10b06e1829ce6818ec06cd3aabd013ebcdc4bb1", // bare multisig
  "8bae12b5f4c088d940733dcd1455efc6a3a69cf9340e17a981286d3778615684", // OP_RETURN charley
  "0b6461de422c46a221db99608fcbe0326e4f2325ebf2a47c9faf660ed61ee6a4", // legacy P2PKH
  "655c533bf059721cec9d3d70b3171a07997991a02fedfa1c9b593abc645e1cc5", // dust 555
  "37777defed8717c581b4c0509329550e344bdc14ac38f71fc050096887e535c8", // taproot script path
  "7723b1bba65cfe805e9dc19fd3981791bdd0984afd5d144bf78abc3bdd522577", // HodlHodl escrow (P2SH multisig)
  "5f0080e3f0acfde005b9c7149f12880be273eea01ca3a3b867f642ac9bf273cc", // Whirlpool Ashigaru
  "8cbe332206ffc1ea3f3ffb6aeb5ac7306310bd991260de0e09845a45f70af85a", // sweep
  "40b88e16fe9881eb89df76265ccf2d46abfd1071a94dae8e413efc0d83d3df18", // consolidation
  "4c18b982836006cbe54661942f632f10b9cc0072e97a32feeea77abd8c7c8c3c", // address reuse
  "6cb2433f28177a3b07073a0eb34a527ba6d7dd7483cccb394f88321373c0ed20", // JoinMarket
  "19a79be39c05a0956c7d1f9f28ee6f1091096247b0906b6a8536dd7f400f2358", // Stonewall
  "8c04765862e8b6d9c122e83cc361e21ab24f0f4c1f48a37385620b917d0d041c", // post-mix spend
  "6c7edc23fde3cd48aa7aaa5ed3c2a64cf605f4d3364d820d3be54a721b64b92a", // coinbase
  "aefda8a740b3afd49b23412eaae746224977db24be31706c050e24e950e96271", // batch payment
].filter(pick);
const ADDRESSES = [
  "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq",
  "bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297",
  "bc1qqmmzt02nu4rqxe03se2zqpw63k0khnwq959zxq", // HodlHodl fee address
  "bc1qfy0hw3txwtkr6xrhk965vjkqqcdn5vx2lrt64a", // Bisq maker fee (~400 txs)
  "bc1pes5mfje89xdr6uh4qu6p4m0r8d6nz3tvgagtwgv99yalqwzyhdzqrl3mnu", // fresh
  ...(process.env.PARITY_HEAVY ? ["1HB5XMLmzFVj8ALj6mfBsbifRoD4miY36v", "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"] : []),
].filter(pick);
const ZPUB = "zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs";
const TEST_NETS = [
  { name: "signet", mempool: "https://mempool.space/signet/api", electrum: process.env.ELECTRUM_SIGNET ?? "ssl://mempool.space:60602" },
  { name: "testnet4", mempool: "https://mempool.space/testnet4/api", electrum: process.env.ELECTRUM_TESTNET4 ?? "ssl://mempool.space:40002" },
];
const only = process.env.PARITY_ONLY;
if (process.env.PARITY_TRACE_TIMEOUT) saveAnalysisSettings({ ...DEFAULT_ANALYSIS_SETTINGS, timeout: Number(process.env.PARITY_TRACE_TIMEOUT) });
const T = 30 * 60_000;

async function txPaths(n: { mempool: string; electrum: string }, txid: string) {
  for (const s of ["", "/hex", "/status", "/outspends"]) await comparePath(n.mempool, n.electrum, `/tx/${txid}${s}`);
}
async function addressPaths(n: { mempool: string; electrum: string }, a: string) {
  await comparePath(n.mempool, n.electrum, `/address/${a}`);
  await comparePath(n.mempool, n.electrum, `/address/${a}/utxo`);
  const [page] = await getBoth(n.mempool, n.electrum, `/address/${a}/txs`);
  await comparePath(n.mempool, n.electrum, `/address/${a}/txs`);
  const last = Array.isArray(page) ? (page as { txid: string; status: { confirmed: boolean } }[]).filter((t) => t.status.confirmed).at(-1) : undefined;
  if (last && (page as unknown[]).length >= 25) await comparePath(n.mempool, n.electrum, `/address/${a}/txs/chain/${last.txid}`, `/address/${a}/txs/chain/<last of page 1>`);
}

const deps = (api: ApiClient, isCustomApi: boolean) => ({
  api,
  controller: new AbortController(),
  network: "mainnet",
  isCustomApi,
  analysisSettingsForCache: DEFAULT_ANALYSIS_SETTINGS,
  onStep: () => {},
  setState: () => {},
  t: (k: string) => k,
});
const client = (base: string) => createMempoolClient(base, { timeoutMs: 120_000 }) as unknown as ApiClient;

describe("Electrum parity (real servers)", () => {
  it.runIf(!only || only === "paths")("REST paths, mainnet", { timeout: T }, async () => {
    await comparePath(MAINNET.mempool, MAINNET.electrum, "/block-height/0");
    const [ta, tb] = await getBoth(MAINNET.mempool, MAINNET.electrum, "/blocks/tip/height");
    rows.push({ path: "/blocks/tip/height", status: Math.abs(Number(ta) - Number(tb)) <= 1 ? "match (within 1 block)" : `mempool=${String(ta)} electrum=${String(tb)}` });
    for (const t of TXIDS) await txPaths(MAINNET, t);
    for (const a of ADDRESSES) await addressPaths(MAINNET, a);
  });

  it.runIf(!only || only === "paths")("REST paths, signet / testnet4", { timeout: T }, async () => {
    for (const n of TEST_NETS) {
      const [, genesis] = await getBoth(n.mempool, n.electrum, "/block-height/0").catch(() => [null, null]);
      if (typeof genesis !== "string" || genesis.startsWith("HTTP")) {
        rows.push({ path: `${n.name}: ${n.electrum}`, status: "unreachable, skipped" });
        continue;
      }
      await comparePath(n.mempool, n.electrum, "/block-height/0", `${n.name} /block-height/0`);
      // A few txs of a recent block (public chain data, nothing personal)
      const height = Number(await (await fetch(`${n.mempool}/blocks/tip/height`)).text()) - 3;
      const hash = (await (await fetch(`${n.mempool}/block-height/${height}`)).text()).trim();
      const txids = ((await (await fetch(`${n.mempool}/block/${hash}/txids`)).json()) as string[]).slice(0, 4);
      for (const t of txids) await txPaths(n, t);
      const tx = (await (await fetch(`${n.mempool}/tx/${txids[1] ?? txids[0]}`)).json()) as { vout: { scriptpubkey_address?: string }[] };
      const addr = tx.vout.find((o) => o.scriptpubkey_address)?.scriptpubkey_address;
      if (addr) await addressPaths(n, addr);
    }
  });

  it.runIf(!only || only === "analysis")("analysis pipeline, mainnet", { timeout: T }, async () => {
    for (const txid of TXIDS) {
      const run = (base: string) => runTxidAnalysis(txid, deps(client(base), true)).then((r) => r.result, (e: unknown) => { analysisRows.push(`${txid.slice(0, 8)} ${base}: ERROR ${String(e)}`); return null; });
      compareFindings(`tx ${txid.slice(0, 8)}`, await run(MAINNET.mempool), await run(MAINNET.electrum));
    }
    for (const a of ADDRESSES) {
      const run = (base: string) =>
        runAddressAnalysis(a, deps(client(base), true)).then(
          (r) => r.result ?? (r.preSendResult ? { grade: r.preSendResult.riskLevel, score: 0, findings: r.preSendResult.findings } : null),
          (e: unknown) => { analysisRows.push(`${a.slice(0, 10)} ${base}: ERROR ${String(e)}`); return null; },
        );
      compareFindings(`address ${a.slice(0, 10)}`, await run(MAINNET.mempool), await run(MAINNET.electrum));
    }
  });

  it.runIf(!only || only === "wallet")("wallet audit (zpub), mainnet", { timeout: T }, async () => {
    const audit = async (base: string) => {
      const parsed = parseXpub(ZPUB);
      const infos: WalletAddressInfo[] = [];
      const failed: string[] = [];
      for (const chain of walletChains(parsed)) {
        const r = await scanChain(parsed, chain, client(base), new AbortController().signal, true, 20, (i) => infos.push(i));
        failed.push(...r.failed);
      }
      return { addrs: infos.length, failed: failed.length, ...auditWallet(infos, failed) };
    };
    const [a, b] = [await audit(MAINNET.mempool), await audit(MAINNET.electrum)];
    analysisRows.push(`wallet scanned addresses: mempool ${a.addrs} (failed ${a.failed}) / electrum ${b.addrs} (failed ${b.failed})`);
    compareFindings("wallet zpub", a, b);
  });

  it("report", () => {
    const report = "\n== REST path parity ==\n" + rows.map((r) => `${r.path}\n    ${r.status}`).join("\n") + "\n\n== Analysis parity ==\n" + analysisRows.join("\n") + "\n";
    const file = join(tmpdir(), "electrum-parity-report.txt");
    writeFileSync(file, report);
    process.stdout.write(report + `\nReport written to ${file}\n`);
    expect(true).toBe(true);
  });
});
