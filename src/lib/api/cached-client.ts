/**
 * Cached mempool client wrapper.
 *
 * Wraps a MempoolClient with transparent IndexedDB caching.
 * Returns the same interface so consumers need zero code changes.
 * Keys and TTLs live in cache-policy.ts (shared with the CLI).
 */

import { createMempoolClient, type MempoolClient, type MempoolClientOptions } from "./mempool";
import { idbGet, idbPut } from "./idb-cache";
import { cacheKeyPrefix, withCachePolicy, type WithCache } from "./cache-policy";
import { getAnalysisSettings } from "@/lib/analysis/settings";
import { isBackendChainPending } from "./backend-network";

/**
 * Cache-or-fetch helper. Checks IDB cache first (if caching is enabled),
 * falls back to the fetch function, then stores the result with the given TTL.
 * The ttlFn receives the fetched value so TTL can adapt to the data.
 * `skip` is asked before the read and again before the write (per request, so
 * a request already running when it turns true writes nothing).
 */
const withIdbCache = (skip?: () => boolean): WithCache => async (key, fn, ttlFn) => {
  const on = () => getAnalysisSettings().enableCache && !skip?.();
  if (on()) {
    const cached = await idbGet<Awaited<ReturnType<typeof fn>>>(key);
    if (cached !== undefined) return cached;
  }

  const value = await fn();
  if (on()) {
    const ttl = ttlFn ? ttlFn(value) : undefined;
    // Negative TTL signals "don't cache this result"
    if (ttl === undefined || ttl >= 0) {
      idbPut(key, value, ttl, skip).catch((e) => console.warn("cache write failed:", e));
    }
  }
  return value;
};

/**
 * Create a MempoolClient with transparent IndexedDB caching.
 * All methods have the same signature as the base MempoolClient.
 * While `skipCache()` is true, requests neither read nor write the cache.
 */
export function createCachedMempoolClient(
  baseUrl: string,
  network?: string,
  options?: MempoolClientOptions,
  skipCache?: () => boolean,
): MempoolClient {
  // The backend's chain is being re-asked: its cache key prefix may be wrong, so no cache
  if (isBackendChainPending(baseUrl)) return createMempoolClient(baseUrl, options);
  return withCachePolicy(
    createMempoolClient(baseUrl, options),
    cacheKeyPrefix(baseUrl, network),
    withIdbCache(skipCache),
  );
}
