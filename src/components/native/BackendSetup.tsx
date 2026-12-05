"use client";

import { useId, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Check, Globe, Loader2, Server, Shield, X } from "lucide-react";
import { createLocalStorageStore } from "@/hooks/createLocalStorageStore";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { normalizeApiUrl } from "@/lib/api/normalize-api-url";
import { abortSignalTimeout } from "@/lib/abort-signal";
import { detectBackendChain, isSupportedChain } from "@/lib/api/backend-network";
import { NETWORK_CONFIG } from "@/lib/bitcoin/networks";
import {
  BACKEND_CHOICE_KEY,
  SOCKS_PROXY_KEY,
  allowSetupOrigin,
  installNativeFetch,
  normalizeSocksProxy,
  parseBackendChoice,
  type BackendChoice,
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
export const customApiStore = createLocalStorageStore<string | null>(CUSTOM_API_KEY, null, normalizeApiUrl, (v) => v ?? "");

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

type Test = { state: "idle" } | { state: "checking" } | { state: "ok"; label: string } | { state: "error"; message: string };

/**
 * First-run window of the native apps. Nothing external is requested until a
 * choice is saved (the fetch gate in platform.ts), then the app reloads so no
 * request built for the old backend survives.
 */
export function BackendSetup() {
  const { t } = useTranslation();
  const choice = useSyncExternalStore(backendChoiceStore.subscribe, backendChoiceStore.getSnapshot, () => "public" as const);
  const [option, setOption] = useState<BackendChoice>("custom");
  const [url, setUrl] = useState("");
  const [onionUrl, setOnionUrl] = useState(ONION_API);
  const [proxy, setProxy] = useState(DEFAULT_PROXY);
  const [accepted, setAccepted] = useState(false);
  const [test, setTest] = useState<Test>({ state: "idle" });
  const titleId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const reopen = useSyncExternalStore(reopenStore.subscribe, reopenStore.get, () => false);
  // Testing a Tor backend writes the proxy: Cancel puts the saved one back
  const [savedProxy] = useState(() => proxyStore.getSnapshot());
  const open = choice === null || reopen;
  const cancel = () => {
    if (savedProxy) proxyStore.set(savedProxy);
    else proxyStore.remove();
    setTest({ state: "idle" });
    setReopened(false);
  };
  useFocusTrap(ref, open);
  if (!open) return null;

  const pick = (o: BackendChoice) => {
    setOption(o);
    setTest({ state: "idle" });
  };

  async function runTest(): Promise<void> {
    const api = normalizeApiUrl(option === "tor" ? onionUrl : url);
    if (!api) {
      setTest({ state: "error", message: t("native.setup.invalidUrl", { defaultValue: "Enter a full http:// or https:// API address, e.g. http://umbrel.local:3006/api" }) });
      return;
    }
    if (option === "tor") {
      const p = normalizeSocksProxy(proxy);
      if (!p) {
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
          option === "tor" && isAndroid()
            ? t("native.setup.orbotDown", { defaultValue: "No answer through Orbot. Check that Orbot is installed and started, then test again." })
            : t("native.setup.failed", { detail, defaultValue: "Connection failed: {{detail}}" }),
      });
    }
  }

  function save(): void {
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
  const options: { id: BackendChoice; icon: typeof Server; title: string; desc: string }[] = [
    {
      id: "custom",
      icon: Server,
      title: t("native.setup.customTitle", { defaultValue: "My own node (recommended)" }),
      desc: t("native.setup.customDesc", { defaultValue: "A mempool instance on your node (Umbrel, Start9, a home server). Lookups never leave your network." }),
    },
    {
      id: "tor",
      icon: Shield,
      title: t("native.setup.torTitle", { defaultValue: "Through Tor" }),
      desc: t("native.setup.torDesc", { defaultValue: "Requests go through a local Tor proxy to an onion service, so the backend cannot see your IP address." }),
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
    <div className="fixed inset-0 z-[300] flex items-center justify-center bg-background/90 backdrop-blur-sm p-4 overflow-y-auto native-safe-pad">
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="glass rounded-2xl border border-card-border max-w-lg w-full p-6 space-y-5 shadow-lg my-auto"
      >
        <div className="space-y-1.5 relative">
          {choice !== null && (
            <button
              type="button"
              onClick={cancel}
              aria-label={t("common.cancel", { defaultValue: "Cancel" })}
              className="absolute -top-1 -right-1 p-1.5 rounded-md text-muted hover:text-foreground hover:bg-surface-inset"
            >
              <X size={16} aria-hidden="true" />
            </button>
          )}
          <h2 id={titleId} className="text-lg font-semibold text-foreground">
            {t("native.setup.title", { defaultValue: "Choose where blockchain data comes from" })}
          </h2>
          <p className="text-sm text-muted leading-relaxed">
            {t("native.setup.intro", {
              defaultValue:
                "Analysis runs on this device, but addresses and transactions are looked up on a mempool backend. That backend can see what is looked up. Nothing is requested until a backend is chosen; it can be changed later in Settings.",
            })}
          </p>
        </div>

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
              className={inputClass}
            />
          </label>
        )}

        {option === "tor" && (
          <div className="space-y-3">
            {isAndroid() && <OrbotGuide />}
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
                className={inputClass}
              />
              {!isAndroid() && (
                <span className="block text-xs text-muted">
                  {t("native.setup.proxyHint", { defaultValue: "Tor service: port 9050. Tor Browser running: port 9150. Android: Orbot." })}
                </span>
              )}
            </label>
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
                className={inputClass}
              />
              <span className="block text-xs text-muted">
                {t("native.setup.onionHint", { defaultValue: "Prefilled with the mempool.space onion service; an own node's onion address works too." })}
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
                    "mempool.space receives your IP address together with every address and transaction looked up, and can link them into a profile of your wallet. An own node or Tor avoids this.",
                })}
              </p>
            </div>
            <label className="flex items-start gap-2 text-sm text-foreground cursor-pointer">
              <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} className="mt-1 accent-bitcoin" />
              <span>{t("native.setup.publicAccept", { defaultValue: "I understand, use mempool.space anyway" })}</span>
            </label>
          </div>
        )}

        {test.state === "ok" && (
          <p role="status" className="flex items-center gap-1.5 text-xs text-severity-good">
            <Check size={14} aria-hidden="true" />
            {test.label}
          </p>
        )}
        {test.state === "error" && (
          <p role="alert" className="flex items-start gap-1.5 text-xs text-severity-high">
            <X size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
            <span className="break-all">{test.message}</span>
          </p>
        )}

        <div className="flex gap-2">
          {option !== "public" && (
            <button
              type="button"
              onClick={() => void runTest()}
              disabled={test.state === "checking"}
              className="flex-1 inline-flex items-center justify-center gap-2 text-sm font-medium rounded-lg px-4 py-3 border border-card-border bg-surface-inset hover:border-bitcoin/40 text-foreground disabled:opacity-40 transition-colors cursor-pointer"
            >
              {test.state === "checking" && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
              {t("native.setup.test", { defaultValue: "Test connection" })}
            </button>
          )}
          <button
            type="button"
            onClick={save}
            disabled={!canSave}
            className="flex-1 text-sm font-medium rounded-lg px-4 py-3 bg-bitcoin/15 hover:bg-bitcoin/25 text-bitcoin disabled:opacity-30 disabled:cursor-not-allowed transition-colors cursor-pointer"
          >
            {t("native.setup.save", { defaultValue: "Save and continue" })}
          </button>
        </div>
      </div>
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
  const label =
    choice === "custom"
      ? t("native.setup.customTitle", { defaultValue: "My own node (recommended)" })
      : choice === "tor"
        ? t("native.setup.torTitle", { defaultValue: "Through Tor" })
        : t("native.setup.publicTitle", { defaultValue: "Public mempool.space" });
  return (
    <div className="border-t border-card-border pt-3 space-y-2">
      <span className="text-xs font-medium text-foreground uppercase tracking-wider">
        {t("native.settings.backend", { defaultValue: "Backend" })}
      </span>
      <p className={`text-sm ${choice === "public" ? "text-severity-medium" : "text-foreground"}`}>{label}</p>
      {choice !== "public" && api && <p className="text-xs text-muted font-mono break-all">{api}</p>}
      {choice === "tor" && proxy && <p className="text-xs text-muted font-mono">{proxy}</p>}
      <button
        type="button"
        onClick={reopenBackendSetup}
        className="text-xs font-medium rounded-lg px-3 py-2 bg-bitcoin/10 text-bitcoin hover:bg-bitcoin/20 transition-colors cursor-pointer"
      >
        {t("native.settings.change", { defaultValue: "Change backend" })}
      </button>
    </div>
  );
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
  { key: "native.setup.orbotFdroid", label: "F-Droid (Guardian Project repository)", url: "https://guardianproject.info/fdroid/" },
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
      <ul className="flex flex-wrap gap-x-3 gap-y-1">
        {ORBOT_LINKS.map((l) => (
          <li key={l.url}>
            <a href={l.url} target="_blank" rel="noopener noreferrer" className="text-bitcoin underline underline-offset-2">
              {t(l.key, { defaultValue: l.label })}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}
