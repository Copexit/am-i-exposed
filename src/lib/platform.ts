/**
 * Native (Tauri desktop/Android) build support. The web build is the primary
 * product; native builds only change how requests leave the app.
 *
 * NEXT_PUBLIC_DESKTOP is inlined at build time, so on the web every
 * `if (IS_NATIVE)` branch (and the Tauri plugin import) is dropped. That
 * folding works only within a module: other modules declare their own
 * IS_NATIVE / IS_MOBILE_APP from process.env (enforced in eslint.config.mjs).
 */
export const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";
/** Android/iOS app build (core entity data only, phone conventions) */
export const IS_MOBILE_APP = IS_NATIVE && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";

/** First-run backend choice (native only): nothing external is requested until it is saved. */
export const BACKEND_CHOICE_KEY = "ami-backend-choice";
/** Optional SOCKS5 proxy (native only), e.g. socks5h://127.0.0.1:9050 for Tor, or BUILTIN_TOR_PROXY. */
export const SOCKS_PROXY_KEY = "ami-socks-proxy";
/**
 * Proxy value for the built-in Tor (Arti, src-tauri/src/tor.rs). Rust swaps it for
 * Arti's local SOCKS port and fails the request while Tor is off or connecting:
 * never a direct connection.
 */
export const BUILTIN_TOR_PROXY = "builtin-tor";

export type BackendChoice = "custom" | "tor" | "public";

export function parseBackendChoice(raw: string): BackendChoice | null {
  return raw === "custom" || raw === "tor" || raw === "public" ? raw : null;
}

/**
 * Accepts socks5:// or socks5h:// with a host and port and always returns
 * socks5h:// (or null): host names are resolved by the proxy, never locally, so
 * lookups do not leak outside Tor and .onion addresses work. BUILTIN_TOR_PROXY passes as is.
 */
export function normalizeSocksProxy(input: string): string | null {
  const s = input.trim().replace(/\/+$/, "");
  if (s === BUILTIN_TOR_PROXY) return s;
  const m = /^(socks5h?):\/\/([a-z0-9.-]+|\[[0-9a-f:]+\]):(\d{1,5})$/i.exec(s);
  const [, scheme, host, portText] = m ?? [];
  if (!scheme || !host || !portText) return null;
  const port = Number(portText);
  if (port < 1 || port > 65535) return null;
  return `socks5h://${host.toLowerCase()}:${port}`;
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

function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

let installed = false;
let nativeRequestId = 0;

/**
 * One request through the app's `http_fetch` command (src-tauri/src/http.rs):
 * one IPC round trip, a pooled keep-alive client per proxy, and the whole
 * response in one binary message: [u32 BE meta length][meta JSON][body].
 * Text bodies go as `body`; binary ones (bytes, Blob, or `message/ohttp-req`, e.g.
 * Payjoin relay requests) as base64 in `body_b64`, so they arrive byte for byte.
 */
async function nativeFetch(input: RequestInfo | URL, init: RequestInit | undefined, proxy: string | null): Promise<Response> {
  const signal = init?.signal;
  signal?.throwIfAborted();
  const req = new Request(input, init);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const b = init?.body;
  const binary = hasBody && (b instanceof Uint8Array || b instanceof ArrayBuffer || b instanceof Blob || req.headers.get("content-type") === "message/ohttp-req");
  const body = hasBody && !binary ? await req.text() : null;
  const body_b64 = binary ? bytesToBase64(new Uint8Array(await req.arrayBuffer())) : null;
  const id = ++nativeRequestId;
  const { invoke } = await import("@tauri-apps/api/core");
  const cancel = () => void invoke("http_cancel", { id }).catch(() => {});
  signal?.addEventListener("abort", cancel, { once: true });
  let raw: ArrayBuffer | number[];
  try {
    raw = await invoke<ArrayBuffer | number[]>("http_fetch", {
      req: { id, url: req.url, method: req.method, headers: [...req.headers], body, body_b64, proxy },
    });
  } catch (err) {
    // A cancelled request rejects with the signal's reason (TimeoutError / AbortError)
    // as browser fetch does, so timeouts are recognized and not retried
    if (signal?.aborted) throw signal.reason;
    throw new Error(String(err));
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
  // An abort that reached Rust before the request was registered did not cancel it
  signal?.throwIfAborted();
  const bytes = new Uint8Array(raw);
  const metaLen = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  const [status, url, headers] = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + metaLen))) as [number, string, [string, string][]];
  const nullBody = req.method === "HEAD" || [101, 103, 204, 205, 304].includes(status);
  const res = new Response(nullBody ? null : bytes.subarray(4 + metaLen), { status, headers });
  Object.defineProperty(res, "url", { value: url });
  return res;
}

/**
 * Replace window.fetch once, at startup, so every caller (API client, network
 * detection, Observatory, settings checks) is routed without touching call sites.
 */
export function installNativeFetch(): void {
  if (!IS_NATIVE || installed || typeof window === "undefined") return;
  installed = true;
  if (nativeProxy() === BUILTIN_TOR_PROXY) void torStart().catch(() => {});
  const webFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const configured = parseBackendChoice(readStorage(BACKEND_CHOICE_KEY)) !== null;
    // Electrum server backend (ssl:// or tcp://): mempool-style answers built from Electrum calls
    if (/^(ssl|tcp):\/\//i.test(url)) {
      if (!configured) throw new TypeError("No backend configured yet: choose one in the first-run window");
      const { electrumFetch } = await import("@/lib/api/electrum");
      return electrumFetch(url, init, normalizeSocksProxy(readStorage(SOCKS_PROXY_KEY)));
    }
    const route = routeFetch(url, window.location.origin, configured, setupOrigins);
    if (route === "web") return webFetch(input, init);
    if (route === "block") {
      throw new TypeError("No backend configured yet: choose one in the first-run window");
    }
    // A configured proxy is never bypassed: if it is down, the request fails.
    return nativeFetch(input, init, normalizeSocksProxy(readStorage(SOCKS_PROXY_KEY)));
  };
}

export type NativeOs = "macos" | "windows" | "linux" | "android" | "ios";

/** Best guess from the user agent; good enough for keyboard glyphs and CSS conventions. */
export function detectOs(ua: string): NativeOs {
  if (/android/i.test(ua)) return "android";
  if (/iphone|ipad|ipod/i.test(ua)) return "ios";
  if (/mac os x|macintosh/i.test(ua)) return "macos";
  if (/windows/i.test(ua)) return "windows";
  return "linux";
}

/**
 * Pre-paint script for native builds: marks <html> so CSS can apply app
 * conventions (no page scroll, no stray selection) before the first frame.
 */
export const NATIVE_PREPAINT = `(function(){var u=navigator.userAgent,o=/android/i.test(u)?"android":/iphone|ipad|ipod/i.test(u)?"ios":/mac os x|macintosh/i.test(u)?"macos":/windows/i.test(u)?"windows":"linux";var d=document.documentElement;d.dataset.native="";d.dataset.os=o})()`;

/** http(s) links that leave the app (anything not on the app's own origin). */
export function isExternalHref(href: string, origin: string): boolean {
  try {
    const u = new URL(href, origin);
    return (u.protocol === "http:" || u.protocol === "https:") && u.origin !== origin;
  } catch {
    return false;
  }
}

/** Open a URL in the system browser (native) or a new tab (web). */
export async function openExternal(url: string): Promise<void> {
  if (!IS_NATIVE) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(url);
}

/** Show the main window once the app has painted (it starts hidden to avoid a white flash). */
export async function showNativeWindow({ force = false }: { force?: boolean } = {}): Promise<void> {
  if (!IS_NATIVE) return;
  // A login start with the tray watch on stays in the tray (force: the lock screen needs the window)
  if (!force && (await startsHidden())) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const w = getCurrentWindow();
  await w.show();
  await w.setFocus();
}

const ZOOM_KEY = "ami-native-zoom";
const ZOOM_STEPS = [0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];

/** Next zoom level: dir -1 smaller, 1 larger, 0 reset. */
export function nextZoom(current: number, dir: -1 | 0 | 1): number {
  if (dir === 0) return 1;
  const i = ZOOM_STEPS.findIndex((z) => z >= current - 0.001);
  const at = i === -1 ? ZOOM_STEPS.length - 1 : i;
  return ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, at + dir))] ?? 1;
}

/** Webview zoom (View > Zoom), remembered across launches. */
export async function setNativeZoom(dir: -1 | 0 | 1 | null): Promise<void> {
  if (!IS_NATIVE) return;
  let current = 1;
  try {
    current = Number(localStorage.getItem(ZOOM_KEY)) || 1;
  } catch {
    /* storage unavailable */
  }
  const zoom = dir === null ? current : nextZoom(current, dir);
  try {
    localStorage.setItem(ZOOM_KEY, String(zoom));
  } catch {
    /* storage unavailable */
  }
  const { getCurrentWebview } = await import("@tauri-apps/api/webview");
  await getCurrentWebview().setZoom(zoom);
}

/** Native save dialog, then write the bytes to the chosen path. False when the user cancels. */
export async function nativeSaveFile(filename: string, bytes: Uint8Array): Promise<boolean> {
  const [{ save }, { writeFile }] = await Promise.all([import("@tauri-apps/plugin-dialog"), import("@tauri-apps/plugin-fs")]);
  const ext = filename.includes(".") ? filename.split(".").pop() : undefined;
  const path = await save({ defaultPath: filename, ...(ext ? { filters: [{ name: ext.toUpperCase(), extensions: [ext] }] } : {}) });
  if (!path) return false;
  await writeFile(path, bytes);
  return true;
}

/** Native yes/no dialog in the apps, window.confirm on the web. */
export async function confirmDialog(message: string, title: string): Promise<boolean> {
  if (!IS_NATIVE) return window.confirm(message);
  const { ask } = await import("@tauri-apps/plugin-dialog");
  return ask(message, { title, kind: "warning" });
}

/** Origin for links shared outside the app: the app's own origin (tauri://localhost) is dead elsewhere. */
export function publicOrigin(): string {
  return IS_NATIVE ? "https://am-i.exposed" : window.location.origin;
}

/** Apps with the Tor backend and no custom onion: mempool.space's onion, per network. */
export function nativeOnionDefault(): boolean {
  return IS_NATIVE && parseBackendChoice(readStorage(BACKEND_CHOICE_KEY)) === "tor";
}

/**
 * Android extras (local plugin src-tauri/android-extras): false where it is
 * missing (web, desktop, iOS) or the call fails, so callers fall back.
 */
async function androidExtras(cmd: "share" | "secure" | "tick", args?: Record<string, unknown>): Promise<boolean> {
  if (!IS_MOBILE_APP) return false;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke(`plugin:android-extras|${cmd}`, args);
    return true;
  } catch {
    return false;
  }
}

/** System share sheet with a file (Android app). False: not available, the caller saves instead. */
export async function nativeShareFile(blob: Blob, filename: string): Promise<boolean> {
  if (!IS_MOBILE_APP) return false;
  const data = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).slice(String(r.result).indexOf(",") + 1));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
  return androidExtras("share", { data, filename, mime: blob.type || "application/octet-stream" });
}

/** Privacy screen (Android app): blank in recent apps, no screenshots. */
export function setPrivacyScreen(on: boolean): Promise<boolean> {
  return androidExtras("secure", { on });
}

/** Light haptic confirmation (Android app; follows the system haptics setting). */
export function hapticTick(): void {
  void androidExtras("tick");
}

/** The configured SOCKS5 proxy (native), for requests that do not go through window.fetch. */
export function nativeProxy(): string | null {
  return IS_NATIVE ? normalizeSocksProxy(readStorage(SOCKS_PROXY_KEY)) : null;
}

/**
 * The proxy as a real SOCKS URL, for downloads that do not go through http.rs (desktop
 * updater, Android APK): built-in Tor resolves to its local port, and throws while it
 * is not connected, so the download fails instead of going out directly.
 */
export async function resolvedProxy(): Promise<string | null> {
  const proxy = nativeProxy();
  if (proxy !== BUILTIN_TOR_PROXY) return proxy;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("tor_proxy");
}

export type TorStatus = { on: boolean; ready: boolean; progress: number; error: string | null };

/** Start the built-in Tor (or retry a failed bootstrap); returns at once, see torStatus. */
export async function torStart(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("tor_start");
}

export async function torStop(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("tor_stop");
}

export async function torStatus(): Promise<TorStatus> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<TorStatus>("tor_status");
}

/** Tauri bundle the desktop app runs from (appimage, deb, nsis, msi, app...); null in dev builds or on failure. */
export async function nativeBundleType(): Promise<string | null> {
  if (!IS_NATIVE || IS_MOBILE_APP) return null;
  try {
    const { getBundleType } = await import("@tauri-apps/api/app");
    return (await getBundleType()) ?? null;
  } catch {
    return null;
  }
}

/** Android app: package that installed it (a store, the system installer or the app itself); null if unknown. */
export async function androidInstaller(): Promise<string | null> {
  if (!IS_MOBILE_APP) return null;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const r = await invoke<{ installer?: string }>("plugin:android-extras|installer");
    return r.installer || null;
  } catch {
    return null;
  }
}

/**
 * Desktop one-click update: tauri-plugin-updater fetches latest.json, downloads the
 * bundle (through the proxy when set), checks its minisign signature against the key
 * compiled into the app, installs it and the app relaunches. A failed check throws and
 * the current version keeps running. False: no newer version found.
 */
/** Bytes of an update download so far, and its size when the server sent it. */
export type DownloadProgress = { done: number; total: number | null };

export async function installDesktopUpdate(onProgress?: (p: DownloadProgress) => void): Promise<boolean> {
  const { check } = await import("@tauri-apps/plugin-updater");
  const proxy = await resolvedProxy();
  const update = await check(proxy ? { proxy } : undefined);
  if (!update) return false;
  let total = 0;
  let done = 0;
  await update.downloadAndInstall((e) => {
    if (e.event === "Started") total = e.data.contentLength ?? 0;
    else if (e.event === "Progress") {
      done += e.data.chunkLength;
      onProgress?.({ done, total: total || null });
    }
  });
  // Windows: the installer already closed the app. macOS and Linux: start the new version.
  const { relaunch } = await import("@tauri-apps/plugin-process");
  await relaunch();
  return true;
}

/**
 * Android: the APK is downloaded by the Kotlin plugin into the app's cache, through the
 * proxy when set, and rejected unless its SHA-256 matches. Streaming in Kotlin keeps a
 * 50 MB file out of the webview's memory and the IPC bridge.
 */
export async function downloadAndroidUpdate(url: string, sha256: string, onProgress?: (p: DownloadProgress) => void): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  const id = setInterval(() => {
    void invoke<{ done: number; total: number }>("plugin:android-extras|progress").then(
      (p) => onProgress?.({ done: p.done, total: p.total > 0 ? p.total : null }),
      () => {},
    );
  }, 500);
  try {
    await invoke("plugin:android-extras|download", { url, sha256, proxy: await resolvedProxy() });
  } finally {
    clearInterval(id);
  }
}

/**
 * Android: hands the downloaded APK to the system package installer. "permission": the
 * "install unknown apps" screen opened instead; the user allows it and taps again.
 */
export async function installAndroidUpdate(): Promise<"started" | "permission"> {
  const { invoke } = await import("@tauri-apps/api/core");
  const r = await invoke<{ needsPermission?: boolean }>("plugin:android-extras|install");
  return r.needsPermission ? "permission" : "started";
}

/** Setting (apps, off by default): clear the clipboard 60 s after copying an address, txid or xpub. */
export const CLIPBOARD_CLEAR_KEY = "ami-clipboard-clear";
/** Setting (apps, off by default): open bitcoin: links as a check of the address before paying. */
export const BITCOIN_HANDLER_KEY = "ami-bitcoin-handler";

/**
 * Apps: clears the clipboard after `ms` if it still holds what was just copied.
 * The text is compared natively (Rust on desktop, Kotlin on Android) and never
 * returned to the page. Android allows clipboard access only to the app in front,
 * so a clear that falls due in the background waits until the app is back.
 */
export function scheduleClipboardClear(text: string, ms: number): void {
  if (!IS_NATIVE) return;
  void (async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    if (!IS_MOBILE_APP) {
      setTimeout(() => void invoke("clipboard_clear_if", { expected: text }).catch(() => {}), ms);
      return;
    }
    const clear = () => void invoke("plugin:android-extras|clipclear", { expected: text }).catch(() => {});
    setTimeout(() => {
      if (document.visibilityState === "visible") return clear();
      const onVisible = () => {
        if (document.visibilityState !== "visible") return;
        document.removeEventListener("visibilitychange", onVisible);
        clear();
      };
      document.addEventListener("visibilitychange", onVisible);
    }, ms);
  })().catch(() => {});
}

/**
 * Apps: calls `onLink` with every link the app is opened with, at start and
 * later: am-i-exposed:// (deep-link plugin) and bitcoin: (not a configured
 * scheme, so it never registers at install: desktop gets it as the start
 * argument or from a second launch, Android through the extras plugin from
 * the activity alias the Settings switch enables). Returns the unsubscribe.
 */
export async function listenNativeLinks(onLink: (url: string) => void): Promise<() => void> {
  if (!IS_NATIVE) return () => {};
  const [{ getCurrent, onOpenUrl }, { invoke }] = await Promise.all([import("@tauri-apps/plugin-deep-link"), import("@tauri-apps/api/core")]);
  const unlisten = await onOpenUrl((urls) => urls.forEach(onLink));
  (await getCurrent().catch(() => null))?.forEach(onLink);
  if (!IS_MOBILE_APP) {
    const first = await invoke<string | null>("startup_link").catch(() => null);
    if (first) onLink(first);
    return unlisten;
  }
  // Android: an intent for the alias arrives while the app comes to the front
  const takeAndroid = () =>
    void invoke<{ url?: string | null }>("plugin:android-extras|link")
      .then((r) => {
        if (r.url) onLink(r.url);
      })
      .catch(() => {});
  const onVisible = () => {
    if (document.visibilityState === "visible") takeAndroid();
  };
  takeAndroid();
  document.addEventListener("visibilitychange", onVisible);
  // The system chooser is see-through: picked while the app was in front, the app never
  // became hidden, but it gets the window focus back
  window.addEventListener("focus", takeAndroid);
  return () => {
    unlisten();
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", takeAndroid);
  };
}

/**
 * Apps: make the app the bitcoin: handler, or stop being it. Desktop (Linux,
 * Windows) registers it with the OS at runtime; Android enables or disables the
 * activity alias that carries the bitcoin: intent filter. Throws on failure.
 */
export async function setBitcoinHandler(on: boolean): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await (IS_MOBILE_APP ? invoke("plugin:android-extras|linkhandler", { on }) : invoke("set_bitcoin_handler", { on }));
}

/** The OS lets the app become the bitcoin: handler at runtime (not macOS or iOS: schemes come from the bundle there). */
export function canHandleBitcoinLinks(): boolean {
  if (!IS_NATIVE || typeof navigator === "undefined") return false;
  const os = detectOs(navigator.userAgent);
  return os === "linux" || os === "windows" || os === "android";
}

export type NativeQrScan = { text: string } | "cancelled" | "denied";

/**
 * Android app: one QR code through the native camera scanner (tauri-plugin-barcode-scanner).
 * The camera permission is asked here, on first use. Throws when the scanner is unavailable.
 */
export async function scanQrNative(): Promise<NativeQrScan> {
  const { scan, Format, checkPermissions, requestPermissions } = await import("@tauri-apps/plugin-barcode-scanner");
  let perm = await checkPermissions();
  if (perm !== "granted") perm = await requestPermissions();
  if (perm !== "granted") return "denied";
  try {
    // Windowed: the camera preview is drawn under the webview, which shows its own frame and Cancel button
    const r = await scan({ formats: [Format.QRCode], windowed: true });
    return { text: r.content };
  } catch (err) {
    // Back button or the scanner's close button
    if (/cancel/i.test(String(err))) return "cancelled";
    throw err;
  }
}

/** Android app: stops a native QR scan in progress (its scan() resolves as "cancelled"). */
export async function cancelQrNative(): Promise<void> {
  if (!IS_MOBILE_APP) return;
  const { cancel } = await import("@tauri-apps/plugin-barcode-scanner");
  await cancel().catch(() => {});
}

/** Desktop app: the OS print dialog (Save as PDF there), in the light palette while it prints. */
export function printReport(): void {
  const html = document.documentElement;
  const theme = html.dataset.theme;
  html.dataset.theme = "light";
  const restore = () => {
    window.removeEventListener("afterprint", restore);
    document.removeEventListener("pointerdown", restore, true);
    document.removeEventListener("keydown", restore, true);
    if (theme === undefined) delete html.dataset.theme;
    else html.dataset.theme = theme;
  };
  window.addEventListener("afterprint", restore);
  window.print();
  // Linux blocks in print() and fires afterprint. macOS prints through Tauri's native
  // print operation, which fires no afterprint: the first input after the dialog restores.
  document.addEventListener("pointerdown", restore, true);
  document.addEventListener("keydown", restore, true);
}

// ---------- Encrypted store (roadmap 6.4) ----------

/**
 * localStorage keys that hold user data: in the apps they live in the encrypted
 * store (src-tauri/src/store.rs, namespace "local") and are read synchronously
 * from a copy loaded at unlock. Settings stay in localStorage (needed before unlock).
 */
export const SECURE_LOCAL_KEYS: readonly string[] = ["bookmarks", "recent-scans", "ami-saved-graphs", "ami-wallet-vault", "ami-payjoin-used", "ami-payjoin-ohttp-keys", "ami-migration"];
/** "1" once a Payjoin session was created on this device: only then are its records opened at start-up. Reveals Payjoin use, so encrypted in the apps. */
export const PAYJOIN_USED_KEY = "ami-payjoin-used";
/**
 * Key prefixes kept there too: `ami-signer-<walletId>` (which device signs a wallet, src/lib/payjoin/signer.ts),
 * `ami-fingerprint-<hash>` (a bare xpub's master fingerprint, src/lib/wallet/fingerprint-memory.ts)
 * and `ami-payjoin-receive-<walletId>` (the Payjoin receive consent, src/lib/payjoin/receive/consent.ts).
 */
export const SECURE_LOCAL_PREFIXES: readonly string[] = ["ami-signer-", "ami-fingerprint-", "ami-payjoin-receive-"];
/** "1" while the app lock is on (native). The key protection itself lives in Rust / the Android Keystore. */
export const APP_LOCK_KEY = "ami-app-lock";

let mirror: Map<string, string> | null = null;
let writeChain: Promise<unknown> = Promise.resolve();

async function storeInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

/** Writes in call order (commands run concurrently in Rust, so two quick writes could swap). */
function queueWrite(ns: string, entries: [string, string | null][]): Promise<void> {
  const p = writeChain.then(() => storeInvoke<void>("store_write", { ns, entries }));
  writeChain = p.catch(() => {});
  return p;
}

function secureKey(key: string): boolean {
  return IS_NATIVE && (SECURE_LOCAL_KEYS.includes(key) || SECURE_LOCAL_PREFIXES.some((p) => key.startsWith(p)));
}

/**
 * localStorage for the keys in SECURE_LOCAL_KEYS: the encrypted store in the apps,
 * plain localStorage on the web (same exceptions as localStorage there).
 */
export const storage = {
  getItem(key: string): string | null {
    if (secureKey(key)) return mirror?.get(key) ?? null;
    return localStorage.getItem(key);
  },
  setItem(key: string, value: string): void {
    if (!secureKey(key)) return localStorage.setItem(key, value);
    if (!mirror) throw new Error("store locked");
    mirror.set(key, value);
    void queueWrite("local", [[key, value]]).catch(() => {});
  },
  removeItem(key: string): void {
    if (!secureKey(key)) return localStorage.removeItem(key);
    mirror?.delete(key);
    void queueWrite("local", [[key, null]]).catch(() => {});
  },
  /** Every stored key (the apps: the encrypted store's keys too). */
  keys(): string[] {
    const web = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter((k): k is string => k !== null);
    return mirror ? [...new Set([...web, ...mirror.keys()])] : web;
  },
};

/** Async key-value namespaces of the encrypted store (response cache, saved wallets). Native only. */
export const nativeStore = {
  get: (ns: string, k: string) => storeInvoke<string | null>("store_get", { ns, k }),
  getAll: (ns: string) => storeInvoke<[string, string][]>("store_get_all", { ns }),
  write: queueWrite,
  clear: (ns: string) => queueClear(ns),
  count: (ns: string) => storeInvoke<number>("store_count", { ns }),
  evict: (ns: string, max: number) => storeInvoke<number>("store_evict", { ns, max }),
  /** The store is unlocked (openStore succeeded and no wipe since). */
  isOpen: () => mirror !== null,
  /**
   * Runs `fn` alone in the write queue, so a read-modify-write cannot interleave with
   * any other store write. `fn` gets unqueued calls: queued ones would wait on itself.
   */
  exclusive<T>(fn: (raw: RawStore) => Promise<T>): Promise<T> {
    const p = writeChain.then(() => fn(rawStore));
    writeChain = p.catch(() => {});
    return p;
  },
};

export interface RawStore {
  get(ns: string, k: string): Promise<string | null>;
  getAll(ns: string): Promise<[string, string][]>;
  write(ns: string, entries: [string, string | null][]): Promise<void>;
}

const rawStore: RawStore = {
  get: (ns, k) => storeInvoke("store_get", { ns, k }),
  getAll: (ns) => storeInvoke("store_get_all", { ns }),
  write: (ns, entries) => storeInvoke("store_write", { ns, entries }),
};

function queueClear(ns: string): Promise<void> {
  const p = writeChain.then(() => storeInvoke<void>("store_clear", { ns }));
  writeChain = p.catch(() => {});
  return p;
}

export type StoreMode = "key" | "passphrase" | "keyring";

/** A rejected store or Keystore call as an Error carrying its short code ("passphrase", "wrong-key", "auth"...). */
function asCodeError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

/**
 * Opens the encrypted store and loads the synchronous copy. Android: the key comes
 * from the Keystore (a biometric / device credential prompt titled `title` when the
 * lock is on). Desktop: the OS keychain, or the passphrase. Rejects with a code from
 * store.rs ("passphrase", "no-keyring", "wrong-key"...) or the Kotlin plugin ("auth"
 * when the prompt was dismissed, "invalidated", "no-credential").
 */
export async function openStore(opts: { passphrase?: string; title?: string } = {}): Promise<StoreMode> {
  try {
    const key = IS_MOBILE_APP ? (await storeInvoke<{ key: string }>("plugin:android-extras|unwrap", { title: opts.title })).key : undefined;
    const mode = await storeInvoke<StoreMode>("store_open", { key, passphrase: opts.passphrase });
    mirror = new Map(await nativeStore.getAll("local"));
    return mode;
  } catch (e) {
    throw asCodeError(e);
  }
}

/** App lock unlock (the store stays open): biometric / device credential prompt (Android), passphrase (desktop). */
export async function verifyUnlock(opts: { passphrase?: string; title?: string }): Promise<boolean> {
  if (IS_MOBILE_APP) {
    return storeInvoke("plugin:android-extras|authenticate", { title: opts.title }).then(() => true, () => false);
  }
  return storeInvoke<boolean>("store_verify", { passphrase: opts.passphrase ?? "" }).catch(() => false);
}

/**
 * Turns the key protection of the app lock on or off. Android: after a prompt, the
 * store key is rewrapped by a Keystore key that needs (or not) authentication.
 * Desktop: on = the passphrase protects the store; off = a key in the OS keychain.
 */
export async function setStoreProtection(on: boolean, opts: { passphrase?: string; title?: string }): Promise<void> {
  try {
    if (IS_MOBILE_APP) await storeInvoke("plugin:android-extras|protect", { on, title: opts.title });
    else await storeInvoke("store_set_passphrase", { passphrase: on ? opts.passphrase : null });
  } catch (e) {
    throw asCodeError(e);
  }
}

/** Wipe all data: the store and its key (keychain entry or Keystore key), then the webview's storage. */
export async function wipeNativeData(): Promise<void> {
  await writeChain;
  await storeInvoke("store_wipe");
  await storeInvoke("tor_wipe");
  if (IS_MOBILE_APP) await storeInvoke("plugin:android-extras|wipe");
  mirror = null;
  try {
    localStorage.clear();
    sessionStorage.clear();
  } catch {
    /* unavailable */
  }
  await Promise.all(["aie-cache", "aie-wallets", "aie-payjoin"].map(deleteIdb));
  if (typeof caches !== "undefined") await Promise.all((await caches.keys()).map((k) => caches.delete(k)));
}

/** Deletes an IndexedDB database; resolves whatever happens (missing, blocked). */
export function deleteIdb(name: string): Promise<void> {
  return new Promise((resolve) => {
    if (typeof indexedDB === "undefined" || indexedDB === null) return resolve();
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
}

/** For tests: set or drop the synchronous copy. */
export function _resetStoreForTest(entries?: [string, string][]): void {
  mirror = entries ? new Map(entries) : null;
  writeChain = Promise.resolve();
}

// ---------- Wallet watch: notifications, tray, autostart (roadmap 6.7, 4.13, 4.14, 4.19) ----------

/** Apps: notification permission, asked only when the user turns a wallet watch on or starts a Payjoin receive. */
export async function requestNotificationPermission(): Promise<boolean> {
  if (!IS_NATIVE) return false;
  try {
    const { isPermissionGranted, requestPermission } = await import("@tauri-apps/plugin-notification");
    return (await isPermissionGranted()) || (await requestPermission()) === "granted";
  } catch {
    return false;
  }
}

/**
 * Apps: an OS notification. Callers pass generic text only (notificationText in
 * wallet/watch-store): it shows on lock screens. Nothing happens without permission.
 */
export async function notifyNative(title: string, body: string): Promise<void> {
  if (!IS_NATIVE) return;
  try {
    const { isPermissionGranted, sendNotification } = await import("@tauri-apps/plugin-notification");
    if (await isPermissionGranted()) sendNotification({ title, body });
  } catch {
    /* unavailable: alerts stay in the app */
  }
}

/**
 * Apps: "Payjoin: signature needed" (a receive entered its signature step while its
 * screen was not up). Generic text only, as it shows on lock screens. A no-op on the web.
 */
export async function notifySignatureNeeded(): Promise<void> {
  if (!IS_NATIVE) return;
  const { default: i18n } = await import("i18next");
  // Before i18next is ready, t() gives undefined: the English text then
  const t = (k: string, d: string) => (i18n.t(k, { defaultValue: d }) as string | undefined) || d;
  await notifyNative(
    t("wallet.payjoin.receive.notifyTitle", "Payjoin: signature needed"),
    t("wallet.payjoin.receive.notifyBody", "Open am-i.exposed to sign the payment arriving. The signature window is 15 minutes."),
  );
}

/** Show, unminimize and focus the main window (tray "Open"). */
export async function revealNativeWindow(): Promise<void> {
  if (!IS_NATIVE) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const w = getCurrentWindow();
  await w.unminimize().catch(() => {});
  await w.show();
  await w.setFocus();
}

type TrayHandle = { icon: import("@tauri-apps/api/tray").TrayIcon; status: import("@tauri-apps/api/menu").MenuItem };
let tray: TrayHandle | null = null;
let trayQueue: Promise<void> = Promise.resolve();

/**
 * Desktop: the wallet watch tray icon (status line, Open, Quit), or none (null).
 * Calls run in order; a repeat call only updates the status text.
 */
export function setWatchTray(spec: { status: string; open: string; quit: string; onOpen: () => void } | null): Promise<void> {
  if (!IS_NATIVE || IS_MOBILE_APP) return Promise.resolve();
  trayQueue = trayQueue.then(async () => {
    if (!spec) {
      await tray?.icon.close();
      tray = null;
      return;
    }
    if (tray) return tray.status.setText(spec.status);
    const [{ TrayIcon }, { Menu, MenuItem }, { defaultWindowIcon, exit }] = await Promise.all([
      import("@tauri-apps/api/tray"), import("@tauri-apps/api/menu"), import("@tauri-apps/api/app"),
    ]);
    const status = await MenuItem.new({ id: "watch-status", text: spec.status, enabled: false });
    const menu = await Menu.new({
      items: [
        status,
        { id: "watch-open", text: spec.open, action: spec.onOpen },
        { id: "watch-quit", text: spec.quit, action: () => void exit(0) },
      ],
    });
    const icon = await TrayIcon.new({ id: "wallet-watch", icon: (await defaultWindowIcon()) ?? undefined, tooltip: "am-i.exposed", menu, showMenuOnLeftClick: true });
    tray = { icon, status };
  }).catch(() => {});
  return trayQueue;
}

let closeToTray: Promise<() => void> | null = null;

/** Desktop: while on, closing the window hides it (the tray keeps the app running); off, closing quits as before. */
export async function setCloseToTray(on: boolean): Promise<void> {
  if (!IS_NATIVE || IS_MOBILE_APP || on === (closeToTray !== null)) return;
  if (!on) {
    const off = closeToTray;
    closeToTray = null;
    (await off?.catch(() => null))?.();
    return;
  }
  closeToTray = import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
    const w = getCurrentWindow();
    return w.onCloseRequested(async (e) => {
      e.preventDefault();
      await w.hide();
    });
  });
  await closeToTray.catch(() => { closeToTray = null; });
}

/** Desktop: start at login, hidden in the tray (tauri-plugin-autostart adds the "--hidden" argument). */
export async function setAutostart(on: boolean): Promise<void> {
  const { enable, disable } = await import("@tauri-apps/plugin-autostart");
  await (on ? enable() : disable());
}

export async function isAutostartOn(): Promise<boolean> {
  if (!IS_NATIVE || IS_MOBILE_APP) return false;
  try {
    const { isEnabled } = await import("@tauri-apps/plugin-autostart");
    return await isEnabled();
  } catch {
    return false;
  }
}

/** Setting (desktop, off by default): keep watching in the tray when the window is closed. */
export const WATCH_TRAY_KEY = "ami-watch-tray";
let hiddenStart: Promise<boolean> | null = null;

/** Desktop: started at login with the tray watch on, so the window stays hidden until opened from the tray. */
export function startsHidden(): Promise<boolean> {
  hiddenStart ??= IS_NATIVE && !IS_MOBILE_APP && readStorage(WATCH_TRAY_KEY) === "1"
    ? storeInvoke<boolean>("launched_hidden").catch(() => false)
    : Promise.resolve(false);
  return hiddenStart;
}
