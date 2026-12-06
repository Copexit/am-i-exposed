import { nativeProxy } from "@/lib/platform";
import { getService } from "./registry";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

const WORKER_BASE = "https://coinjoin-stats.copexit.workers.dev";
const UMBREL_BASE = "/tor-proxy";

/**
 * Services the apps still reach through the worker: nostr snapshots (built from
 * WebSocket relays, see workers/coinjoin-stats/nostr.js) and HodlHodl, whose
 * Cloudflare front answers 403 to clients without a browser User-Agent.
 */
const NATIVE_VIA_WORKER = new Set(["hodlhodl"]);

/**
 * Apps (no CORS in Rust): the provider itself, its clearnet base or, with a
 * SOCKS proxy (Tor) set, its onion when it has no clearnet base. Null when the
 * app cannot reach it directly.
 */
export function nativeServiceUrl(serviceId: string, path: string, proxy: string | null): string | null {
  const s = getService(serviceId);
  if (!s || s.relays || NATIVE_VIA_WORKER.has(serviceId)) return null;
  const base = s.base ?? (proxy ? s.onion : undefined);
  return base ? base + path : null;
}

/** Public site goes through the worker, self-hosted through the tor-proxy sidecar, the apps straight to the provider. */
export function serviceUrl(serviceId: string, path: string, { isUmbrel }: { isUmbrel: boolean }): string {
  const direct = IS_NATIVE ? nativeServiceUrl(serviceId, path, nativeProxy()) : null;
  return direct ?? `${isUmbrel ? UMBREL_BASE : WORKER_BASE}/svc/${serviceId}${path}`;
}
