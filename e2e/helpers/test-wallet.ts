import type { Page } from "@playwright/test";
import * as btc from "@scure/btc-signer";
import { HDKey } from "@scure/bip32";
import { mockExtraTxs, mockWalletAddresses, type MockTx } from "./mock-api";
import { History } from "../../src/lib/analysis/__tests__/fixtures/wallet-history";

// Test-only signer key; the page only ever sees the account xpub in a descriptor with its origin.
export const MASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(5));
export const FP = MASTER.fingerprint.toString(16).padStart(8, "0");
const ACCOUNT = MASTER.derive("m/86'/0'/0'");
export const XPUB = ACCOUNT.publicExtendedKey;
export const DESCRIPTOR = `tr([${FP}/86h/0h/0h]${XPUB}/<0;1>/*)`;
export const addr = (chain: number, i: number) => btc.p2tr(ACCOUNT.deriveChild(chain).deriveChild(i).publicKey!.subarray(1)).address!;

const RAW = { allowUnknownInputs: true, allowUnknownOutputs: true } as const;

/** The "hardware signer": signs every input of `b64` the test key owns. */
export function signPsbt(b64: string): string {
  const tx = btc.Transaction.fromPSBT(Uint8Array.from(Buffer.from(b64, "base64")), RAW);
  if (tx.sign(MASTER as unknown as Parameters<btc.Transaction["sign"]>[0]) === 0) throw new Error("nothing signed");
  return Buffer.from(tx.toPSBT()).toString("base64");
}

export interface WalletCoin { txid: string; vout: number; address: string; value: number; hex: string }

/**
 * Two mainnet P2TR coins (150,000 and 90,000 sats) at receive addresses 0 and 1. Their parent
 * transactions are real (txid = hash of the served /hex), so a session's original can be
 * finalized from the backend's parents. Returns the coins.
 */
export async function mockWallet(page: Page): Promise<WalletCoin[]> {
  const h = new History();
  h.receive(addr(0, 0), 150_000, 100);
  h.receive(addr(0, 1), 90_000, 101);
  const coins: WalletCoin[] = h.txs.map((tx, i) => {
    const raw = new btc.Transaction(RAW);
    raw.addInput({ txid: (i + 1).toString(16).padStart(64, "e"), index: 0 });
    for (const o of tx.vout) raw.addOutputAddress(o.scriptpubkey_address!, BigInt(o.value));
    tx.txid = raw.id;
    return { txid: raw.id, vout: 0, address: tx.vout[0]!.scriptpubkey_address!, value: tx.vout[0]!.value, hex: raw.hex };
  });
  const infos = h.infos([{ address: addr(0, 0), isChange: false, index: 0 }, { address: addr(0, 1), isChange: false, index: 1 }]);
  await mockExtraTxs(page, h.txs as unknown as MockTx[]);
  await mockWalletAddresses(page, Object.fromEntries(infos.map((i) => [i.derived.address, {
    txs: i.txs as unknown as MockTx[],
    utxos: i.utxos,
    fundedSats: i.addressData!.chain_stats.funded_txo_sum,
    fundedCount: i.addressData!.chain_stats.funded_txo_count,
  }])));
  const hexes = new Map(coins.map((c) => [c.txid, c.hex]));
  await page.route("**/api/tx/*/hex", (r) => {
    const hex = hexes.get(r.request().url().split("/api/tx/")[1]!.split("/")[0]!);
    return hex ? r.fulfill({ status: 200, body: hex, contentType: "text/plain" }) : r.fallback();
  });
  await page.route("**/api/blocks/tip/height", (r) => r.fulfill({ status: 200, body: "900000", contentType: "text/plain" }));
  await page.route("**/api/v1/fees/recommended", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ fastestFee: 5, halfHourFee: 4, hourFee: 3, economyFee: 2, minimumFee: 1 }) }));
  return coins;
}
