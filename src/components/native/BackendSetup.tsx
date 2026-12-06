"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Check, Globe, Loader2, Network, Server, Shield, X } from "lucide-react";
import { SheetPanel } from "./SheetPanel";
import { createLocalStorageStore } from "@/hooks/createLocalStorageStore";
import { useModal } from "./top-modal";
import { isElectrumUrl, normalizeApiUrl, normalizeBackendUrl, normalizeElectrumUrl } from "@/lib/api/normalize-api-url";
import { ELECTRUM_TLS_EVENT, createElectrumBackend, nativeTransport, parseTlsError, setElectrumPin } from "@/lib/api/electrum";
import { chainFromGenesis } from "@/lib/api/backend-network";
import { abortSignalTimeout } from "@/lib/abort-signal";
import { detectBackendChain, isSupportedChain } from "@/lib/api/backend-network";
import { NETWORK_CONFIG } from "@/lib/bitcoin/networks";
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

const CUSTOM_API_KEY = "ami-custom-api-url"; // same key as useCustomApi
const DEFAULT_PROXY = "socks5h://127.0.0.1:9050";
const ONION_API = NETWORK_CONFIG.mainnet.mempoolOnionUrl ?? "";

export const backendChoiceStore = createLocalStorageStore<BackendChoice | null>(
  BACKEND_CHOICE_KEY,
  null,
  parseBackendChoice,
  (v) => v ?? "",
);
export const proxyStore = createLocalStorageStore<string | null>(SOCKS_PROXY_KEY, null, normalizeSocksProxy, (v) => v ?? "");
export const customApiStore = createLocalStorageStore<string | null>(CUSTOM_API_KEY, null, normalizeBackendUrl, (v) => v ?? "");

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
/** The window's options: an Electrum server is saved as a "custom" backend with an ssl:// or tcp:// URL. */
type SetupOption = BackendChoice | "electrum";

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
 * First-run window of the native apps. Nothing external is requested until a
 * choice is saved (the fetch gate in platform.ts), then the app reloads so no
 * request built for the old backend survives.
 */
export function BackendSetup() {
  // A fresh form each time the window opens, starting from the backend in use
  const reopen = useSyncExternalStore(reopenStore.subscribe, reopenStore.get, () => false);
  return <BackendSetupDialog key={reopen ? "change" : "first"} />;
}

function BackendSetupDialog() {
  const { t } = useTranslation();
  const choice = useSyncExternalStore(backendChoiceStore.subscribe, backendChoiceStore.getSnapshot, () => "public" as const);
  const [option, setOption] = useState<SetupOption>(() => {
    const saved = backendChoiceStore.getSnapshot();
    // First run: Tor (built-in, to the mempool.space onion) is preselected; the user can pick another route
    return saved === "custom" && isElectrumUrl(customApiStore.getSnapshot() ?? "") ? "electrum" : (saved ?? "tor");
  });
  const [url, setUrl] = useState(() => {
    const api = customApiStore.getSnapshot() ?? "";
    return backendChoiceStore.getSnapshot() === "custom" && !isElectrumUrl(api) ? api : "";
  });
  const [electrumUrl, setElectrumUrl] = useState(() => {
    const api = customApiStore.getSnapshot() ?? "";
    return isElectrumUrl(api) ? api : "";
  });
  const [onionUrl, setOnionUrl] = useState(ONION_API);
  const [builtin, setBuiltin] = useState(() => {
    const p = proxyStore.getSnapshot();
    return p === null || p === BUILTIN_TOR_PROXY;
  });
  const [proxy, setProxy] = useState(() => {
    const p = proxyStore.getSnapshot();
    return p && p !== BUILTIN_TOR_PROXY ? p : DEFAULT_PROXY;
  });
  const [accepted, setAccepted] = useState(false);
  const [test, setTest] = useState<Test>(() => {
    const change = tlsChange;
    tlsChange = null;
    return change ? { state: "tofu", ...change } : { state: "idle" };
  });
  const titleId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const sheet = useRef<(() => void) | null>(null);
  const reopen = useSyncExternalStore(reopenStore.subscribe, reopenStore.get, () => false);
  // Testing a Tor backend writes the proxy: Cancel puts the saved one back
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
  useEffect(() => {
    if (test.state === "tofu") tofuRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [test.state]);
  if (!open) return null;

  const pick = (o: SetupOption) => {
    setOption(o);
    setTest({ state: "idle" });
  };

  const electrumOnion = /\.onion:\d+$/.test(normalizeElectrumUrl(electrumUrl) ?? "");

  async function testElectrum(): Promise<void> {
    const server = normalizeElectrumUrl(electrumUrl);
    if (!server) {
      setTest({ state: "error", message: t("native.setup.electrumInvalid", { defaultValue: "Enter an Electrum server as ssl://host:50002 or tcp://host:50001" }) });
      return;
    }
    let p: string | null = null;
    if (electrumOnion) {
      p = normalizeSocksProxy(proxy);
      if (!p) {
        setTest({ state: "error", message: t("native.setup.invalidProxy", { defaultValue: "Enter a SOCKS5 proxy such as socks5h://127.0.0.1:9050" }) });
        return;
      }
    }
    setTest({ state: "checking" });
    const backend = createElectrumBackend(nativeTransport(server, p));
    try {
      const height = await backend.tipHeight();
      const chain = chainFromGenesis((await backend.chain()).genesis);
      const net = chain && isSupportedChain(chain) ? NETWORK_CONFIG[chain].label : t("native.setup.unknownNetwork", { defaultValue: "unknown network" });
      setTest({
        state: "ok",
        label: t("native.setup.connected", { network: net, height: height.toLocaleString(), defaultValue: "Connected: {{network}}, block {{height}}" }),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const tls = parseTlsError(detail);
      if (tls) setTest({ state: "tofu", ...tls, server });
      else setTest({ state: "error", message: t("native.setup.failed", { detail, defaultValue: "Connection failed: {{detail}}" }) });
    }
  }

  function trustCertificate(tofu: Tofu): void {
    setElectrumPin(tofu.server, tofu.fingerprint);
    void testElectrum();
  }

  async function runTest(): Promise<void> {
    if (option === "electrum") return testElectrum();
    const api = normalizeApiUrl(option === "tor" ? onionUrl : url);
    if (!api) {
      setTest({ state: "error", message: t("native.setup.invalidUrl", { defaultValue: "Enter a full http:// or https:// API address, e.g. http://umbrel.local:3006/api" }) });
      return;
    }
    if (option === "tor" && builtin) {
      proxyStore.set(BUILTIN_TOR_PROXY);
      setTest({ state: "checking", tor: 0 });
      const err = await waitForTor((tor) => setTest({ state: "checking", tor }));
      if (err) {
        setTest({ state: "error", message: err === "timeout" ? t("native.tor.timeout", { defaultValue: "Tor is taking too long to connect. Check the internet connection, then test again." }) : t("native.tor.failed", { detail: err, defaultValue: "Tor could not connect. Check the internet connection, then test again. Details: {{detail}}" }) });
        return;
      }
    } else if (option === "tor") {
      const p = normalizeSocksProxy(proxy);
      if (!p || p === BUILTIN_TOR_PROXY) {
        setTest({ state: "error", message: t("native.setup.invalidProxy", { defaultValue: "Enter a SOCKS5 proxy such as socks5h://127.0.0.1:9050" }) });
        return;
      }
      proxyStore.set(p);
    } else {
      proxyStore.remove();
    }
    allowSetupOrigin(api);
    setTest({ state: "checking" });
    try {
      const res = await fetch(`${api}/blocks/tip/height`, { signal: abortSignalTimeout(option === "tor" ? 60_000 : 15_000) });
      const height = parseInt(await res.text(), 10);
      if (!res.ok || !(height > 0)) throw new Error(`HTTP ${res.status}`);
      const chain = await detectBackendChain(api, { refresh: true });
      const net = chain && isSupportedChain(chain) ? NETWORK_CONFIG[chain].label : t("native.setup.unknownNetwork", { defaultValue: "unknown network" });
      setTest({
        state: "ok",
        label: t("native.setup.connected", { network: net, height: height.toLocaleString(), defaultValue: "Connected: {{network}}, block {{height}}" }),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      setTest({
        state: "error",
        message:
          option === "tor" && !builtin && isAndroid()
            ? t("native.setup.orbotDown", { defaultValue: "No answer through Orbot. Check that Orbot is installed and started, then test again." })
            : t("native.setup.failed", { detail, defaultValue: "Connection failed: {{detail}}" }),
      });
    }
  }

  async function save(): Promise<void> {
    // Built-in Tor runs only while it is the chosen route
    if (option !== "tor" || !builtin) await torStop().catch(() => {});
    if (option === "electrum") {
      const server = normalizeElectrumUrl(electrumUrl);
      if (!server) return;
      const p = electrumOnion ? normalizeSocksProxy(proxy) : null;
      if (p) proxyStore.set(p);
      else proxyStore.remove();
      customApiStore.set(server);
      backendChoiceStore.set("custom");
      window.location.reload();
      return;
    }
    if (option === "public") {
      customApiStore.remove();
      proxyStore.remove();
    } else {
      const api = normalizeApiUrl(option === "tor" ? onionUrl : url);
      if (!api) return;
      // mempool.space's own onion: no custom URL, so every network uses its onion path
      if (option === "tor" && api === normalizeApiUrl(ONION_API)) customApiStore.remove();
      else customApiStore.set(api);
    }
    backendChoiceStore.set(option);
    window.location.reload();
  }

  const canSave = option === "public" ? accepted : test.state === "ok";
  const options: { id: SetupOption; icon: typeof Server; title: string; desc: string }[] = [
    {
      id: "custom",
      icon: Server,
      title: t("native.setup.customTitle", { defaultValue: "My own node (recommended)" }),
      desc: t("native.setup.customDesc", { defaultValue: "A mempool instance on your node (Umbrel, Start9, a home server). Lookups go only to your node." }),
    },
    {
      id: "electrum",
      icon: Network,
      title: t("native.setup.electrumTitle", { defaultValue: "Electrum server" }),
      desc: t("native.setup.electrumDesc", { defaultValue: "Your node's electrs or Fulcrum, when it has no mempool instance. Lookups go only to that server." }),
    },
    {
      id: "tor",
      icon: Shield,
      title: t("native.setup.torTitle", { defaultValue: "Through Tor" }),
      desc: t("native.setup.torDescBuiltin", {
        defaultValue: "Tor is built in. Lookups go to the mempool.space onion service, which cannot see your IP address.",
      }),
    },
    {
      id: "public",
      icon: Globe,
      title: t("native.setup.publicTitle", { defaultValue: "Public mempool.space" }),
      desc: t("native.setup.publicDesc", { defaultValue: "Works without setup, at a privacy cost." }),
    },
  ];
  const inputClass =
    "w-full bg-surface-inset border border-card-border rounded-lg px-3 py-2.5 text-sm text-foreground font-mono placeholder:text-muted/70 focus-visible:border-bitcoin/50";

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
                <h2 id={titleId} className="flex-1 text-lg font-semibold text-foreground">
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
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 sm:px-6 pb-5 space-y-5"
          // Enter (or the keyboard's Go key) in an address field tests it
          onKeyDown={(e) => {
            if (e.key === "Enter" && e.target instanceof HTMLInputElement && e.target.type === "text" && test.state !== "checking") void runTest();
          }}
        >
        {/* Scrolls with the options: on a phone the fixed header stays one line or two */}
        {!changing && (
          <p className="text-sm text-muted leading-relaxed">
            {t("native.setup.intro", {
              defaultValue:
                "Analysis runs on this device, but addresses and transactions are looked up on a mempool backend. That backend can see what is looked up. Nothing is requested until a backend is chosen; it can be changed later in Settings.",
            })}
          </p>
        )}
        <div role="radiogroup" aria-labelledby={titleId} className="space-y-2">
          {options.map(({ id, icon: Icon, title, desc }) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={option === id}
              onClick={() => pick(id)}
              className={`w-full flex items-start gap-3 text-left rounded-xl border p-3 transition-colors cursor-pointer ${
                option === id ? "border-bitcoin/60 bg-bitcoin/10" : "border-card-border hover:bg-surface-inset"
              }`}
            >
              <Icon size={18} className={`shrink-0 mt-0.5 ${option === id ? "text-bitcoin" : "text-muted"}`} aria-hidden="true" />
              <span className="space-y-0.5">
                <span className="block text-sm font-medium text-foreground">{title}</span>
                <span className="block text-xs text-muted leading-relaxed">{desc}</span>
              </span>
            </button>
          ))}
        </div>

        {option === "custom" && (
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-foreground">{t("native.setup.urlLabel", { defaultValue: "Mempool API URL" })}</span>
            <input
              type="text"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                setTest({ state: "idle" });
              }}
              placeholder="http://umbrel.local:3006/api"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              inputMode="url"
              enterKeyHint="go"
              className={inputClass}
            />
            <span className="block text-xs text-muted">
              {t("native.setup.urlHint", {
                defaultValue: "Umbrel: http://umbrel.local:3006/api. Away from home, use the node's Tailscale address, or its onion address with Tor.",
              })}
            </span>
          </label>
        )}

        {option === "electrum" && (
          <div className="space-y-3">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-foreground">{t("native.setup.electrumLabel", { defaultValue: "Electrum server" })}</span>
              <input
                type="text"
                value={electrumUrl}
                onChange={(e) => {
                  setElectrumUrl(e.target.value);
                  setTest({ state: "idle" });
                }}
                placeholder="ssl://umbrel.local:50002"
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                inputMode="url"
                enterKeyHint="go"
                className={inputClass}
              />
              <span className="block text-xs text-muted">
                {t("native.setup.electrumHint", {
                  defaultValue:
                    "ssl://host:50002 (encrypted) or tcp://host:50001 (only on your own network). An .onion address goes through the Tor proxy below. Electrum has no fiat prices, address autocomplete or pre-broadcast check, so those are not available.",
                })}
              </span>
            </label>
            {electrumOnion && (
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-foreground">{t("native.setup.proxyLabel", { defaultValue: "Tor SOCKS5 proxy" })}</span>
                <input
                  type="text"
                  value={proxy}
                  onChange={(e) => {
                    setProxy(e.target.value);
                    setTest({ state: "idle" });
                  }}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  inputMode="url"
                  enterKeyHint="go"
                  className={inputClass}
                />
              </label>
            )}
          </div>
        )}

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

        {option === "tor" && (
          <div className="space-y-3">
            <div role="radiogroup" aria-label={t("native.tor.mode", { defaultValue: "Tor connection" })} className="grid grid-cols-2 gap-2">
              {[
                { on: true, label: t("native.tor.builtin", { defaultValue: "Built-in Tor" }) },
                { on: false, label: isAndroid() ? t("native.tor.externalOrbot", { defaultValue: "External Tor (Orbot)" }) : t("native.tor.external", { defaultValue: "External Tor" }) },
              ].map((m) => (
                <button
                  key={String(m.on)}
                  type="button"
                  role="radio"
                  aria-checked={builtin === m.on}
                  onClick={() => {
                    setBuiltin(m.on);
                    setTest({ state: "idle" });
                  }}
                  className={`min-h-[44px] rounded-lg border px-2 text-xs font-medium cursor-pointer ${builtin === m.on ? "border-bitcoin/60 bg-bitcoin/10 text-foreground" : "border-card-border text-muted hover:bg-surface-inset"}`}
                >
                  {m.label}
                </button>
              ))}
            </div>
            {builtin && (
              <p className="text-xs text-muted leading-relaxed">
                {t("native.tor.builtinDesc", {
                  defaultValue: "Tor runs inside the app: nothing else to install. The first connection takes up to a minute. Every request goes through Tor; while Tor is connecting, requests wait and fail rather than go out directly.",
                })}
              </p>
            )}
            <p className="text-xs text-muted leading-relaxed border-l-2 border-severity-medium/60 pl-2">
              {t("native.tor.correlation", {
                defaultValue:
                  "Tor hides your IP address, not your lookups: mempool.space still sees every address and transaction you check and can link the lookups of one session to each other. Only your own node keeps them private.",
              })}
            </p>
            {!builtin && isAndroid() && <OrbotGuide />}
            {!builtin && (
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-foreground">{t("native.setup.proxyLabel", { defaultValue: "Tor SOCKS5 proxy" })}</span>
              <input
                type="text"
                value={proxy}
                onChange={(e) => {
                  setProxy(e.target.value);
                  setTest({ state: "idle" });
                }}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                inputMode="url"
                enterKeyHint="go"
                className={inputClass}
              />
              {!isAndroid() && (
                <span className="block text-xs text-muted">
                  {t("native.setup.proxyHint", { defaultValue: "Tor service: port 9050. Tor Browser running: port 9150. Android: Orbot." })}
                </span>
              )}
            </label>
            )}
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-foreground">{t("native.setup.onionLabel", { defaultValue: "Onion API URL" })}</span>
              <input
                type="text"
                value={onionUrl}
                onChange={(e) => {
                  setOnionUrl(e.target.value);
                  setTest({ state: "idle" });
                }}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                inputMode="url"
                enterKeyHint="go"
                className={inputClass}
              />
              <span className="block text-xs text-muted">
                {t("native.setup.onionHint", { defaultValue: "Prefilled with the mempool.space onion service. Your own node's onion address works too, also away from home." })}
              </span>
            </label>
          </div>
        )}

        {option === "public" && (
          <div className="rounded-xl border border-severity-medium/40 bg-severity-medium/10 p-3 space-y-3">
            <div className="flex items-start gap-2 text-sm text-foreground">
              <AlertTriangle size={16} className="shrink-0 mt-0.5 text-severity-medium" aria-hidden="true" />
              <p className="leading-relaxed">
                {t("native.setup.publicRisk", {
                  defaultValue:
                    "mempool.space receives your IP address together with every address and transaction looked up, and can link them into a profile of your wallet. Your own node or Tor avoids this.",
                })}
              </p>
            </div>
            <label className="flex items-center gap-3 min-h-[48px] text-sm text-foreground cursor-pointer">
              <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} className="size-5 shrink-0 accent-bitcoin" />
              <span>{t("native.setup.publicAccept", { defaultValue: "I understand, use mempool.space anyway" })}</span>
            </label>
          </div>
        )}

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
          {option !== "public" && (
            <button
              type="button"
              onClick={() => void runTest()}
              disabled={test.state === "checking"}
              className="flex-1 inline-flex items-center justify-center gap-2 text-sm font-medium rounded-lg px-4 min-h-[44px] border border-hairline-strong bg-surface-1 shadow-(--shadow-sm) hover:border-bitcoin/40 text-foreground disabled:opacity-40 transition-colors cursor-pointer"
            >
              {test.state === "checking" && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
              {test.state === "checking" && test.tor !== undefined
                ? t("native.tor.connecting", { progress: test.tor, defaultValue: "Connecting to Tor: {{progress}}%" })
                : t("native.setup.test", { defaultValue: "Test connection" })}
            </button>
          )}
          <button
            type="button"
            onClick={() => void save()}
            disabled={!canSave}
            className="flex-1 text-sm font-semibold rounded-lg px-4 min-h-[44px] bg-bitcoin hover:bg-bitcoin/90 text-black disabled:opacity-40 disabled:hover:bg-bitcoin disabled:cursor-not-allowed transition-colors cursor-pointer"
          >
            {changing ? t("native.setup.saveChange", { defaultValue: "Save" }) : t("native.setup.save", { defaultValue: "Save and continue" })}
          </button>
        </div>
        {!canSave && (
          <p className="text-center text-xs text-muted">
            {option === "public"
              ? t("native.setup.saveNeedsAccept", { defaultValue: "Tick the box above to continue." })
              : t("native.setup.saveNeedsTest", { defaultValue: "Test the connection to continue." })}
          </p>
        )}
        </div>
      </SheetPanel>
    </div>
  );
}

/**
 * Settings entry in native builds, replacing the web custom-URL panel: its
 * "Reset to default" would silently switch to mempool.space.
 */
export function NativeBackendSettings() {
  const { t } = useTranslation();
  const choice = useSyncExternalStore(backendChoiceStore.subscribe, backendChoiceStore.getSnapshot, () => null);
  const api = useSyncExternalStore(customApiStore.subscribe, customApiStore.getSnapshot, () => null);
  const proxy = useSyncExternalStore(proxyStore.subscribe, proxyStore.getSnapshot, () => null);
  const electrum = choice === "custom" && isElectrumUrl(api ?? "");
  const label = electrum
    ? t("native.setup.electrumTitle", { defaultValue: "Electrum server" })
    : choice === "custom"
      ? t("native.setup.customTitle", { defaultValue: "My own node (recommended)" })
      : choice === "tor"
        ? t("native.setup.torTitle", { defaultValue: "Through Tor" })
        : t("native.setup.publicTitle", { defaultValue: "Public mempool.space" });
  const via = proxy === BUILTIN_TOR_PROXY ? t("native.tor.builtin", { defaultValue: "Built-in Tor" }) : proxy;
  const detail =
    choice === "tor" || electrum ? (api ?? "mempool.space onion") + (via ? ` via ${via}` : "") : choice === "custom" ? api : null;
  const Icon = electrum ? Network : choice === "custom" ? Server : choice === "tor" ? Shield : Globe;
  return (
    <button
      type="button"
      onClick={reopenBackendSetup}
      className="w-full flex items-center gap-3 rounded-xl border border-card-border bg-surface-inset/60 px-4 py-3 min-h-[56px] text-left hover:border-bitcoin/40 transition-colors cursor-pointer"
    >
      <Icon size={18} className={`shrink-0 ${choice === "public" ? "text-severity-medium" : "text-severity-good"}`} aria-hidden="true" />
      <span className="flex-1 min-w-0">
        <span className="block text-[11px] font-medium uppercase tracking-wider text-muted">{t("native.settings.backend", { defaultValue: "Backend" })}</span>
        <span className="block text-sm text-foreground">{label}</span>
        {detail && <span className="block text-xs text-muted font-mono truncate">{detail}</span>}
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

/** Built-in Tor status while it is the chosen route (polled until connected); null otherwise. */
export function useTorStatus(): TorStatus | null {
  const proxy = useSyncExternalStore(proxyStore.subscribe, proxyStore.getSnapshot, () => null);
  const [status, setStatus] = useState<TorStatus | null>(null);
  const on = proxy === BUILTIN_TOR_PROXY;
  useEffect(() => {
    if (!on) return;
    let stop = false;
    const tick = async () => {
      const s = await torStatus().catch(() => null);
      if (stop) return;
      setStatus(s);
      if (s?.ready) return;
      // A failed bootstrap (offline at launch) is retried every 10 s
      if (s?.error) void torStart().catch(() => {});
      setTimeout(() => void tick(), s?.error ? 10_000 : 1000);
    };
    void tick();
    return () => {
      stop = true;
    };
  }, [on]);
  return on ? status : null;
}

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

/** Android: Tor comes from Orbot until built-in Tor ships (roadmap 6.5b). */
function OrbotGuide() {
  const { t } = useTranslation();
  return (
    <div className="rounded-lg border border-card-border bg-surface-inset p-3 space-y-2 text-xs text-muted">
      <p className="font-medium text-foreground">{t("native.setup.orbotTitle", { defaultValue: "Tor on Android: Orbot" })}</p>
      <ol className="list-decimal pl-4 space-y-1">
        <li>{t("native.setup.orbotStep1", { defaultValue: "Install Orbot from one of the official sources below." })}</li>
        <li>{t("native.setup.orbotStep2", { defaultValue: "Open Orbot and press Start. Its VPN mode is not needed: this app uses Orbot's SOCKS proxy." })}</li>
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
