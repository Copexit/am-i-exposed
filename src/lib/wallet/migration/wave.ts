/**
 * A migration plan over time: waves of rows built and signed together, the row
 * due for broadcast, rows that missed their height, totals and labels. Pure.
 */
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import { MAX_LABEL_LENGTH, type Bip329Record } from "@/lib/wallet/bip329";
import { changeAddress, cryptoRandom, dustLimit, type WalletKey } from "@/lib/wallet/psbt-builder";
import { coinsTotal, drawHeights, feeFor, feeRates, rowVsize, type MigrationRow, type Skipped } from "./plan";

/** Rows due within this many blocks (14 days) are built and signed together */
export const WAVE_BLOCKS = 2016;
/** A row is broadcast up to this many blocks after its height, never later */
export const GRACE_BLOCKS = 6;

export interface MigrationPlan {
  v: 1;
  /** Revision, one up per save: a save from an older revision is refused (store.ts) */
  rev?: number;
  /** walletId of the source key */
  sourceId: string;
  network: BitcoinNetwork;
  /** The destination xpub or descriptor, as entered */
  destInput: string;
  /** Address type chosen for a bare xpub/tpub destination (descriptors and SLIP-132 keys carry theirs) */
  destScriptType?: ScriptType;
  windowDays: number;
  createdTip: number;
  endHeight: number;
  /** "app": broadcast in-app at each height; "pool": sent once signed, held by a Broadcast Pool */
  mode: "app" | "pool";
  /** Next destination change index to hand out */
  nextIndex: number;
  rows: MigrationRow[];
  /** Coins left out when the plan was made */
  skipped?: Skipped[];
}

type Random = (n: number) => number;
const byHeight = (a: MigrationRow, b: MigrationRow) => a.height - b.height;

/** Planned rows due within the next WAVE_BLOCKS and not past their grace, in height order. */
export function waveRows(plan: MigrationPlan, tip: number): MigrationRow[] {
  return plan.rows.filter(r => r.status === "planned" && r.height <= tip + WAVE_BLOCKS && r.height + GRACE_BLOCKS >= tip).sort(byHeight);
}

/**
 * The wave's rows without a destination yet take indexes from `firstIndex` in height order,
 * each with its own fee rate. A row that would be dust at its rate gets nothing (next wave).
 */
export function assignWave(plan: MigrationPlan, tip: number, firstIndex: number, band: { lo: number; hi: number }, dest: WalletKey, random: Random = cryptoRandom): MigrationPlan {
  const fresh = waveRows(plan, tip).filter(r => r.destIndex === undefined);
  const rates = feeRates(fresh.length, band, random);
  const patch = new Map<string, Partial<MigrationRow>>();
  let index = firstIndex;
  fresh.forEach((r, i) => {
    const destAddress = changeAddress(dest, index);
    const fee = feeFor(rates[i]!, rowVsize(r.coins, destAddress));
    if (coinsTotal(r.coins) - fee < dustLimit(destAddress)) return;
    patch.set(r.id, { destIndex: index, destAddress, fee });
    index++;
  });
  return {
    ...plan,
    nextIndex: Math.max(plan.nextIndex, index),
    rows: plan.rows.map(r => (patch.has(r.id) ? { ...r, ...patch.get(r.id) } : r)),
  };
}

/** The first signed row whose height is reached and whose grace has not passed. */
export function dueRow(plan: MigrationPlan, tip: number): MigrationRow | null {
  return plan.rows.filter(r => r.status === "signed" && r.signedHex && r.height <= tip && tip <= r.height + GRACE_BLOCKS).sort(byHeight)[0] ?? null;
}

/**
 * Rows not sent by height + GRACE_BLOCKS: never broadcast late (the locktime would look stale).
 * Back to planned at a new random height, signature, fee and destination dropped.
 */
export function markMissed(plan: MigrationPlan, tip: number, random: Random = cryptoRandom): MigrationPlan {
  const missed = plan.rows.filter(r => (r.status === "planned" || r.status === "signed") && tip > r.height + GRACE_BLOCKS);
  if (missed.length === 0) return plan;
  const endHeight = Math.max(plan.endHeight, tip + WAVE_BLOCKS);
  // ponytail: new heights are distinct among themselves only; a collision with a live row is harmless (one broadcast per tick)
  const heights = drawHeights(missed.length, tip, endHeight, random);
  const ids = new Map(missed.map((r, i) => [r.id, heights[i]!]));
  return {
    ...plan,
    endHeight,
    rows: plan.rows.map(r => {
      const height = ids.get(r.id);
      if (height === undefined) return r;
      return { id: r.id, coins: r.coins, height, status: "planned" };
    }),
  };
}

export function setStatus(plan: MigrationPlan, id: string, patch: Partial<MigrationRow>): MigrationPlan {
  return { ...plan, rows: plan.rows.map(r => (r.id === id ? { ...r, ...patch } : r)) };
}

/** Live rows (not dead): how many, their sats, the fees assigned so far, the last height. */
export function totals(plan: MigrationPlan): { count: number; sats: number; fees: number; endHeight: number } {
  const live = plan.rows.filter(r => r.status !== "dead");
  return {
    count: live.length,
    sats: live.reduce((s, r) => s + coinsTotal(r.coins), 0),
    fees: live.reduce((s, r) => s + (r.fee ?? 0), 0),
    endHeight: live.reduce((m, r) => Math.max(m, r.height), 0),
  };
}

/** BIP329 labels for the destination wallet: each migrated output with its origin. */
export function migrationLabels(plan: MigrationPlan): Bip329Record[] {
  return plan.rows
    .filter(r => (r.status === "sent" || r.status === "confirmed") && r.txid)
    .map(r => ({ type: "output", ref: `${r.txid}:0`, label: `migrated from ${r.coins.map(c => `${c.txid}:${c.vout}`).join(", ")}`.slice(0, MAX_LABEL_LENGTH) }));
}
