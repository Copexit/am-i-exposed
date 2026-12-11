import { createCachedMempoolClient } from "./cached-client";
import { createMempoolClient } from "./mempool";
import { isElectrumUrl } from "./normalize-api-url";
import type { NetworkConfig } from "@/lib/bitcoin/networks";
import { withEntityPrefetch } from "@/lib/analysis/entity-filter/native-entity";
import { isLockOn } from "@/lib/backup/wallet-vault";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

/** Timeout for hosted mempool.space (and Tor) */
const HOSTED_TIMEOUT_MS = 15_000;
/** Timeout for self-hosted / Umbrel / custom Electrs backends (heavy queries can be slow) */
const LOCAL_TIMEOUT_MS = 60_000;

/**
 * Detect whether a base URL points to a local/self-hosted API
 * (Umbrel /api proxy, localhost, LAN IPs, .onion, .local).
 *
 * Covers: relative paths, localhost, 127.0.0.1, ::1, RFC-1918
 * private ranges (10.*, 172.16-31.*, 192.168.*), .local mDNS
 * hostnames, and Tor .onion addresses.
 */
export function isLocalApi(url: string): boolean {
  if (url.startsWith("/")) return true; // Umbrel /api proxy
  try {
    const host = new URL(url).hostname;
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]"
    ) return true;
    // RFC-1918 private IP ranges
    if (/^192\.168(\.\d{1,3}){2}$/.test(host) || /^10(\.\d{1,3}){3}$/.test(host)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}$/.test(host)) return true;
    // mDNS / Tor
    if (host.endsWith(".local") || host.endsWith(".onion")) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * API client backed by a single mempool.space-compatible endpoint.
 * All responses are transparently cached in IndexedDB for cross-session reuse.
 *
 * Self-hosted/Umbrel APIs get a 60s per-request timeout (Electrs can be slow
 * on large addresses). Hosted mempool.space keeps the default 15s timeout.
 */
export function createApiClient(config: NetworkConfig, signal?: AbortSignal, { fresh = false, skipCache = isLockOn }: { fresh?: boolean; skipCache?: () => boolean } = {}) {
  // Electrum servers build each answer from several calls (parent txs, headers): local timeouts
  const local = isLocalApi(config.mempoolBaseUrl) || isElectrumUrl(config.mempoolBaseUrl);
  const timeoutMs = local ? LOCAL_TIMEOUT_MS : HOSTED_TIMEOUT_MS;
  const retryTimeouts = !local;
  // `fresh`: bypass the response cache (a saved wallet's quick refresh needs current data);
  // `skipCache`: bypass it while true, asked per request. Default: while the wallet lock is on
  // (any tab), no response lands in the clear cache, whatever asked for it
  const client = fresh
    ? createMempoolClient(config.mempoolBaseUrl, { signal, timeoutMs, retryTimeouts })
    : createCachedMempoolClient(config.mempoolBaseUrl, undefined, { signal, timeoutMs, retryTimeouts }, skipCache);
  // Native apps: full entity data is looked up in Rust, in one batch per response
  return IS_NATIVE ? withEntityPrefetch(client) : client;
}

export type ApiClient = ReturnType<typeof createApiClient>;
