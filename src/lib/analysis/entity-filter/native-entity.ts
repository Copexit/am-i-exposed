/**
 * Native apps: the entity data lives in Rust (src-tauri/src/entity.rs), memory-mapped.
 *
 * - Core: the index bytes come over IPC and are parsed as on the web, so every
 *   synchronous matcher works unchanged.
 * - Full (95 MB): never enters JavaScript. The addresses of every fetched
 *   transaction or address are looked up in Rust in one batch before the
 *   matchers run (withEntityPrefetch, prefetchEntities) and the answers cached
 *   here; filter.has and lookupEntityName/Category read that cache. An address
 *   never prefetched falls back to the core index.
 */

import type { MempoolClient } from "@/lib/api/mempool";
import { BACKEND_CHOICE_KEY, nativeProxy, parseBackendChoice } from "@/lib/platform";
import type { AddressFilter, FilterMeta } from "./types";
import { normalizeAddress, setNativeFullCache, type NativeEntry } from "./entity-index";
import type { ProgressCallback } from "./filter-loader";

interface NativeMatch {
  address: string;
  name: string | null;
  category: string | null;
}

type NativeMeta = Omit<FilterMeta, "version">;

const cache = new Map<string, NativeEntry | null>();
let active = false;

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const core = await import("@tauri-apps/api/core");
  return core.invoke<T>(cmd, args);
}

/** Core index bytes (bundled with the app) for parseEntityIndex. */
export async function nativeCoreIndex(): Promise<ArrayBuffer> {
  const raw = await invoke<ArrayBuffer | number[]>("entity_core");
  return raw instanceof ArrayBuffer ? raw : new Uint8Array(raw).buffer;
}

function fullFilter(meta: NativeMeta, core: AddressFilter | null): AddressFilter {
  cache.clear();
  setNativeFullCache(cache);
  active = true;
  return {
    has(address: string): boolean {
      const hit = cache.get(normalizeAddress(address));
      return hit === undefined ? (core?.has(address) ?? false) : hit !== null;
    },
    meta: { version: 1, ...meta },
  };
}

/** The full data already on this device (downloaded earlier), or null. */
export async function openNativeFull(core: AddressFilter | null): Promise<AddressFilter | null> {
  const meta = await invoke<NativeMeta | null>("entity_full_open");
  return meta ? fullFilter(meta, core) : null;
}

/**
 * Download the full data from the website into the app data folder (through the
 * configured proxy, SHA-256 checked, swapped atomically). Already current: no download.
 */
export async function downloadNativeFull(
  core: AddressFilter | null,
  onProgress?: ProgressCallback,
): Promise<AddressFilter> {
  let choice = "";
  try {
    choice = localStorage.getItem(BACKEND_CHOICE_KEY) ?? "";
  } catch { /* storage unavailable */ }
  // Nothing external is requested before the user chose a backend
  if (!parseBackendChoice(choice)) throw new Error("No backend configured yet");
  const { Channel } = await import("@tauri-apps/api/core");
  const channel = new Channel<[number, number]>();
  channel.onmessage = ([loaded, total]) => onProgress?.(loaded, total);
  const meta = await invoke<NativeMeta>("entity_full_download", { proxy: nativeProxy(), onProgress: channel });
  return fullFilter(meta, core);
}

/** True when the website has newer full data than the downloaded set. */
export async function nativeFullUpdateAvailable(): Promise<boolean> {
  try {
    return await invoke<boolean>("entity_full_check", { proxy: nativeProxy() });
  } catch {
    return false;
  }
}

/** Every `scriptpubkey_address` / `address` string in API data (txs, address info, cached results). */
export function collectAddresses(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const v of value) collectAddresses(v, out);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === "string") {
        if (k === "scriptpubkey_address" || k === "address") out.add(v);
      } else if (typeof v === "object") collectAddresses(v, out);
    }
  }
  return out;
}

/** Look up (in one batch) the addresses in `value` not yet known. No-op without full data. */
export async function prefetchEntities(value: unknown): Promise<void> {
  if (!active) return;
  const todo = [...collectAddresses(value)].filter((a) => !cache.has(normalizeAddress(a)));
  if (todo.length === 0) return;
  try {
    const matches = await invoke<NativeMatch[]>("entity_lookup", { addresses: todo });
    for (const a of todo) cache.set(normalizeAddress(a), null);
    for (const m of matches) cache.set(normalizeAddress(m.address), { name: m.name, category: m.category });
  } catch { /* not cached: lookups fall back to the core index */ }
}

/** API client whose tx and address results are prefetched before they are returned. */
export function withEntityPrefetch(client: MempoolClient): MempoolClient {
  const wrap = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const value = await fn(...args);
      await prefetchEntities(value);
      return value;
    };
  return {
    ...client,
    getTransaction: wrap(client.getTransaction),
    getAddress: wrap(client.getAddress),
    getAddressTxs: wrap(client.getAddressTxs),
  };
}
