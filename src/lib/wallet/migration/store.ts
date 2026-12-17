/**
 * Migration plans, per source wallet, under one storage key: the encrypted store in
 * the apps, localStorage on the website. Deleted when the plan ends or completes.
 */
import { storage } from "@/lib/platform";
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

export function saveMigration(plan: MigrationPlan): void {
  writeAll({ ...readAll(), [plan.sourceId]: plan });
}

export function endMigration(sourceId: string): void {
  const { [sourceId]: _gone, ...rest } = readAll();
  writeAll(rest);
}

export function subscribeMigration(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
