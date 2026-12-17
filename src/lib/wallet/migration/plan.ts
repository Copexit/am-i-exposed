/**
 * Private wallet-to-wallet migration (v0): the planner. One transaction per coin
 * (coins on one address go together, they are linked already), each at its own
 * random height in the window, with its own fee rate. Pure: no React, no network.
 * Design: docs/superpowers/specs/2026-12-13-wallet-migration-design.md
 */
import { INPUT_VB, scriptType } from "@/lib/analysis/coin-selection";
import { cryptoRandom, dustLimit } from "@/lib/wallet/psbt-builder";

export type RowStatus = "planned" | "signed" | "sent" | "confirmed" | "missed" | "dead";
export interface MigrationCoin {
  txid: string; vout: number; value: number; address: string; chain: 0 | 1; index: number; confirmed: boolean;
  /** Frozen by a label (spendable: false): never moved */
  frozen?: boolean;
  /** In a Payjoin payment (send or receive session): never moved */
  locked?: boolean;
}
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
  /** Last broadcast problem: "dropped" (no longer seen after being sent), "unknown" (no answer) or the backend's message */
  error?: string;
}
export interface Skipped { coin: MigrationCoin; reason: "unconfirmed" | "dust" | "frozen" | "locked" }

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

/** Rows tied by a creating transaction, directly or through another row (union-find over txids). */
function siblingGroups(rows: readonly MigrationRow[]): number[][] {
  const parent = rows.map((_, i) => i);
  const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]!]!; i = parent[i]!; } return i; };
  const firstByTx = new Map<string, number>();
  rows.forEach((r, i) => {
    for (const c of r.coins) {
      const j = firstByTx.get(c.txid);
      if (j === undefined) firstByTx.set(c.txid, i);
      else parent[find(i)] = find(j);
    }
  });
  const groups = new Map<number, number[]>();
  rows.forEach((_, i) => { const root = find(i); groups.set(root, [...(groups.get(root) ?? []), i]); });
  return [...groups.values()];
}

/** First index in a sorted list whose value is >= x */
function lowerBound(list: readonly number[], x: number): number {
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid]! < x) lo = mid + 1; else hi = mid; }
  return lo;
}

/**
 * Coins born in one transaction are not broadcast next to each other: the heights are kept
 * and handed out again, sibling groups first (largest first), each member at a free height
 * at least minGap from its placed siblings and never in the next slot, spread over the window
 * from a random offset; when nothing fits, the free height farthest from its siblings.
 * The other rows take the remaining heights in their (shuffled) order. O(n^2 log n) at worst.
 */
export function spaceSiblings(rows: MigrationRow[], minGap = SIBLING_GAP, random: Random = cryptoRandom): MigrationRow[] {
  const n = rows.length;
  const heights = rows.map(r => r.height).sort((a, b) => a - b);
  const slotOf = new Array<number>(n).fill(-1);
  const free = new Array<boolean>(n).fill(true);
  const groups = siblingGroups(rows).filter(g => g.length > 1).sort((a, b) => b.length - a.length);
  for (const g of groups) {
    const placed: number[] = [];
    const offset = random(1000) / 1000;
    g.forEach((row, i) => {
      const target = Math.min(n - 1, Math.floor(((i + offset) * n) / g.length));
      let best = -1, bestOk = false, bestRoom = -Infinity, bestDist = Infinity;
      for (let s = 0; s < n; s++) {
        if (!free[s]) continue;
        const at = lowerBound(placed, s);
        const prev = placed[at - 1], next = placed[at];
        let room = Infinity;
        if (prev !== undefined) room = Math.min(room, s - prev <= 1 ? -1 : heights[s]! - heights[prev]!);
        if (next !== undefined) room = Math.min(room, next - s <= 1 ? -1 : heights[next]! - heights[s]!);
        const ok = room >= minGap;
        const dist = Math.abs(s - target);
        const better = ok !== bestOk ? ok : ok ? dist < bestDist : room !== bestRoom ? room > bestRoom : dist < bestDist;
        if (best < 0 || better) { best = s; bestOk = ok; bestRoom = room; bestDist = dist; }
      }
      slotOf[row] = best;
      free[best] = false;
      placed.splice(lowerBound(placed, best), 0, best);
    });
  }
  let next = 0;
  return rows.map((r, i) => {
    if (slotOf[i]! < 0) { while (!free[next]) next++; slotOf[i] = next; free[next] = false; }
    return { ...r, height: heights[slotOf[i]!]! };
  });
}

/** Deterministic random source from a string (FNV-1a seed, LCG): the same draws for the same row. */
export function seededRandom(seed: string): Random {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 0x01000193);
  let x = h >>> 0;
  return (n: number) => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return Math.floor((x / 0x100000000) * n); };
}

function shuffle<T>(list: T[], random: Random): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = random(i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** Rows for every confirmed, unfrozen coin not in a Payjoin and worth moving, heights spread over the window. */
export function planMigration(p: { coins: MigrationCoin[]; tip: number; windowDays: number; topRate: number; sampleDest: string; random?: Random }): { rows: MigrationRow[]; skipped: Skipped[] } {
  const random = p.random ?? cryptoRandom;
  const reason = (c: MigrationCoin): Skipped["reason"] | null => (c.locked ? "locked" : c.frozen ? "frozen" : !c.confirmed ? "unconfirmed" : null);
  const skipped: Skipped[] = p.coins.flatMap(coin => { const r = reason(coin); return r ? [{ coin, reason: r }] : []; });
  const groups: MigrationCoin[][] = [];
  for (const g of groupCoins(p.coins.filter(c => reason(c) === null))) {
    if (coinsTotal(g) - feeFor(p.topRate, rowVsize(g, p.sampleDest)) < dustLimit(p.sampleDest)) skipped.push(...g.map(coin => ({ coin, reason: "dust" as const })));
    else groups.push(g);
  }
  const heights = drawHeights(groups.length, p.tip, p.tip + p.windowDays * BLOCKS_PER_DAY, random);
  // Shuffled before the heights are handed out: the broadcast order says nothing about the wallet's order
  const rows = shuffle(groups, random).map((coins, i): MigrationRow => ({ id: `${coins[0]!.txid}:${coins[0]!.vout}`, coins, height: heights[i]!, status: "planned" }));
  return { rows: spaceSiblings(rows, SIBLING_GAP, random), skipped };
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
