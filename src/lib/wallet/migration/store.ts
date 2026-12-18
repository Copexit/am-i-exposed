/**
 * Migration plans, per source wallet, under one storage key: the encrypted store in
 * the apps, localStorage on the website. Deleted when the plan ends or completes.
 */
import { storage } from "@/lib/platform";
import type { MigrationRow } from "./plan";
import type { MigrationPlan } from "./wave";

export const MIGRATION_KEY = "ami-migration";

type Plans = Record<string, MigrationPlan>;
const listeners = new Set<() => void>();
/** Parsed once per stored string: callers get the same objects until storage changes */
let cache: { raw: string | null; plans: Plans } = { raw: null, plans: {} };

function readAll(): Plans {
  let raw: string | null = null;
  try { raw = storage.getItem(MIGRATION_KEY); } catch { /* storage unavailable */ }
  if (raw === cache.raw) return cache.plans;
  let plans: Plans = {};
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object") plans = parsed as Plans;
  } catch { /* malformed: as empty */ }
  cache = { raw, plans };
  return plans;
}

function writeAll(plans: Plans) {
  if (Object.keys(plans).length === 0) storage.removeItem(MIGRATION_KEY);
  else storage.setItem(MIGRATION_KEY, JSON.stringify(plans));
  for (const l of listeners) l();
}

export function loadMigration(sourceId: string): MigrationPlan | null {
  const p = readAll()[sourceId];
  return p && p.v === 1 && Array.isArray(p.rows) ? p : null;
}

const revOf = (p: MigrationPlan | null | undefined) => p?.rev ?? 0;

/**
 * Stores the plan when it was derived from the stored revision (or none is stored), with
 * the next revision. A plan older than the stored one (a stale tab) is refused: null.
 */
export function saveMigration(plan: MigrationPlan): MigrationPlan | null {
  const all = readAll();
  const stored = all[plan.sourceId];
  if (stored && revOf(stored) !== revOf(plan)) return null;
  const next = { ...plan, rev: revOf(plan) + 1 };
  writeAll({ ...all, [plan.sourceId]: next });
  return next;
}

const same = (a: MigrationRow | undefined, b: MigrationRow | undefined) => JSON.stringify(a) === JSON.stringify(b);

/**
 * `out` (computed from `start`) applied to the plan as stored now: rows changed meanwhile
 * keep that change, the next index never goes back. null: the plan was ended meanwhile.
 */
export function rebase(start: MigrationPlan, out: MigrationPlan, latest: MigrationPlan | null): MigrationPlan | null {
  if (!latest) return null;
  if (revOf(latest) === revOf(start)) return out;
  const before = new Map(start.rows.map(r => [r.id, r]));
  const after = new Map(out.rows.map(r => [r.id, r]));
  const rows = latest.rows.map(r => (same(r, before.get(r.id)) ? after.get(r.id) ?? r : r));
  // Free indexes from both sides, never one a live row holds (one address, one coin)
  const held = new Set(rows.filter(r => r.status !== "dead" && r.destIndex !== undefined).map(r => r.destIndex!));
  const freeIndexes = [...new Set([...(latest.freeIndexes ?? []), ...(out.freeIndexes ?? [])])].filter(i => !held.has(i));
  return {
    ...latest,
    nextIndex: Math.max(latest.nextIndex, out.nextIndex),
    endHeight: Math.max(latest.endHeight, out.endHeight),
    freeIndexes,
    rows,
  };
}

/** Rebases `out` onto the stored plan and saves it: the saved plan, or null when the plan was ended. */
export function commitMigration(start: MigrationPlan, out: MigrationPlan): MigrationPlan | null {
  const merged = rebase(start, out, loadMigration(start.sourceId));
  return merged && saveMigration(merged);
}

/** Coins of signed or sent migration rows (every plan): kept out of Send and Payjoin like a Payjoin's coins. */
export function migrationLockedOutpoints(): Set<string> {
  const out = new Set<string>();
  for (const p of Object.values(readAll())) {
    for (const r of p?.rows ?? []) if (r.status === "signed" || r.status === "sent") for (const c of r.coins) out.add(`${c.txid}:${c.vout}`);
  }
  return out;
}

export function endMigration(sourceId: string): void {
  const { [sourceId]: _gone, ...rest } = readAll();
  writeAll(rest);
}

/** Called on every change, from this tab or (storage event) another one. */
export function subscribeMigration(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => { if (e.key === MIGRATION_KEY || e.key === null) listener(); };
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}
