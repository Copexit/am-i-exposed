/**
 * Wallet watch (roadmap 6.7), the analysis half: one check of a watched wallet.
 * A quick refresh of its saved scan (phase 1, the same as reopening it) finds
 * the new txs; the existing wallet analysis (graph, clusters, coin classes)
 * says which of them hurt privacy. No new heuristics.
 */

import type { MempoolClient } from "@/lib/api/mempool";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import { buildWalletGraph, coinClass, isOwn } from "@/lib/analysis/wallet-behavior";
import { buildClusters } from "@/lib/analysis/wallet-clusters";
import { DUST_THRESHOLD } from "@/lib/constants";
import { parseXpub } from "@/lib/bitcoin/descriptor";
import { walletChains } from "./scan";
import { quickRefresh } from "./refresh";
import { walletKey, loadSnapshot, saveSnapshot, savedEpoch, lastUsedIndex, SNAPSHOT_VERSION } from "./saved-wallets";
import { MAX_ALERTS, type AlertKind, type WatchAlert, type WatchEntry } from "./watch-store";

/**
 * Alerts raised by `txids` (the new ones) given the wallet's whole history:
 * - merge: a spend whose inputs came from 2+ certain linkage clusters (wallet-clusters `linking`);
 * - toxic: a non-CoinJoin spend of CoinJoin change (coin class "coinjoin-change");
 * - reuse: an output to a wallet address that another tx also paid;
 * - dust: a receipt (no wallet input) with an output to the wallet of at most DUST_THRESHOLD sats.
 */
export function alertsFor(infos: readonly WalletAddressInfo[], txids: readonly string[]): { kind: AlertKind; txid: string }[] {
  if (txids.length === 0) return [];
  const g = buildWalletGraph(infos);
  const { linking } = buildClusters(g);
  const payers = new Map<string, Set<string>>();
  for (const tx of g.txs.values()) {
    for (const o of tx.vout) {
      const a = o.scriptpubkey_address;
      if (a && isOwn(g, a)) payers.set(a, (payers.get(a) ?? new Set()).add(tx.txid));
    }
  }
  const out: { kind: AlertKind; txid: string }[] = [];
  for (const txid of txids) {
    const tx = g.txs.get(txid);
    if (!tx) continue;
    const ownIn = tx.vin.filter((v) => isOwn(g, v.prevout?.scriptpubkey_address));
    const ownOut = tx.vout.filter((o) => isOwn(g, o.scriptpubkey_address));
    if (linking.has(txid)) out.push({ kind: "merge", txid });
    if (!g.isCoinJoin(tx) && ownIn.some((v) => coinClass(g, v.txid, v.vout) === "coinjoin-change")) out.push({ kind: "toxic", txid });
    if (ownOut.some((o) => (payers.get(o.scriptpubkey_address!)?.size ?? 0) > 1)) out.push({ kind: "reuse", txid });
    if (ownIn.length === 0 && ownOut.some((o) => o.value <= DUST_THRESHOLD)) out.push({ kind: "dust", txid });
  }
  return out;
}

export interface CheckDeps {
  /** Uncached client (createApiClient(cfg, signal, { fresh: true })) */
  api: MempoolClient;
  backend: string;
  local: boolean;
  getTipHeight: () => Promise<number | null>;
  signal?: AbortSignal;
}

/**
 * One check. Null when the wallet has no current saved scan on this backend
 * (nothing to compare with: a scan in the wallet view creates it). Otherwise
 * the entry with the new last-seen txids and alerts, and the alerts just
 * raised. The refreshed scan is saved back, so the next check (and the wallet
 * view) starts from it; the view fills in graph traces for the new txs.
 */
export async function checkWallet(entry: WatchEntry, deps: CheckDeps): Promise<{ entry: WatchEntry; fresh: WatchAlert[] } | null> {
  const parsed = parseXpub(entry.input, entry.scriptType);
  const key = walletKey(parsed, deps.backend);
  const snap = await loadSnapshot(key, parsed.xpub);
  if (!snap || snap.v !== SNAPSHOT_VERSION) return null;
  // ponytail: phase 1 only (a sweep with no change from an old address waits for the wallet view's phase 2)
  const r = await quickRefresh(snap, parsed, walletChains(parsed), deps.api, deps.getTipHeight, { signal: deps.signal, local: deps.local });
  const seen = new Set(entry.seen);
  const all = [...new Set(r.infos.flatMap((i) => i.txs.map((t) => t.txid)))];
  const added = all.filter((id) => !seen.has(id));
  const now = Date.now();
  const fresh = alertsFor(r.infos, added).map((a) => ({ ...a, at: now }));
  if (added.length > 0) {
    const epoch = savedEpoch(key);
    await saveSnapshot(key, parsed.xpub, deps.backend, { ...snap, scannedAt: now, tipHeight: r.tipHeight, lastUsed: lastUsedIndex(r.infos), infos: r.infos }, epoch)
      .catch(() => false);
  }
  return { entry: { ...entry, seen: all, checkedAt: now, alerts: [...fresh, ...entry.alerts].slice(0, MAX_ALERTS) }, fresh };
}
