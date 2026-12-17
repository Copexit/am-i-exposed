/**
 * Private wallet-to-wallet migration (v0): the planner. One transaction per coin
 * (coins on one address go together, they are linked already), each at its own
 * random height in the window, with its own fee rate. Pure: no React, no network.
 * Design: docs/superpowers/specs/2026-12-13-wallet-migration-design.md
 */
import { INPUT_VB, scriptType } from "@/lib/analysis/coin-selection";
import { cryptoRandom, dustLimit } from "@/lib/wallet/psbt-builder";

export type RowStatus = "planned" | "signed" | "sent" | "confirmed" | "missed" | "dead";
export interface MigrationCoin { txid: string; vout: number; value: number; address: string; chain: 0 | 1; index: number; confirmed: boolean }
export interface MigrationRow {
  /** First coin's "txid:vout" */
  id: string;
  /** One coin, or several on the same address */
  coins: MigrationCoin[];
  /** Broadcast height = nLockTime */
  height: number;
  status: RowStatus;
  destIndex?: number;
  destAddress?: string;
  fee?: number;
  signedHex?: string;
  txid?: string;
}
export interface Skipped { coin: MigrationCoin; reason: "unconfirmed" | "dust" }

type Random = (n: number) => number;

export const BLOCKS_PER_DAY = 144;
export const WINDOW_DAYS = [7, 30, 60, 90] as const;
/** Siblings (coins born in one transaction) at least this many blocks apart, when the window allows */
const SIBLING_GAP = BLOCKS_PER_DAY;
/** Output vbytes per destination script type */
const OUTPUT_VB = { p2wpkh: 31, p2tr: 43, p2sh: 32, p2pkh: 34 } as const;

export const coinsTotal = (coins: readonly MigrationCoin[]) => coins.reduce((s, c) => s + c.value, 0);

/** Coins grouped by address, in first-seen order: the only merges a plan makes. */
export function groupCoins(coins: MigrationCoin[]): MigrationCoin[][] {
  const by = new Map<string, MigrationCoin[]>();
  for (const c of coins) by.set(c.address, [...(by.get(c.address) ?? []), c]);
  return [...by.values()];
}

/** Estimated vsize: 11 vB of header, the inputs, one output to the destination. */
export function rowVsize(coins: MigrationCoin[], destAddress: string): number {
  return 11 + OUTPUT_VB[scriptType(destAddress)] + coins.reduce((s, c) => s + INPUT_VB[scriptType(c.address)], 0);
}

/** n uniform draws in (from, to], sorted, collisions moved to the nearest free height. */
export function drawHeights(n: number, from: number, to: number, random: Random = cryptoRandom): number[] {
  const span = Math.max(to - from, n);
  const h = Array.from({ length: n }, () => from + 1 + random(span)).sort((a, b) => a - b);
  for (let i = 1; i < n; i++) h[i] = Math.max(h[i]!, h[i - 1]! + 1);
  // Bumped past the end: pushed back down, still distinct
  const top = from + span;
  for (let i = n - 1; i >= 0; i--) h[i] = Math.min(h[i]!, i === n - 1 ? top : h[i + 1]! - 1);
  return h;
}

/** Shortfall of the sibling rule over every sibling pair: 0 when it holds. */
function siblingCost(rows: readonly MigrationRow[], minGap: number): number {
  const order = rows.map((r, i) => i).sort((a, b) => rows[a]!.height - rows[b]!.height);
  const rank = new Map(order.map((i, k) => [i, k]));
  const byTx = new Map<string, number[]>();
  rows.forEach((r, i) => { for (const t of new Set(r.coins.map(c => c.txid))) byTx.set(t, [...(byTx.get(t) ?? []), i]); });
  let cost = 0;
  for (const idx of byTx.values()) {
    for (let a = 0; a < idx.length; a++) for (let b = a + 1; b < idx.length; b++) {
      const i = idx[a]!, j = idx[b]!;
      if (Math.abs(rank.get(i)! - rank.get(j)!) <= 1) cost += minGap;
      cost += Math.max(0, minGap - Math.abs(rows[i]!.height - rows[j]!.height));
    }
  }
  return cost;
}

/**
 * Coins born in one transaction are not broadcast next to each other: greedy height swaps
 * until no swap lowers the shortfall. With nothing to swap with (only siblings) the heights stay.
 */
export function spaceSiblings(rows: MigrationRow[], minGap = SIBLING_GAP): MigrationRow[] {
  const out = rows.map(r => ({ ...r }));
  let cost = siblingCost(out, minGap);
  // ponytail: O(n^2) swap search per step, fine for wallet-sized plans (hundreds of coins)
  for (let step = 0; cost > 0 && step < out.length * 4; step++) {
    let best: [number, number] | null = null;
    let bestCost = cost;
    for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) {
      [out[i]!.height, out[j]!.height] = [out[j]!.height, out[i]!.height];
      const c = siblingCost(out, minGap);
      if (c < bestCost) { bestCost = c; best = [i, j]; }
      [out[i]!.height, out[j]!.height] = [out[j]!.height, out[i]!.height];
    }
    if (!best) break;
    const [i, j] = best;
    [out[i]!.height, out[j]!.height] = [out[j]!.height, out[i]!.height];
    cost = bestCost;
  }
  return out;
}

function shuffle<T>(list: T[], random: Random): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** Rows for every confirmed coin worth moving, heights spread over the window. */
export function planMigration(p: { coins: MigrationCoin[]; tip: number; windowDays: number; topRate: number; sampleDest: string; random?: Random }): { rows: MigrationRow[]; skipped: Skipped[] } {
  const random = p.random ?? cryptoRandom;
  const skipped: Skipped[] = p.coins.filter(c => !c.confirmed).map(coin => ({ coin, reason: "unconfirmed" }));
  const groups: MigrationCoin[][] = [];
  for (const g of groupCoins(p.coins.filter(c => c.confirmed))) {
    if (coinsTotal(g) - feeFor(p.topRate, rowVsize(g, p.sampleDest)) < dustLimit(p.sampleDest)) skipped.push(...g.map(coin => ({ coin, reason: "dust" as const })));
    else groups.push(g);
  }
  const heights = drawHeights(groups.length, p.tip, p.tip + p.windowDays * BLOCKS_PER_DAY, random);
  // Shuffled before the heights are handed out: the broadcast order says nothing about the wallet's order
  const rows = shuffle(groups, random).map((coins, i): MigrationRow => ({ id: `${coins[0]!.txid}:${coins[0]!.vout}`, coins, height: heights[i]!, status: "planned" }));
  return { rows: spaceSiblings(rows), skipped };
}

/** The fee band at least 1 sat/vB wide around its center, never under 1 sat/vB. */
export function widenBand(band: { lo: number; hi: number }): { lo: number; hi: number } {
  let { lo, hi } = band;
  if (hi - lo < 1) { const c = (lo + hi) / 2; lo = c - 0.5; hi = c + 0.5; }
  if (lo < 1) { hi += 1 - lo; lo = 1; }
  return { lo, hi };
}

/**
 * n distinct fee rates with two decimals, none an integer, inside the band (widened to
 * at least 1 sat/vB around its center, never under 1 sat/vB, grown when n does not fit).
 */
export function feeRates(n: number, band: { lo: number; hi: number }, random: Random = cryptoRandom): number[] {
  const { lo, hi } = widenBand(band);
  const from = Math.ceil(lo * 100);
  let to = Math.floor(hi * 100);
  const fits = () => to - from + 1 - (Math.floor(to / 100) - Math.ceil(from / 100) + 1);
  while (fits() < n) to += 100;
  const pool: number[] = [];
  for (let c = from; c <= to; c++) if (c % 100 !== 0) pool.push(c);
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(pool.splice(random(pool.length), 1)[0]! / 100);
  return out;
}

/** Fee in sats for a rate, rounded up, one sat more when it would pay an exact integer rate. */
export function feeFor(rate: number, vsize: number): number {
  // Rounded first: 1.1 * 100 is 110.00000000000001 in floating point
  const fee = Math.ceil(Math.round(rate * vsize * 1e6) / 1e6);
  return fee % vsize === 0 ? fee + 1 : fee;
}
