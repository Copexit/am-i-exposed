/**
 * Native (Tauri desktop/Android) build support. The web build is the primary
 * product; native builds only change how requests leave the app.
 *
 * NEXT_PUBLIC_DESKTOP is inlined at build time, so on the web every
 * `if (IS_NATIVE)` branch (and the Tauri plugin import) is dropped.
 */
export const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

/** First-run backend choice (native only): nothing external is requested until it is saved. */
export const BACKEND_CHOICE_KEY = "ami-backend-choice";
/** Optional SOCKS5 proxy (native only), e.g. socks5h://127.0.0.1:9050 for Tor. */
export const SOCKS_PROXY_KEY = "ami-socks-proxy";

export type BackendChoice = "custom" | "tor" | "public";

export function parseBackendChoice(raw: string): BackendChoice | null {
  return raw === "custom" || raw === "tor" || raw === "public" ? raw : null;
}

/**
 * Accepts only socks5:// or socks5h:// with a host and port (socks5h resolves
 * DNS through the proxy, which .onion needs). Returns the normalized URL or null.
 */
export function normalizeSocksProxy(input: string): string | null {
  const s = input.trim().replace(/\/+$/, "");
  const m = /^(socks5h?):\/\/([a-z0-9.-]+|\[[0-9a-f:]+\]):(\d{1,5})$/i.exec(s);
  const [, scheme, host, portText] = m ?? [];
  if (!scheme || !host || !portText) return null;
  const port = Number(portText);
  if (port < 1 || port > 65535) return null;
  return `${scheme.toLowerCase()}://${host.toLowerCase()}:${port}`;
}

export type FetchRoute = "web" | "native" | "block";

/**
 * Where a request goes in a native build:
 * - "web": the app's own files (same origin, relative, data:, blob:) via the webview
 * - "native": any other http(s) origin, via Rust (no CORS, optional SOCKS5 proxy)
 * - "block": an external origin before the user chose a backend, unless that
 *   origin is being tested in the first-run window
 */
export function routeFetch(
  url: string,
  origin: string,
  configured: boolean,
  setupOrigins: ReadonlySet<string>,
): FetchRoute {
  let u: URL;
  try {
    u = new URL(url, origin);
  } catch {
    return "web";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "web";
  if (u.origin === origin) return "web";
  if (!configured && !setupOrigins.has(u.origin)) return "block";
  return "native";
}

const setupOrigins = new Set<string>();

/** Let the first-run window test a backend before a choice is saved. */
export function allowSetupOrigin(url: string): void {
  try {
    setupOrigins.add(new URL(url).origin);
  } catch {
    /* invalid URL: nothing to allow */
  }
}

function readStorage(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

let installed = false;

/**
 * Replace window.fetch once, at startup, so every caller (API client, network
 * detection, Observatory, settings checks) is routed without touching call sites.
 */
export function installNativeFetch(): void {
  if (!IS_NATIVE || installed || typeof window === "undefined") return;
  installed = true;
  const webFetch = window.fetch.bind(window);
  const plugin = import("@tauri-apps/plugin-http");

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const configured = parseBackendChoice(readStorage(BACKEND_CHOICE_KEY)) !== null;
    const route = routeFetch(url, window.location.origin, configured, setupOrigins);
    if (route === "web") return webFetch(input, init);
    if (route === "block") {
      throw new TypeError("No backend configured yet: choose one in the first-run window");
    }
    const proxy = normalizeSocksProxy(readStorage(SOCKS_PROXY_KEY));
    // A configured proxy is never bypassed: if it is down, the request fails.
    const { fetch: nativeFetch } = await plugin;
    return nativeFetch(input, { ...init, ...(proxy ? { proxy: { all: proxy } } : {}) });
  };
}
