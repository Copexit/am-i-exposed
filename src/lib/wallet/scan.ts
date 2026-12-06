import {
  deriveOneAddress,
  type ParsedXpub,
} from "@/lib/bitcoin/descriptor";
import type { MempoolTransaction, MempoolOutspend } from "@/lib/api/types";
import { traceBackward, traceForward, type TraceLayer, type EntityBarrierCheck } from "@/lib/analysis/chain/recursive-trace";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { DerivedAddress, ScriptType } from "@/lib/bitcoin/descriptor";
import type { MempoolClient } from "@/lib/api/mempool";
import { ApiError } from "@/lib/api/fetch-with-retry";
import { abortSignalAny, abortSignalTimeout } from "@/lib/abort-signal";

/** Max UTXO txids to trace (prevents explosion on large wallets). */
export const MAX_UTXO_TRACES = 50;

/** Trace depth for UTXO provenance. */
export const UTXO_TRACE_DEPTH = 3;

/**
 * Consecutive addresses whose fetch still fails after retries before the scan
 * gives up. A backend that keeps failing is an error, not an empty wallet.
 */
const MAX_CONSECUTIVE_FAILURES = 3;

/** Scan-level retries per address (rate limits, 5xx), on top of fetchWithRetry's own retries. */
const ADDRESS_RETRIES = 2;

/**
 * Fetch all 3 endpoints for a single address. Rejects on any transient failure
 * so a rate-limited or unreachable address is never mistaken for an unused one.
 * A 4xx refusal of the UTXO list is final (esplora answers 400 for >500 UTXOs):
 * the address and its history are known, so it is kept with no UTXOs.
 */
export async function fetchAddress(
  api: MempoolClient,
  derived: DerivedAddress,
): Promise<WalletAddressInfo> {
  const [addressData, utxos, txs] = await Promise.all([
    api.getAddress(derived.address),
    api.getAddressUtxos(derived.address).catch((e: unknown) => {
      // 429 is a rate limit (transient), every other 4xx is a final refusal
      if (e instanceof ApiError && e.status !== undefined && e.status >= 400 && e.status < 500 && e.status !== 429) {
        return [];
      }
      throw e;
    }),
    api.getAddressTxs(derived.address),
  ]);
  return { derived, addressData, utxos, txs };
}

/** Address types a bare xpub/tpub is tried as, in preference order. */
export const BARE_KEY_TYPES: readonly ScriptType[] = ["p2wpkh", "p2tr", "p2sh-p2wpkh", "p2pkh"];

/**
 * A bare xpub/tpub says "legacy" by SLIP-132, but most wallets export it for
 * every address type. The first type whose first receive address has history
 * wins; a wallet with none is scanned as native segwit.
 */
export async function detectScriptType(parsed: ParsedXpub, api: MempoolClient): Promise<ScriptType> {
  const used = await Promise.all(BARE_KEY_TYPES.map(async (scriptType) => {
    const { chain_stats, mempool_stats } = await api.getAddress(deriveOneAddress({ ...parsed, scriptType }, 0, 0).address);
    return chain_stats.tx_count + mempool_stats.tx_count > 0;
  }));
  return BARE_KEY_TYPES[used.indexOf(true)] ?? "p2wpkh";
}

/** Chains to scan: both, or only the one a descriptor fixes (e.g. `.../0/*`). */
export function walletChains(parsed: ParsedXpub): (0 | 1)[] {
  const c = parsed.singleChain;
  if (c === undefined) return [0, 1];
  return c === 0 || c === 1 ? [c] : [];
}

/** Returns true if address has any on-chain activity. */
function isUsed(info: WalletAddressInfo): boolean {
  if (info.txs.length > 0) return true;
  if (info.addressData && typeof info.addressData === "object") {
    const stats = info.addressData.chain_stats;
    if (stats && (stats.tx_count > 0 || stats.funded_txo_count > 0)) return true;
  }
  return false;
}

/** Delay that can be cancelled via AbortSignal. */
function abortableDelay(ms: number, abortSignal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); };
    const timer = setTimeout(() => { abortSignal.removeEventListener("abort", onAbort); resolve(); }, ms);
    abortSignal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface ScanChainResult {
  infos: WalletAddressInfo[];
  /** Addresses whose data could not be fetched (excluded from infos and the gap count). */
  failed: string[];
}

/**
 * Scan one chain (receive=0 or change=1) incrementally.
 * Derives + fetches one address at a time, stops after gapLimit
 * consecutive unused addresses. Failed fetches are retried with the same
 * throttle delays, then reported in `failed`; after MAX_CONSECUTIVE_FAILURES
 * failed addresses in a row the last error is thrown.
 */
export async function scanChain(
  parsed: ParsedXpub,
  chain: 0 | 1,
  api: MempoolClient,
  signal: AbortSignal,
  isLocal: boolean,
  gapLimit: number,
  onProgress: (info: WalletAddressInfo) => void,
): Promise<ScanChainResult> {
  const results: WalletAddressInfo[] = [];
  const failed: string[] = [];
  let consecutiveUnused = 0;
  let consecutiveFailures = 0;
  let index = 0;
  /** Addresses in the initial token bucket (20 tokens / 3 per addr). */
  const BURST_SIZE = 6;
  /** Delay between addresses after burst for hosted APIs. */
  const SUSTAIN_DELAY_MS = 9000;
  /** Small gap between burst addresses. */
  const BURST_GAP_MS = 300;
  /** Track how many addresses have been fetched across this chain for burst logic. */
  let fetchCount = 0;

  const pause = (ms: number) => abortableDelay(ms, signal).catch((e) => {
    if (!(e instanceof DOMException && e.name === "AbortError")) {
      console.warn("delay failed:", e);
    }
  });

  while (consecutiveUnused < gapLimit) {
    if (signal.aborted) return { infos: results, failed };

    const derived = deriveOneAddress(parsed, chain, index);
    const t0 = performance.now();
    let info: WalletAddressInfo | null = null;
    let lastError: unknown;
    for (let attempt = 0; attempt <= ADDRESS_RETRIES && !signal.aborted; attempt++) {
      // Back off on the sustained throttle rate before re-fetching a failed address
      if (attempt > 0) await pause((isLocal ? 1000 : SUSTAIN_DELAY_MS) * attempt);
      try {
        info = await fetchAddress(api, derived);
        break;
      } catch (e) {
        lastError = e;
        // Only rate limits and 5xx are worth waiting for. Network failures were
        // already retried by fetchWithRetry (a timeout would just repeat the same
        // slow query), and 404/4xx/invalid input are deterministic.
        // On hosted APIs a timeout is transient too (intermittent ~30 s stalls on mempool.space)
        const transient = e instanceof ApiError
          && (e.code === "RATE_LIMITED" || (e.code === "API_UNAVAILABLE" && (e.status ?? 0) >= 500)
            || (!isLocal && e.code === "NETWORK_ERROR"));
        if (!transient) break;
      }
    }
    const wasCacheHit = performance.now() - t0 < 100;
    if (!wasCacheHit) fetchCount++;
    index++;

    if (info) {
      consecutiveFailures = 0;
      results.push(info);
      onProgress(info);
      if (isUsed(info)) {
        consecutiveUnused = 0;
      } else {
        consecutiveUnused++;
      }
    } else if (!signal.aborted) {
      failed.push(derived.address);
      if (++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) throw lastError;
    }

    // Rate limit for hosted APIs - skip delay on cache hits (IDB reads < 10ms)
    if (!isLocal && !wasCacheHit && consecutiveUnused < gapLimit) {
      // The bucket refills while the requests run too (seconds each over Tor): wait only the rest
      const spent = performance.now() - t0;
      await pause(fetchCount <= BURST_SIZE ? BURST_GAP_MS : Math.max(0, SUSTAIN_DELAY_MS - spent));
    }
  }

  return { infos: results, failed };
}

/**
 * Collect unique transactions that have outputs belonging to the wallet.
 * Includes both spent and unspent outputs. Sorted by wallet output value descending.
 */
export function collectWalletTxs(
  allInfos: WalletAddressInfo[],
): Map<string, MempoolTransaction> {
  // Build set of all wallet addresses for output matching
  const walletAddresses = new Set<string>();
  for (const info of allInfos) {
    walletAddresses.add(info.derived.address);
  }

  const txMap = new Map<string, MempoolTransaction>();
  const valueMap = new Map<string, number>();

  for (const info of allInfos) {
    for (const tx of info.txs) {
      if (txMap.has(tx.txid)) continue;
      // Sum outputs belonging to the wallet
      let walletValue = 0;
      for (const vout of tx.vout) {
        if (vout.scriptpubkey_address && walletAddresses.has(vout.scriptpubkey_address)) {
          walletValue += vout.value;
        }
      }
      if (walletValue === 0) continue; // Skip txs where wallet has no outputs
      txMap.set(tx.txid, tx);
      valueMap.set(tx.txid, walletValue);
    }
  }

  // Sort by wallet output value descending and cap
  const sorted = [...txMap.entries()]
    .sort((a, b) => (valueMap.get(b[0]) ?? 0) - (valueMap.get(a[0]) ?? 0))
    .slice(0, MAX_UTXO_TRACES);

  return new Map(sorted);
}

export interface UtxoTraceResult {
  tx: MempoolTransaction;
  backward: TraceLayer[];
  forward: TraceLayer[];
  outspends: MempoolOutspend[];
}

/**
 * Trace provenance of wallet txs for graph pre-expansion, running at most
 * `concurrency` traces at once (each trace already runs 3 fetch chains).
 * A failed trace is skipped: its root appears without pre-expansion.
 */
export async function traceWalletTxs(
  txs: Map<string, MempoolTransaction>,
  api: MempoolClient,
  signal: AbortSignal,
  { depth, minSats, concurrency, barrier, budgetMs }: { depth: number; minSats: number; concurrency: number; barrier?: EntityBarrierCheck; budgetMs?: number },
  onTraced: (traced: number) => void,
): Promise<Map<string, UtxoTraceResult>> {
  // Only the graph uses these traces (never the grade): past the budget the rest show unexpanded.
  // ponytail: one fixed budget for every backend; scale it by backend speed if 2 min proves short on a fast node
  if (budgetMs) signal = abortSignalAny([signal, abortSignalTimeout(budgetMs)]);
  const queue = [...txs.entries()];
  const results = new Map<string, UtxoTraceResult>();
  let traced = 0;

  const worker = async () => {
    for (let next = queue.shift(); next && !signal.aborted; next = queue.shift()) {
      const [txid, tx] = next;
      try {
        // Raced against the signal: a request that ignores it must not hold the phase past the budget
        const stopped = new Promise<never>((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        stopped.catch(() => {}); // settled by the race, or after it
        const [bwResult, fwResult, outspends] = await Promise.race([stopped, Promise.all([
          traceBackward(tx, depth, minSats, api, signal, undefined, undefined, barrier),
          traceForward(tx, depth, minSats, api, signal, undefined, undefined, undefined, barrier),
          api.getTxOutspends(txid).catch(() => [] as MempoolOutspend[]),
        ])]);
        results.set(txid, { tx, backward: bwResult.layers, forward: fwResult.layers, outspends });
      } catch {
        // Failed trace - root will appear without pre-expansion
      }
      onTraced(++traced);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  return results;
}
