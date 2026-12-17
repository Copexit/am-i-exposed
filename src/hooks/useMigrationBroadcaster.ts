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
import { dueRow, markMissed, setStatus, type MigrationPlan } from "@/lib/wallet/migration/wave";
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

const DROP_SIGNATURE = { signedHex: undefined } as const;

/** One step of the plan; the same object when nothing changed. */
export async function tick(plan: MigrationPlan, deps: TickDeps, random: (n: number) => number = cryptoRandom): Promise<MigrationPlan> {
  const tip = await deps.tip();
  if (tip === null) return plan;
  let p = plan;

  // Source coins still unspent? Read per address; a failed read decides nothing.
  const waiting = p.rows.filter(r => r.status === "planned" || r.status === "signed");
  const unspent = new Map<string, Set<string> | null>();
  for (const address of new Set(waiting.flatMap(r => r.coins.map(c => c.address)))) {
    unspent.set(address, await deps.utxos(address).then(u => new Set(u.map(x => `${x.txid}:${x.vout}`)), () => null));
  }
  for (const r of waiting) {
    const gone = r.coins.some(c => unspent.get(c.address)?.has(`${c.txid}:${c.vout}`) === false);
    if (!gone) continue;
    // Spent by this row's own transaction (sent by hand from a copy): not dead
    const own = r.txid ? await deps.txStatus(r.txid) : "not-found";
    if (own === "error") continue;
    p = setStatus(p, r.id, own === "confirmed" ? { status: "confirmed" } : own === "mempool" ? { status: "sent" } : { status: "dead", ...DROP_SIGNATURE });
  }

  p = markMissed(p, tip, random);

  for (const r of p.rows.filter(x => x.status === "sent" && x.txid)) {
    if ((await deps.txStatus(r.txid!)) === "confirmed") p = setStatus(p, r.id, { status: "confirmed" });
  }

  if (p.mode === "app") {
    const due = dueRow(p, tip);
    if (due) {
      const out = await deps.broadcast(due.signedHex!, due.txid!);
      if (out.kind === "sent" || out.kind === "already-confirmed") p = setStatus(p, due.id, { status: "sent" });
      else if (out.kind === "rejected" && out.reason === "inputs-missing-or-spent") p = setStatus(p, due.id, { status: "dead", ...DROP_SIGNATURE });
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
