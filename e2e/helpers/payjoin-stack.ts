import type { Page } from "@playwright/test";
import * as btc from "@scure/btc-signer";
import type { WalletCoin } from "./test-wallet";

/**
 * The local Payjoin stack of scripts/payjoin-test-stack.sh (playwright.config.ts starts
 * it when PAYJOIN_E2E=1): the test receiver's control API on 3510, the test sender's on
 * 3511 and the counting relay proxy on 3502. Both bots use mainnet addresses and never
 * see a backend: what the sender publishes reaches the app through chainMock's `sender`.
 */
const BOT = "http://127.0.0.1:3510";
const SENDER = "http://127.0.0.1:3511";

/** How the receiver answers the next Originals. "fallback" = never answer (the test broadcasts the original itself). */
export async function botMode(m: "answer" | `delay:${number}` | "never" | "fallback" | "substitute"): Promise<void> {
  const res = await fetch(`${BOT}/mode`, { method: "POST", body: m === "fallback" ? "never" : m });
  if (!res.ok) throw new Error(`bot mode ${m}: ${res.status}`);
}

/** A fresh mailbox (BIP21 URI) per call; `expiry` in seconds overrides the receiver's default. */
export async function botUri(expiry?: number): Promise<string> {
  const res = await fetch(`${BOT}/uri${expiry ? `?expiry=${expiry}` : ""}`);
  if (!res.ok) throw new Error(`bot uri: ${res.status}`);
  return (await res.text()).trim();
}

/** The last Original the receiver got, as raw tx hex. */
export async function botOriginal(): Promise<string> {
  const res = await fetch(`${BOT}/original`);
  if (!res.ok) throw new Error(`bot original: ${res.status}`);
  return (await res.text()).trim();
}

/** How the test sender pays the next requests (payjoin-send-rs/src/bin/pj-test-sender.rs). */
export type SenderMode = "answer" | `patient:${number}` | `give-up:${number}` | "never" | "reuse" | "own-input" | "high-minfee" | "v1";

export async function senderMode(m: SenderMode): Promise<void> {
  const res = await fetch(`${SENDER}/mode`, { method: "POST", body: m });
  if (!res.ok) throw new Error(`sender mode ${m}: ${res.status}`);
}

/** The sender pays `uri` in the background (posts its Original, then acts as its mode says). */
/** Clear the bot's published txs, prevouts and last Original; payments still running publish nothing. */
export async function senderReset(): Promise<void> {
  const res = await fetch(`${SENDER}/reset`, { method: "POST" });
  if (!res.ok) throw new Error(`sender reset: ${res.status}`);
}

export async function senderPay(uri: string): Promise<void> {
  const res = await fetch(`${SENDER}/pay`, { method: "POST", body: uri });
  if (!res.ok) throw new Error(`sender pay: ${res.status}`);
}

/** The last Original the sender made, as raw tx hex; null before one. */
export async function senderOriginal(): Promise<string | null> {
  const res = await fetch(`${SENDER}/original`);
  return res.ok ? (await res.text()).trim() : null;
}

/** What the sender published (its "broadcasts") and the prevouts of every coin it spent. */
export async function senderState(): Promise<{ published: string[]; prevouts: { txid: string; vout: number; prevout: Prevout }[] }> {
  return (await (await fetch(`${SENDER}/state`)).json()) as { published: string[]; prevouts: { txid: string; vout: number; prevout: Prevout }[] };
}

export interface Prevout { scriptpubkey: string; scriptpubkey_asm: string; scriptpubkey_type: string; scriptpubkey_address: string; value: number }
/** The receiver's one coin, as mempool.space prevout JSON. */
export async function botUtxo(): Promise<{ txid: string; vout: number; prevout: Prevout }> {
  return (await (await fetch(`${BOT}/utxo`)).json()) as { txid: string; vout: number; prevout: Prevout };
}

const RAW = { allowUnknownInputs: true, allowUnknownOutputs: true, disableScriptCheck: true } as const;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const TYPE: Record<string, string> = { tr: "v1_p2tr", wpkh: "v0_p2wpkh", wsh: "v0_p2wsh", sh: "p2sh", pkh: "p2pkh" };

function outJson(script: Uint8Array, value: bigint): Prevout {
  let address = "";
  let type = "unknown";
  try {
    const d = btc.OutScript.decode(script);
    type = TYPE[d.type] ?? d.type;
    address = btc.Address(btc.NETWORK).encode(d);
  } catch { /* non-standard */ }
  return { scriptpubkey: hex(script), scriptpubkey_asm: "", scriptpubkey_type: type, scriptpubkey_address: address, value: Number(value) };
}

export interface ChainMock {
  /** Confirms every recorded transaction */
  mine(): void;
  /** Records `hex` as broadcast (in the mempool), as if someone else sent it */
  injectBroadcast(hex: string): void;
  /** Hex of every POST /api/tx, in order */
  broadcasts: string[];
  /** The next POST /api/tx answers 400 (nothing recorded) */
  rejectNext(): void;
}

/**
 * Stateful backend for the transactions of a payment: records POST /api/tx, serves
 * /api/tx/<txid> (with prevouts: the wallet's coins and the receiver's) and /status for
 * them, and outspends of the parents from the recorded spends. Register after the wallet mock.
 * `bot`: the receiver's coin (botUtxo(), or the native fake receiver's), or the native fake sender's; null for none.
 * `history`: an address that a recorded transaction pays gets those transactions as its
 * /address/<a>/txs (newest first; other addresses keep the wallet mock's answer).
 * `sender`: the test sender's published transactions count as broadcast (receive e2e).
 */
export async function chainMock(
  page: Page, coins: WalletCoin[], bot: { txid: string; vout: number; prevout: Prevout } | null, opts: { history?: boolean; sender?: boolean } = {},
): Promise<ChainMock> {
  const prevouts = new Map<string, Prevout>(bot ? [[`${bot.txid}:${bot.vout}`, bot.prevout]] : []);
  for (const c of coins) {
    const tx = btc.Transaction.fromRaw(Buffer.from(c.hex, "hex"), RAW);
    for (let i = 0; i < tx.outputsLength; i++) prevouts.set(`${c.txid}:${i}`, outJson(tx.getOutput(i).script!, tx.getOutput(i).amount!));
  }
  const parents = new Map<string, number>([...(bot ? [[bot.txid, 1] as [string, number]] : []), ...coins.map((c) => [c.txid, 1] as [string, number])]);
  const txs = new Map<string, { hex: string; confirmed: boolean }>();
  const broadcasts: string[] = [];
  let reject = false;

  /** The sender's publications so far, as broadcasts by someone else */
  const sync = async () => {
    if (!opts.sender) return;
    const s = await senderState();
    for (const p of s.prevouts) prevouts.set(`${p.txid}:${p.vout}`, p.prevout);
    for (const raw of s.published) record(raw);
  };
  const record = (raw: string) => {
    const id = btc.Transaction.fromRaw(Buffer.from(raw, "hex"), RAW).id;
    if (!txs.has(id)) txs.set(id, { hex: raw, confirmed: false });
    return id;
  };
  const status = (confirmed: boolean) => (confirmed ? { confirmed: true, block_height: 900_001, block_hash: "00".repeat(32), block_time: 1_765_000_000 } : { confirmed: false });
  const txJson = (id: string) => {
    const { hex: raw, confirmed } = txs.get(id)!;
    const tx = btc.Transaction.fromRaw(Buffer.from(raw, "hex"), RAW);
    let fee = 0;
    const vin = Array.from({ length: tx.inputsLength }, (_, i) => {
      const inp = tx.getInput(i);
      const op = `${hex(inp.txid!)}:${inp.index}`;
      const prevout = prevouts.get(op) ?? null;
      fee += prevout?.value ?? 0;
      return {
        txid: hex(inp.txid!), vout: inp.index!, prevout, scriptsig: "", scriptsig_asm: "",
        witness: (inp.finalScriptWitness ?? []).map(hex), is_coinbase: false, sequence: inp.sequence,
      };
    });
    const vout = Array.from({ length: tx.outputsLength }, (_, i) => outJson(tx.getOutput(i).script!, tx.getOutput(i).amount!));
    fee -= vout.reduce((a, o) => a + o.value, 0);
    return { txid: id, version: tx.version, locktime: tx.lockTime, vin, vout, size: raw.length / 2, weight: tx.weight, sigops: 0, fee, status: status(confirmed) };
  };
  /** Outspends of a parent: the recorded tx spending each output */
  const outspends = (parent: string, n: number) => Array.from({ length: n }, (_, vout) => {
    for (const [id, t] of txs) {
      const tx = btc.Transaction.fromRaw(Buffer.from(t.hex, "hex"), RAW);
      for (let i = 0; i < tx.inputsLength; i++) {
        const inp = tx.getInput(i);
        if (hex(inp.txid!) === parent && inp.index === vout) return { spent: true, txid: id, vin: i, status: status(t.confirmed) };
      }
    }
    return { spent: false };
  });

  await page.route("**/api/tx", async (r) => {
    if (r.request().method() !== "POST") return r.fallback();
    const raw = (r.request().postData() ?? "").trim();
    broadcasts.push(raw);
    if (reject) {
      reject = false;
      return r.fulfill({ status: 400, contentType: "text/plain", body: 'sendrawtransaction RPC error: {"code":-26,"message":"min relay fee not met"}' });
    }
    return r.fulfill({ status: 200, contentType: "text/plain", body: record(raw) });
  });
  if (opts.history) {
    await page.route("**/api/address/**", async (r) => {
      const [addr, sub, more] = r.request().url().split("/api/address/")[1]!.split("?")[0]!.split("/");
      if (sub !== "txs" || more) return r.fallback();
      await sync();
      const paying = [...txs.keys()].filter((id) => txJson(id).vout.some((o) => o.scriptpubkey_address === addr));
      if (paying.length === 0) return r.fallback();
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(paying.reverse().map(txJson)) });
    });
  }
  await page.route("**/api/tx/**", async (r) => {
    await sync();
    const [id, sub] = r.request().url().split("/api/tx/")[1]!.split("?")[0]!.split("/");
    if (sub === "outspends" && parents.has(id!)) {
      const n = coins.find((c) => c.txid === id) ? btc.Transaction.fromRaw(Buffer.from(coins.find((c) => c.txid === id)!.hex, "hex"), RAW).outputsLength : 1;
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(outspends(id!, n)) });
    }
    if (!txs.has(id!)) return r.fallback();
    if (!sub) return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(txJson(id!)) });
    if (sub === "status") return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(status(txs.get(id!)!.confirmed)) });
    if (sub === "hex") return r.fulfill({ status: 200, contentType: "text/plain", body: txs.get(id!)!.hex });
    if (sub === "outspends") return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(txJson(id!).vout.map(() => ({ spent: false }))) });
    return r.fallback();
  });

  return {
    mine: () => { for (const t of txs.values()) t.confirmed = true; },
    injectBroadcast: (raw) => { record(raw.trim()); },
    broadcasts,
    rejectNext: () => { reject = true; },
  };
}
