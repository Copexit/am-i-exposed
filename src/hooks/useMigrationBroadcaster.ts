"use client";

/**
 * In-app broadcasting of a migration plan, while the wallet view is open: every few
 * minutes the tip is read, rows whose coin was spent elsewhere die, rows past their
 * grace are rescheduled, sent rows confirm, and at most one due row is broadcast.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";
import { useNetwork } from "@/context/NetworkContext";
import { createApiClient } from "@/lib/api/client";
import { broadcastTx, getTxStatus, type BroadcastOutcome } from "@/lib/api/broadcast";
import { fetchTipHeight } from "@/hooks/useWalletAnalysis";
import { cryptoRandom } from "@/lib/wallet/psbt-builder";
import { dueRow, GRACE_BLOCKS, markDead, markMissed, setStatus, type MigrationPlan } from "@/lib/wallet/migration/wave";
import type { MigrationRow } from "@/lib/wallet/migration/plan";
import { commitMigration, loadMigration, subscribeMigration } from "@/lib/wallet/migration/store";

export const TICK_MS = 4 * 60_000;
export const TICK_JITTER_MS = 2 * 60_000;

type TxStatus = Awaited<ReturnType<typeof getTxStatus>>;
export interface TickDeps {
  tip(): Promise<number | null>;
  utxos(address: string): Promise<{ txid: string; vout: number }[]>;
  txStatus(txid: string): Promise<TxStatus>;
  broadcast(hex: string, txid: string): Promise<BroadcastOutcome>;
}

/** One step of the plan; the same object when nothing changed. */
export async function tick(plan: MigrationPlan, deps: TickDeps, random: (n: number) => number = cryptoRandom): Promise<MigrationPlan> {
  const tip = await deps.tip();
  if (tip === null) return plan;
  let p = plan;

  // Source coins still unspent? Read once per address; a failed read decides nothing (null).
  const reads = new Map<string, Promise<Set<string> | null>>();
  const unspentAt = (address: string) => {
    if (!reads.has(address)) reads.set(address, deps.utxos(address).then(u => new Set(u.map(x => `${x.txid}:${x.vout}`)), () => null));
    return reads.get(address)!;
  };
  /** true: every coin unspent; false: one spent; null: unknown */
  const coinsUnspent = async (r: MigrationRow) => {
    let all = true;
    for (const c of r.coins) {
      const set = await unspentAt(c.address);
      if (set === null) return null;
      if (!set.has(`${c.txid}:${c.vout}`)) all = false;
    }
    return all;
  };

  for (const r of p.rows.filter(x => x.status === "planned" || x.status === "signed")) {
    if ((await coinsUnspent(r)) !== false) continue;
    // Spent by this row's own transaction (sent by hand from a copy): not dead
    const own = r.txid ? await deps.txStatus(r.txid) : "not-found";
    if (own === "error") continue;
    p = own === "confirmed" ? setStatus(p, r.id, { status: "confirmed", error: undefined }) : own === "mempool" ? setStatus(p, r.id, { status: "sent", error: undefined }) : markDead(p, r.id);
  }

  // Sent rows: confirmed, still waiting, or gone (evicted, dropped by the pool, replaced)
  for (const r of p.rows.filter(x => x.status === "sent" && x.txid)) {
    const st = await deps.txStatus(r.txid!);
    if (st === "confirmed") { p = setStatus(p, r.id, { status: "confirmed", error: undefined }); continue; }
    // A Broadcast Pool holds the transaction out of sight until its height
    if (st !== "not-found" || (p.mode === "pool" && tip <= r.height + GRACE_BLOCKS)) continue;
    const unspent = await coinsUnspent(r);
    // Coin still here: signed again (rebroadcast inside the grace, else rescheduled below); spent by another: dead
    if (unspent === true) p = setStatus(p, r.id, { status: "signed", error: "dropped" });
    else if (unspent === false) p = markDead(p, r.id);
  }

  p = markMissed(p, tip, random);

  if (p.mode === "app") {
    const due = dueRow(p, tip);
    if (due) {
      const out = await deps.broadcast(due.signedHex!, due.txid!);
      if (out.kind === "sent" || out.kind === "already-confirmed") p = setStatus(p, due.id, { status: "sent", error: undefined });
      else if (out.kind === "rejected" && out.reason === "inputs-missing-or-spent") p = markDead(p, due.id);
      // Shown on the row; retried next tick while inside the grace
      else if (out.kind === "rejected" && due.error !== out.message) p = setStatus(p, due.id, { error: out.message });
    }
  }
  return p;
}

export const isActive = (plan: MigrationPlan | null) => !!plan && plan.rows.some(r => r.status !== "confirmed" && r.status !== "dead");

/** Runs the plan's ticks while it has rows to move; each result is committed onto the stored plan. */
export function useMigrationBroadcaster(plan: MigrationPlan | null): void {
  const { config } = useNetwork();
  const planRef = useRef(plan);
  const configRef = useRef(config);
  useEffect(() => { planRef.current = plan; configRef.current = config; });
  const active = isActive(plan);
  const sourceId = plan?.sourceId;
  // Read only while a plan runs: the backend change restarts the timer
  const base = active ? config.mempoolBaseUrl : null;

  useEffect(() => {
    if (!active) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      const start = planRef.current;
      const cfg = configRef.current;
      const base = cfg.mempoolBaseUrl;
      const api = createApiClient(cfg, undefined, { fresh: true });
      if (start) {
        try {
          const out = await tick(start, {
            tip: () => fetchTipHeight(base, AbortSignal.timeout(30_000)),
            utxos: (a) => api.getAddressUtxos(a),
            txStatus: (id) => getTxStatus(base, id),
            broadcast: (hex, id) => broadcastTx(base, hex, id),
          });
          // Onto the plan as stored now (another tab or the dialog may have changed it meanwhile)
          if (live && out !== start) commitMigration(start, out);
        } catch { /* a failed read: next tick */ }
      }
      if (live) timer = setTimeout(() => void run(), TICK_MS + cryptoRandom(TICK_JITTER_MS));
    };
    void run();
    return () => { live = false; clearTimeout(timer); };
  }, [active, sourceId, base]);
}

/** The stored plan of a source wallet (null: none), updated on every save. */
export function useMigrationPlan(sourceId: string | null): MigrationPlan | null {
  return useSyncExternalStore(subscribeMigration, () => (sourceId ? loadMigration(sourceId) : null), () => null);
}
