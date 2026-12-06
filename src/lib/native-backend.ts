/**
 * The native apps' backend as two answers: which server, and how it is reached.
 * Stored in the three keys every install already has (choice, custom URL, proxy),
 * so old values read as one of these pairs with no migration step.
 */
import { BUILTIN_TOR_PROXY, type BackendChoice } from "@/lib/platform";
import { isElectrumUrl } from "@/lib/api/normalize-api-url";

/** mempool: own mempool instance; electrum: own electrs/Fulcrum; public: mempool.space */
export type Server = "mempool" | "electrum" | "public";
/** builtin: Tor inside the app (Arti); external: a SOCKS proxy (Orbot, Tor service); direct: no Tor */
export type Route = "builtin" | "external" | "direct";

export interface Setup {
  server: Server;
  /** Own server's address (mempool API or ssl:// / tcp://); "" for mempool.space */
  url: string;
  route: Route;
  /** External Tor's SOCKS URL; null otherwise */
  proxy: string | null;
}

/**
 * Any stored form, old ones included: "tor" with a custom onion URL was "own node
 * through Tor", "tor" without one is mempool.space's onion.
 */
export function readSetup(choice: BackendChoice | null, api: string | null, proxy: string | null): Setup {
  const server: Server = api && choice !== "public" ? (isElectrumUrl(api) ? "electrum" : "mempool") : "public";
  // First run: mempool.space through the built-in Tor
  const route: Route = choice === null || proxy === BUILTIN_TOR_PROXY ? "builtin" : proxy ? "external" : "direct";
  return { server, url: server === "public" ? "" : (api ?? ""), route, proxy: route === "external" ? proxy : null };
}

/** The three stored values for a setup (null = key removed). */
export function writeSetup(s: Setup): { choice: BackendChoice; api: string | null; proxy: string | null } {
  const proxy = s.route === "builtin" ? BUILTIN_TOR_PROXY : s.route === "external" ? s.proxy : null;
  // "tor" keeps mempool.space on its onion address (nativeOnionDefault): its clearnet API times out over Tor exits
  if (s.server === "public") return { choice: s.route === "direct" ? "public" : "tor", api: null, proxy };
  return { choice: "custom", api: s.url, proxy };
}

/** Host of a mempool API URL or an Electrum server, lowercased; "" when it cannot be read. */
export function hostOf(url: string): string {
  const m = /^[a-z][a-z0-9+.-]*:\/\/(\[[^\]]*\]|[^/:?#]*)/i.exec(url.trim());
  return (m?.[1] ?? "").toLowerCase();
}

/**
 * onion: reached only through Tor. local: a home network or Tailscale address, which
 * Tor cannot reach (exits refuse private addresses; MagicDNS names resolve only on the
 * device). public: either route works.
 */
export function hostKind(url: string): "onion" | "local" | "public" {
  const h = hostOf(url);
  if (!h) return "public";
  if (h.endsWith(".onion")) return "onion";
  if (h.startsWith("[")) return /^\[(::1\]|f[cd]|fe80)/.test(h) ? "local" : "public";
  if (!h.includes(".") || h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".home.arpa") || h.endsWith(".ts.net")) return "local";
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  if (!ip) return "public";
  const a = Number(ip[1]);
  const b = Number(ip[2]);
  const local = a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  return local ? "local" : "public";
}

/** The route actually used: an .onion host needs Tor, a home network host cannot use it. */
export function effectiveRoute(picked: Route, url: string): Route {
  const kind = hostKind(url);
  if (kind === "onion" && picked === "direct") return "builtin";
  if (kind === "local") return "direct";
  return picked;
}
