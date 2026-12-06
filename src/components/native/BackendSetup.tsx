"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { motion } from "motion/react";
import { AlertTriangle, Check, Eye, Globe, Laptop, Loader2, Server, Shield, Smartphone, X, Zap } from "lucide-react";
import { SheetPanel } from "./SheetPanel";
import { createLocalStorageStore } from "@/hooks/createLocalStorageStore";
import { useModal } from "./top-modal";
import { normalizeApiUrl, normalizeBackendUrl, normalizeElectrumUrl } from "@/lib/api/normalize-api-url";
import { ELECTRUM_TLS_EVENT, createElectrumBackend, nativeTransport, parseTlsError, setElectrumPin } from "@/lib/api/electrum";
import { chainFromGenesis, type BackendChain } from "@/lib/api/backend-network";
import { abortSignalTimeout } from "@/lib/abort-signal";
import { detectBackendChain, isSupportedChain } from "@/lib/api/backend-network";
import { NETWORK_CONFIG } from "@/lib/bitcoin/networks";
import { effectiveRoute, hostKind, hostOf, readSetup, writeSetup, type Route, type Server as ServerKind, type Setup } from "@/lib/native-backend";
import {
  BACKEND_CHOICE_KEY,
  BUILTIN_TOR_PROXY,
  SOCKS_PROXY_KEY,
  allowSetupOrigin,
  installNativeFetch,
  normalizeSocksProxy,
  parseBackendChoice,
  torStart,
  torStatus,
  torStop,
  type BackendChoice,
  type TorStatus,
} from "@/lib/platform";

// Before any component renders or fetches: route requests through Rust, and
// block external ones until a backend is chosen.
installNativeFetch();

// Inlined per module (see platform.ts)
const IS_MOBILE_APP = process.env.NEXT_PUBLIC_DESKTOP === "1" && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";
const CUSTOM_API_KEY = "ami-custom-api-url"; // same key as useCustomApi
const DEFAULT_PROXY = "socks5h://127.0.0.1:9050";
const ONION_API = NETWORK_CONFIG.mainnet.mempoolOnionUrl ?? "";
const PUBLIC_API = NETWORK_CONFIG.mainnet.mempoolBaseUrl;

export const backendChoiceStore = createLocalStorageStore<BackendChoice | null>(
  BACKEND_CHOICE_KEY,
  null,
  parseBackendChoice,
  (v) => v ?? "",
);
export const proxyStore = createLocalStorageStore<string | null>(SOCKS_PROXY_KEY, null, normalizeSocksProxy, (v) => v ?? "");
export const customApiStore = createLocalStorageStore<string | null>(CUSTOM_API_KEY, null, normalizeBackendUrl, (v) => v ?? "");

/** The saved backend as its two answers (server, route); old stored forms included. */
export function savedSetup(): Setup {
  return readSetup(backendChoiceStore.getSnapshot(), customApiStore.getSnapshot(), proxyStore.getSnapshot());
}

/** Same, re-rendering when any of its three keys changes. */
export function useSavedSetup(): Setup | null {
  const choice = useSyncExternalStore(backendChoiceStore.subscribe, backendChoiceStore.getSnapshot, () => null);
  const api = useSyncExternalStore(customApiStore.subscribe, customApiStore.getSnapshot, () => null);
  const proxy = useSyncExternalStore(proxyStore.subscribe, proxyStore.getSnapshot, () => null);
  return choice === null ? null : readSetup(choice, api, proxy);
}

// "Change backend": the window opens over the running app; the current choice stays until a new one is saved
let reopened = false;
const reopenListeners = new Set<() => void>();
function setReopened(v: boolean): void {
  reopened = v;
  reopenListeners.forEach((l) => l());
}
const reopenStore = {
  subscribe: (l: () => void) => {
    reopenListeners.add(l);
    return () => reopenListeners.delete(l);
  },
  get: () => reopened,
};

/** Open the backend window again; Cancel keeps the current backend. */
export function reopenBackendSetup(): void {
  setReopened(true);
}

type Tofu = { kind: "untrusted" | "changed"; fingerprint: string; server: string };
type Test =
  | { state: "idle" }
  | { state: "checking"; tor?: number }
  | { state: "ok"; label: string }
  | { state: "error"; message: string }
  | ({ state: "tofu" } & Tofu);

// A pinned Electrum server presented another certificate: reopen the window with the new fingerprint
let tlsChange: Tofu | null = null;
if (typeof window !== "undefined") {
  window.addEventListener(ELECTRUM_TLS_EVENT, (e) => {
    const detail = (e as CustomEvent<Tofu | undefined>).detail;
    if (!detail || reopened || backendChoiceStore.getSnapshot() === null) return;
    tlsChange = detail;
    setReopened(true);
  });
}

/**
 * First-run window of the native apps, and Settings > Change backend. Two
 * independent answers: which server (own mempool, own Electrum, mempool.space)
 * and how it is reached (built-in Tor, external Tor, direct). Nothing external
 * is requested until a choice is saved (the fetch gate in platform.ts), then the
 * app reloads so no request built for the old backend survives.
 */
export function BackendSetup() {
  // A fresh form each time the window opens, starting from the backend in use
  const reopen = useSyncExternalStore(reopenStore.subscribe, reopenStore.get, () => false);
  return <BackendSetupDialog key={reopen ? "change" : "first"} />;
}

function BackendSetupDialog() {
  const { t } = useTranslation();
  const choice = useSyncExternalStore(backendChoiceStore.subscribe, backendChoiceStore.getSnapshot, () => "public" as const);
  const [saved] = useState(savedSetup);
  const [server, setServer] = useState<ServerKind>(saved.server);
  // One address per kind of server: switching between them keeps what was typed
  const [urls, setUrls] = useState({ mempool: saved.server === "mempool" ? saved.url : "", electrum: saved.server === "electrum" ? saved.url : "" });
  const [picked, setPicked] = useState<Route>(saved.route);
  const [proxy, setProxy] = useState(saved.proxy ?? DEFAULT_PROXY);
  const [test, setTest] = useState<Test>(() => {
    const change = tlsChange;
    tlsChange = null;
    return change ? { state: "tofu", ...change } : { state: "idle" };
  });
  const titleId = useId();
  const serverId = useId();
  const routeId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const sheet = useRef<(() => void) | null>(null);
  const reopen = useSyncExternalStore(reopenStore.subscribe, reopenStore.get, () => false);
  // Testing writes the proxy (http.rs reads it per request): Cancel puts the saved one back
  const [savedProxy] = useState(() => proxyStore.getSnapshot());
  const open = choice === null || reopen;
  // A backend is already set: this is "Change backend", which can be dismissed
  const changing = choice !== null;
  const cancel = () => {
    if (savedProxy) proxyStore.set(savedProxy);
    else proxyStore.remove();
    // A test may have started the built-in Tor
    if (savedProxy !== BUILTIN_TOR_PROXY) void torStop().catch(() => {});
    setTest({ state: "idle" });
    setReopened(false);
  };
  // X, backdrop and Escape slide the sheet out first; it calls cancel when done
  const close = () => (sheet.current ?? cancel)();
  useModal(ref, open, changing ? close : undefined);
  // The certificate question appears under the fields: bring it into view
  const tofuRef = useRef<HTMLDivElement>(null);
  // A pick that opens fields below (address, SOCKS proxy) brings them into view
  const serverRef = useRef<HTMLDivElement>(null);
  const routeRef = useRef<HTMLElement>(null);
  const reveal = (el: { current: HTMLElement | null }) =>
    requestAnimationFrame(() => el.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
  useEffect(() => {
    if (test.state === "tofu") tofuRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [test.state]);
  if (!open) return null;

  const own = server !== "public";
  const url = own ? urls[server] : "";
  const kind = own ? hostKind(url) : "public";
  const route = own ? effectiveRoute(picked, url) : picked;
  const tor = route !== "direct";
  const android = isAndroid();
  const routeLabel = (r: Route) =>
    r === "builtin"
      ? t("native.tor.builtin", { defaultValue: "Built-in Tor" })
      : r === "external"
        ? android
          ? t("native.tor.orbot", { defaultValue: "Orbot" })
          : t("native.tor.external", { defaultValue: "External Tor" })
        : t("native.setup.direct", { defaultValue: "Direct" });

  const reset = () => setTest({ state: "idle" });
  const pickServer = (s: ServerKind) => {
    setServer(s);
    reveal(serverRef);
    reset();
  };
  const pickRoute = (r: Route) => {
    setPicked(r);
    reveal(routeRef);
    reset();
  };

  /** The address the test and save use: mempool.space's onion through Tor (its clearnet API times out over exits). */
  function target(): string | null {
    if (server === "electrum") return normalizeElectrumUrl(urls.electrum);
    return normalizeApiUrl(own ? url : tor ? ONION_API : PUBLIC_API);
  }

  async function runTest(): Promise<void> {
    const api = target();
    if (!api) {
      setTest({
        state: "error",
        message:
          server === "electrum"
            ? t("native.setup.electrumInvalid", { defaultValue: "Enter an Electrum server as ssl://host:50002 or tcp://host:50001" })
            : t("native.setup.invalidUrl", { defaultValue: "Enter a full http:// or https:// API address, e.g. http://umbrel.local:3006/api" }),
      });
      return;
    }
    let p: string | null = null;
    if (route === "external") {
      p = normalizeSocksProxy(proxy);
      if (!p || p === BUILTIN_TOR_PROXY) {
        setTest({ state: "error", message: t("native.setup.invalidProxy", { defaultValue: "Enter a SOCKS5 proxy such as socks5h://127.0.0.1:9050" }) });
        return;
      }
    } else if (route === "builtin") {
      p = BUILTIN_TOR_PROXY;
      setTest({ state: "checking", tor: 0 });
      const err = await waitForTor((progress) => setTest({ state: "checking", tor: progress }));
      if (err) {
        setTest({
          state: "error",
          message:
            err === "timeout"
              ? t("native.tor.timeout", { defaultValue: "Tor is taking too long to connect. Check the internet connection, then test again." })
              : t("native.tor.failed", { detail: err, defaultValue: "Tor could not connect. Check the internet connection, then test again. Details: {{detail}}" }),
        });
        return;
      }
    }
    // Every request reads the proxy from storage: never a direct request while Tor is chosen
    if (p) proxyStore.set(p);
    else proxyStore.remove();
    setTest({ state: "checking" });
    try {
      let height: number;
      let chain: BackendChain | null;
      if (server === "electrum") {
        const backend = createElectrumBackend(nativeTransport(api, p));
        height = await backend.tipHeight();
        chain = chainFromGenesis((await backend.chain()).genesis);
      } else {
        allowSetupOrigin(api);
        const res = await fetch(`${api}/blocks/tip/height`, { signal: abortSignalTimeout(tor ? 60_000 : 15_000) });
        height = parseInt(await res.text(), 10);
        if (!res.ok || !(height > 0)) throw new Error(`HTTP ${res.status}`);
        chain = await detectBackendChain(api, { refresh: true });
      }
      const net = chain && isSupportedChain(chain) ? NETWORK_CONFIG[chain].label : t("native.setup.unknownNetwork", { defaultValue: "unknown network" });
      setTest({
        state: "ok",
        label: t("native.setup.connected", { network: net, height: height.toLocaleString(), defaultValue: "Connected: {{network}}, block {{height}}" }),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const tls = server === "electrum" ? parseTlsError(detail) : null;
      if (tls) setTest({ state: "tofu", ...tls, server: api });
      else
        setTest({
          state: "error",
          message:
            route === "external" && android
              ? t("native.setup.orbotDown", { defaultValue: "No answer through Orbot. Check that Orbot is installed and started, then test again." })
              : t("native.setup.failed", { detail, defaultValue: "Connection failed: {{detail}}" }),
        });
    }
  }

  function trustCertificate(tofu: Tofu): void {
    setElectrumPin(tofu.server, tofu.fingerprint);
    void runTest();
  }

  async function save(): Promise<void> {
    const api = target();
    if (!api) return;
    // Built-in Tor keeps running only when it is the route in use
    if (route !== "builtin") await torStop().catch(() => {});
    const w = writeSetup({ server, url: own ? api : "", route, proxy: route === "external" ? normalizeSocksProxy(proxy) : null });
    if (w.api) customApiStore.set(w.api);
    else customApiStore.remove();
    if (w.proxy) proxyStore.set(w.proxy);
    else proxyStore.remove();
    backendChoiceStore.set(w.choice);
    window.location.reload();
  }

  const servers: { id: ServerKind; icon: typeof Server; title: string; desc: string; placeholder?: string; hint?: string }[] = [
    {
      id: "mempool",
      icon: Server,
      title: t("native.setup.mempoolTitle", { defaultValue: "My own mempool" }),
      desc: t("native.setup.mempoolDesc", { defaultValue: "Umbrel, Start9 or any mempool instance" }),
      placeholder: "http://umbrel.local:3006/api",
      hint: t("native.setup.urlHint", { defaultValue: "Away from home: its Tailscale or .onion address." }),
    },
    {
      id: "electrum",
      icon: Zap,
      title: t("native.setup.electrumTitle", { defaultValue: "My own Electrum server" }),
      desc: t("native.setup.electrumDesc", { defaultValue: "electrs or Fulcrum" }),
      placeholder: "ssl://umbrel.local:50002",
      hint: t("native.setup.electrumHint", { defaultValue: "ssl://host:50002, or tcp://host:50001 on a home network." }),
    },
    {
      id: "public",
      icon: Globe,
      title: "mempool.space",
      desc: t("native.setup.publicDesc", { defaultValue: "Public server, no setup" }),
    },
  ];
  const inputClass =
    "w-full bg-surface-inset border border-card-border rounded-lg px-3 min-h-[44px] text-sm text-foreground font-mono placeholder:text-muted/70 focus-visible:border-bitcoin/50";
  const inputProps = { spellCheck: false, autoCapitalize: "off", autoCorrect: "off", inputMode: "url", enterKeyHint: "go" } as const;
  // A forced route says why, under the switch
  const forced =
    kind === "onion"
      ? t("native.setup.onionForced", { defaultValue: "An .onion address is reached only through Tor." })
      : kind === "local"
        ? t("native.setup.localForced", { defaultValue: "A home network or Tailscale address is reached directly: Tor cannot reach it." })
        : null;

  return (
    <div
      className="fixed inset-0 z-[300] flex items-end sm:items-center justify-center bg-background/80 backdrop-blur-sm sm:p-4 native-safe-top"
      onClick={(e) => {
        if (changing && e.target === e.currentTarget) close();
      }}
    >
      <SheetPanel
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onDismiss={changing ? cancel : undefined}
        closeRef={sheet}
        header={
          <div className="shrink-0 px-5 sm:px-6 pt-1 sm:pt-6 pb-3">
            <div className="flex items-start gap-3">
              <h2 id={titleId} className="flex-1 text-lg font-semibold text-foreground text-balance">
                {changing
                  ? t("native.settings.change", { defaultValue: "Change backend" })
                  : t("native.setup.title", { defaultValue: "Choose where blockchain data comes from" })}
              </h2>
              {changing && (
                <button
                  type="button"
                  onClick={close}
                  aria-label={t("common.cancel", { defaultValue: "Cancel" })}
                  className="-mr-2 -mt-1 shrink-0 h-11 w-11 flex items-center justify-center rounded-full text-muted hover:text-foreground hover:bg-surface-inset"
                >
                  <X size={20} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        }
        className="glass w-full sm:max-w-lg max-h-[90dvh] sm:max-h-[calc(100dvh-2rem)] flex flex-col rounded-t-2xl sm:rounded-2xl border border-card-border shadow-lg"
      >
        <div
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 sm:px-6 pb-5 space-y-6"
          // Enter (or the keyboard's Go key) in an address field tests it
          onKeyDown={(e) => {
            if (e.key === "Enter" && e.target instanceof HTMLInputElement && e.target.type === "text" && test.state !== "checking") void runTest();
          }}
        >
          {!changing && (
            <p className="text-sm text-muted leading-relaxed">
              {t("native.setup.intro", {
                defaultValue: "Analysis runs on this device; addresses and transactions are looked up on a server. Nothing is requested until it is set up here.",
              })}
            </p>
          )}

          <RouteLine
            device={IS_MOBILE_APP || android ? Smartphone : Laptop}
            deviceLabel={t("native.setup.thisDevice", { defaultValue: "This device" })}
            hop={tor ? routeLabel(route) : null}
            serverIcon={server === "electrum" ? Zap : own ? Server : Globe}
            serverLabel={
              own
                ? shortHost(hostOf(url)) || t("native.setup.yourServer", { defaultValue: "Your server" })
                : tor
                  ? t("native.setup.publicOnion", { defaultValue: "mempool.space onion" })
                  : "mempool.space"
            }
            tone={own ? "good" : tor ? "muted" : "warn"}
            mono={own && hostOf(url) !== ""}
            note={
              own
                ? t("native.setup.private", { defaultValue: "Lookups go only to your server." })
                : `${
                    tor
                      ? t("native.setup.seesLookups", {
                          defaultValue: "Tor hides the IP address, not the lookups: mempool.space still sees what is looked up and can link a session.",
                        })
                      : t("native.setup.seesAll", { defaultValue: "mempool.space sees this device's IP address together with every lookup." })
                  } ${t("native.setup.onlyOwn", { defaultValue: "Only your own server keeps lookups private." })}`
            }
          />

          <section className="space-y-2.5">
            <h3 id={serverId} className="text-sm font-medium text-foreground">
              {t("native.setup.serverHeading", { defaultValue: "Server" })}
            </h3>
            <div role="radiogroup" aria-labelledby={serverId} className="space-y-2">
              {servers.map(({ id, icon: Icon, title, desc, placeholder, hint }) => {
                const on = server === id;
                return (
                  <div key={id} ref={on ? serverRef : undefined} className={`scroll-my-3 rounded-xl border transition-colors ${on ? "border-bitcoin/60 bg-bitcoin/[0.07]" : "border-card-border"}`}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={on}
                      onClick={() => pickServer(id)}
                      className={`w-full flex items-center gap-3 text-left rounded-xl px-3 py-2.5 min-h-[56px] cursor-pointer ${on ? "" : "hover:bg-surface-inset"}`}
                    >
                      <Icon size={18} className={`shrink-0 ${on ? "text-bitcoin" : "text-muted"}`} aria-hidden="true" />
                      <span className="flex-1 min-w-0">
                        <span className="block text-sm font-medium text-foreground">{title}</span>
                        <span className="block text-xs text-muted">{desc}</span>
                      </span>
                    </button>
                    {on && placeholder && (
                      <div className="px-3 pb-3 space-y-1.5">
                        <input
                          type="text"
                          value={urls[id as "mempool" | "electrum"]}
                          onChange={(e) => {
                            const v = e.target.value;
                            setUrls((u) => ({ ...u, [id]: v }));
                            reset();
                          }}
                          aria-label={
                            id === "electrum"
                              ? t("native.setup.electrumLabel", { defaultValue: "Electrum server" })
                              : t("native.setup.urlLabel", { defaultValue: "Mempool API URL" })
                          }
                          placeholder={placeholder}
                          className={inputClass}
                          {...inputProps}
                        />
                        <p className="text-xs text-muted leading-relaxed">{hint}</p>
                        {id === "electrum" && (
                          <p className="text-xs text-muted leading-relaxed">
                            {t("native.setup.electrumGaps", { defaultValue: "Without mempool: no fiat prices, address autocomplete or pre-broadcast check." })}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          {test.state === "tofu" && (
            <div ref={tofuRef} role="alert" className="scroll-mb-4 rounded-xl border border-severity-medium/40 bg-severity-medium/10 p-3 space-y-3 text-sm text-foreground">
              <div className="flex items-start gap-2">
                <AlertTriangle size={16} className="shrink-0 mt-0.5 text-severity-medium" aria-hidden="true" />
                <p className="leading-relaxed">
                  {test.kind === "changed"
                    ? t("native.setup.tofuChanged", {
                        defaultValue:
                          "This server's certificate changed since it was trusted. A reinstalled server explains it; otherwise someone may be intercepting the connection. Compare the new fingerprint with the one your server shows before trusting it.",
                      })
                    : t("native.setup.tofuNew", {
                        defaultValue:
                          "This server's certificate is self-signed, which is normal for a personal electrs or Fulcrum server. Compare its fingerprint with the one your server shows, then trust it. It is remembered, and the app asks again if it ever changes.",
                      })}
                </p>
              </div>
              <p className="text-xs text-muted">
                {t("native.setup.tofuFingerprint", { defaultValue: "SHA-256 fingerprint" })}
                {/* Four lines of eight bytes: easy to compare with the server's own display */}
                <span className="selectable block font-mono text-foreground">
                  {test.fingerprint.match(/.{1,16}/g)?.map((line, i) => (
                    <span key={i} className="block">{line.match(/.{2}/g)?.join(":")}</span>
                  ))}
                </span>
              </p>
              <button
                type="button"
                onClick={() => trustCertificate(test)}
                className="w-full text-sm font-medium rounded-lg px-4 py-3 border border-severity-medium/50 hover:bg-severity-medium/10 text-foreground transition-colors cursor-pointer"
              >
                {t("native.setup.tofuTrust", { defaultValue: "Trust this certificate" })}
              </button>
            </div>
          )}

          <section ref={routeRef} className="scroll-my-3 space-y-2.5">
            <h3 id={routeId} className="text-sm font-medium text-foreground">
              {t("native.setup.routeHeading", { defaultValue: "Connection" })}
            </h3>
            <div role="radiogroup" aria-labelledby={routeId} className="grid grid-cols-3 gap-1 rounded-xl bg-surface-inset border border-card-border p-1">
              {(["builtin", "external", "direct"] as const).map((r) => {
                const on = route === r;
                // .onion: Tor only; home network: direct only
                const off = (kind === "onion" && r === "direct") || (kind === "local" && r !== "direct");
                return (
                  <button
                    key={r}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    disabled={off}
                    onClick={() => pickRoute(r)}
                    className={`min-h-[44px] rounded-lg px-1.5 py-1 text-[13px] leading-tight font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-35 ${
                      on ? "bg-surface-1 text-foreground shadow-(--shadow-sm) ring-1 ring-bitcoin/50" : "text-muted enabled:hover:text-foreground"
                    }`}
                  >
                    {routeLabel(r)}
                  </button>
                );
              })}
            </div>
            {(forced || route === "builtin") && (
              <p className="text-xs text-muted leading-relaxed">
                {[forced, route === "builtin" && t("native.tor.builtinDesc", { defaultValue: "Tor runs inside the app. The first connection can take a minute." })]
                  .filter(Boolean)
                  .join(" ")}
              </p>
            )}
            {route === "external" && (
              <div className="space-y-3">
                {android && <OrbotGuide />}
                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-foreground">{t("native.setup.proxyLabel", { defaultValue: "Tor SOCKS5 proxy" })}</span>
                  <input
                    type="text"
                    value={proxy}
                    onChange={(e) => {
                      setProxy(e.target.value);
                      reset();
                    }}
                    className={inputClass}
                    {...inputProps}
                  />
                  {!android && (
                    <span className="block text-xs text-muted">
                      {t("native.setup.proxyHint", { defaultValue: "Tor service: port 9050. Tor Browser running: port 9150." })}
                    </span>
                  )}
                </label>
              </div>
            )}
          </section>
        </div>

        {/* Always in view: the result of the test and the actions */}
        <div className="shrink-0 border-t border-hairline px-5 sm:px-6 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))] sm:pb-5 space-y-2.5">
          {test.state === "ok" && (
            <p role="status" className="flex items-center gap-1.5 text-xs text-severity-good">
              <Check size={14} aria-hidden="true" />
              {test.label}
            </p>
          )}
          {test.state === "error" && (
            <p role="alert" className="flex items-start gap-1.5 text-xs text-severity-high max-h-24 overflow-y-auto">
              <X size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
              <span className="break-words">{test.message}</span>
            </p>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void runTest()}
              disabled={test.state === "checking"}
              className="flex-1 inline-flex items-center justify-center gap-2 text-sm font-medium rounded-lg px-4 min-h-[44px] border border-hairline-strong bg-surface-1 shadow-(--shadow-sm) hover:border-bitcoin/40 text-foreground disabled:opacity-60 transition-colors cursor-pointer"
            >
              {test.state === "checking" && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
              {test.state === "checking" && test.tor !== undefined
                ? t("native.tor.connecting", { progress: test.tor, defaultValue: "Connecting to Tor: {{progress}}%" })
                : t("native.setup.test", { defaultValue: "Test connection" })}
            </button>
            <button
              type="button"
              onClick={() => void save()}
              disabled={test.state !== "ok"}
              className="flex-1 text-sm font-semibold rounded-lg px-4 min-h-[44px] bg-bitcoin hover:bg-bitcoin/90 text-black disabled:opacity-40 disabled:hover:bg-bitcoin disabled:cursor-not-allowed transition-colors cursor-pointer"
            >
              {changing ? t("native.setup.saveChange", { defaultValue: "Save" }) : t("native.setup.save", { defaultValue: "Save and continue" })}
            </button>
          </div>
          {test.state !== "ok" && test.state !== "checking" && (
            <p className="text-center text-xs text-muted">{t("native.setup.saveNeedsTest", { defaultValue: "Test the connection to continue." })}</p>
          )}
        </div>
      </SheetPanel>
    </div>
  );
}

/** Long onion hosts shortened to stay on one line: "mempoolhqx...onion". */
function shortHost(host: string): string {
  return host.length > 22 && host.endsWith(".onion") ? `${host.slice(0, 10)}\u2026onion` : host;
}

/**
 * The answer to both questions as one picture: this device, the Tor hop when there
 * is one, the server, and what the server learns. Updates as the choices change.
 */
function RouteLine({
  device: Device,
  deviceLabel,
  hop,
  serverIcon: ServerIcon,
  serverLabel,
  tone,
  note,
  mono,
}: {
  device: typeof Server;
  deviceLabel: string;
  hop: string | null;
  serverIcon: typeof Server;
  serverLabel: string;
  tone: "good" | "muted" | "warn";
  note: string;
  /** The server label is a host name */
  mono: boolean;
}) {
  // Through Tor: a dashed line (wrapped in Tor); direct: solid, amber when the server sees the IP address
  const line = `mt-5 flex-1 min-w-2 border-t ${hop ? "border-dashed border-bitcoin/60" : tone === "warn" ? "border-severity-medium/70" : "border-hairline-strong"}`;
  const NoteIcon = tone === "good" ? Check : tone === "warn" ? AlertTriangle : Eye;
  return (
    <div className="rounded-xl border border-hairline bg-surface-inset/60 px-3 sm:px-4 pt-4 pb-3.5 space-y-3" data-testid="route-line">
      <div className="flex items-start" aria-hidden="true">
        <Hop icon={Device} label={deviceLabel} />
        <span className={line} />
        {hop && <Hop key="tor" icon={Shield} label={hop} accent appear />}
        {hop && <span className={line} />}
        <Hop icon={ServerIcon} label={serverLabel} mono={mono} />
      </div>
      <p className={`flex items-start gap-2 text-xs leading-relaxed ${tone === "good" ? "text-severity-good" : tone === "warn" ? "text-foreground" : "text-muted"}`}>
        <NoteIcon size={14} className={`shrink-0 mt-px ${tone === "warn" ? "text-severity-medium" : ""}`} aria-hidden="true" />
        <span>{note}</span>
      </p>
    </div>
  );
}

function Hop({ icon: Icon, label, accent, mono, appear }: { icon: typeof Server; label: ReactNode; accent?: boolean; mono?: boolean; appear?: boolean }) {
  return (
    <motion.span
      initial={appear ? { opacity: 0, scale: 0.85 } : false}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.18, ease: "easeOut" }}
      className="flex flex-col items-center gap-1.5 w-[28%] max-w-28 shrink-0"
    >
      <span
        className={`grid place-items-center size-10 rounded-full border ${
          accent ? "border-bitcoin/60 bg-bitcoin/10 text-bitcoin" : "border-hairline-strong bg-surface-1 text-foreground"
        }`}
      >
        <Icon size={18} />
      </span>
      <span className={`max-w-full line-clamp-2 text-center text-[11px] leading-snug text-muted text-balance ${mono ? "font-mono break-all" : ""}`}>{label}</span>
    </motion.span>
  );
}

/**
 * Settings entry in native builds, replacing the web custom-URL panel: its
 * "Reset to default" would silently switch to mempool.space.
 */
export function NativeBackendSettings() {
  const { t } = useTranslation();
  const setup = useSavedSetup();
  const server = setup?.server ?? "public";
  const route = setup?.route ?? "direct";
  const label =
    server === "mempool"
      ? t("native.setup.mempoolTitle", { defaultValue: "My own mempool" })
      : server === "electrum"
        ? t("native.setup.electrumTitle", { defaultValue: "My own Electrum server" })
        : "mempool.space";
  const via =
    route === "builtin"
      ? t("native.tor.builtin", { defaultValue: "Built-in Tor" })
      : route === "external"
        ? (setup?.proxy ?? "")
        : t("native.setup.direct", { defaultValue: "Direct" });
  const host = server === "public" ? (route === "direct" ? "mempool.space" : t("native.setup.publicOnion", { defaultValue: "mempool.space onion" })) : (setup?.url ?? "");
  const Icon = server === "public" ? Globe : server === "electrum" ? Zap : Server;
  return (
    <button
      type="button"
      onClick={reopenBackendSetup}
      className="w-full flex items-center gap-3 rounded-xl border border-card-border bg-surface-inset/60 px-4 py-3 min-h-[56px] text-left hover:border-bitcoin/40 transition-colors cursor-pointer"
    >
      <Icon size={18} className={`shrink-0 ${server === "public" && route === "direct" ? "text-severity-medium" : "text-severity-good"}`} aria-hidden="true" />
      <span className="flex-1 min-w-0">
        <span className="block text-[11px] font-medium uppercase tracking-wider text-muted">{t("native.settings.backend", { defaultValue: "Backend" })}</span>
        <span className="block text-sm text-foreground">{label}</span>
        <span className="block text-xs text-muted truncate">
          <span className="font-mono">{host}</span>, {via}
        </span>
      </span>
      <span className="shrink-0 text-xs font-medium text-bitcoin">{t("native.settings.changeShort", { defaultValue: "Change" })}</span>
    </button>
  );
}

/** Starts the built-in Tor and waits until it is connected: null, "timeout" or the error text. */
async function waitForTor(onProgress: (percent: number) => void, timeoutMs = 120_000): Promise<string | null> {
  try {
    await torStart();
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const s = await torStatus();
      if (s.ready) return null;
      if (s.error) return s.error;
      onProgress(s.progress);
      await new Promise((r) => setTimeout(r, 500));
    }
    return "timeout";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Built-in Tor status, one poller shared by every reader (the Tor screen, the top bar
 * pill, the status bar), so they never disagree. Every second while connecting, every
 * 5 s once connected (a dropped connection shows again), every 10 s after an error, with a
 * new bootstrap each time (offline at launch). Runs only while something is subscribed.
 */
let torState: TorStatus | null = null;
const torListeners = new Set<() => void>();
let torTimer: ReturnType<typeof setTimeout> | null = null;

async function pollTor(): Promise<void> {
  const s = await torStatus().catch(() => null);
  if (torListeners.size === 0) return;
  if (JSON.stringify(s) !== JSON.stringify(torState)) {
    torState = s;
    torListeners.forEach((fn) => fn());
  }
  if (s?.error) void torStart().catch(() => {});
  torTimer = setTimeout(() => void pollTor(), s?.error ? 10_000 : s?.ready ? 5_000 : 1_000);
}

function subscribeTor(fn: () => void): () => void {
  torListeners.add(fn);
  if (torListeners.size === 1) void pollTor();
  return () => {
    torListeners.delete(fn);
    if (torListeners.size === 0) {
      if (torTimer) clearTimeout(torTimer);
      torTimer = null;
      torState = null;
    }
  };
}
const noSubscribe = () => () => {};
const getTor = () => torState;
const getNoTor = () => null;

/** Built-in Tor status while it is the chosen route; null otherwise (and before the first answer). */
export function useTorStatus(): TorStatus | null {
  const proxy = useSyncExternalStore(proxyStore.subscribe, proxyStore.getSnapshot, () => null);
  const on = proxy === BUILTIN_TOR_PROXY;
  return useSyncExternalStore(on ? subscribeTor : noSubscribe, on ? getTor : getNoTor, getNoTor);
}

/** Asks the Tor screen to show now (the top bar pill), instead of after its grace time. */
let torScreenAsked = 0;
const torScreenListeners = new Set<() => void>();
export const torScreenRequest = {
  ask: () => {
    torScreenAsked++;
    torScreenListeners.forEach((fn) => fn());
  },
  subscribe: (fn: () => void) => {
    torScreenListeners.add(fn);
    return () => torScreenListeners.delete(fn);
  },
  get: () => torScreenAsked,
};

function isAndroid(): boolean {
  return typeof navigator !== "undefined" && /android/i.test(navigator.userAgent);
}

/**
 * Official Orbot sources only (Guardian Project), checked 2026-12-05: the
 * orbot.app download page, the Play listing it links, the Guardian Project
 * F-Droid repository, and the GitHub releases of guardianproject/orbot-android.
 * Never mirrors or APK sites.
 */
const ORBOT_LINKS = [
  { key: "native.setup.orbotPlay", label: "Google Play", url: "https://play.google.com/store/apps/details?id=org.torproject.android" },
  { key: "native.setup.orbotFdroid", label: "F-Droid", url: "https://guardianproject.info/fdroid/" },
  { key: "native.setup.orbotSite", label: "orbot.app", url: "https://orbot.app/en/download/" },
  { key: "native.setup.orbotGithub", label: "GitHub releases", url: "https://github.com/guardianproject/orbot-android/releases" },
] as const;

/** Android, External Tor: Orbot's SOCKS proxy (roadmap 6.5b). */
function OrbotGuide() {
  const { t } = useTranslation();
  return (
    <div className="rounded-lg border border-card-border bg-surface-inset p-3 space-y-2 text-xs text-muted">
      <p className="font-medium text-foreground">{t("native.setup.orbotTitle", { defaultValue: "Tor on Android: Orbot" })}</p>
      <ol className="list-decimal pl-4 space-y-1">
        <li>{t("native.setup.orbotStep1", { defaultValue: "Install Orbot from one of the official sources below." })}</li>
        <li>{t("native.setup.orbotStep2", { defaultValue: "Open Orbot and connect. To skip its device-wide VPN, first turn on Power User Mode in Orbot's settings: this app only needs Orbot's SOCKS proxy." })}</li>
        <li>{t("native.setup.orbotStep3", { defaultValue: "Come back here and press Test connection. The proxy below is Orbot's default." })}</li>
      </ol>
      <ul className="grid grid-cols-2 gap-2 pt-1">
        {ORBOT_LINKS.map((l) => (
          <li key={l.url}>
            <a href={l.url} target="_blank" rel="noopener noreferrer" className="flex items-center justify-center text-center min-h-[44px] rounded-lg border border-card-border px-2 text-bitcoin font-medium hover:border-bitcoin/40">
              {t(l.key, { defaultValue: l.label })}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}
