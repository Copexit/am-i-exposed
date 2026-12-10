"use client";

import { useEffect, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, RefreshCw, X } from "lucide-react";
import tauriConf from "../../../src-tauri/tauri.conf.json";
import { createLocalStorageStore } from "@/hooks/createLocalStorageStore";
import { androidInstaller, detectOs, type DownloadProgress, downloadAndroidUpdate, installAndroidUpdate, installDesktopUpdate, nativeBundleType, openExternal } from "@/lib/platform";
import {
  LATEST_JSON_URL,
  hashFromSums,
  isNewer,
  isStoreInstaller,
  parseLatestJson,
  releasePage,
  scanActivity,
  startUpdateChecks,
  updateRoute,
  type LatestRelease,
  type ScanActivity,
  type UpdateRoute,
} from "@/lib/updates";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

/** Inert until the real updater public key replaces the placeholder in tauri.conf.json. */
export const UPDATES_ENABLED = IS_NATIVE && !tauriConf.plugins.updater.pubkey.startsWith("TODO");

/** null: not asked yet (no request is ever made until the user says yes). */
const optInStore = createLocalStorageStore<"on" | "off" | null>(
  "ami-update-check",
  null,
  (raw) => (raw === "on" || raw === "off" ? raw : null),
  (v) => v ?? "",
);

/** Version whose banner was dismissed: the banner shows once per version. */
const dismissedStore = createLocalStorageStore<string>("ami-update-dismissed", "", (raw) => raw, (v) => v);

interface UpdateState {
  latest: LatestRelease | null;
  route: UpdateRoute;
  bundle: string | null;
  /** Installed by a store: the store updates the app, the in-app check is hidden */
  hidden: boolean;
  phase: "idle" | "working" | "permission" | "error";
  progress: DownloadProgress | null;
}

let state: UpdateState = { latest: null, route: "none", bundle: null, hidden: false, phase: "idle", progress: null };
const listeners = new Set<() => void>();
const update = (patch: Partial<UpdateState>) => {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
};
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const IDLE: ScanActivity = { busy: false, scanned: false };

let envPromise: Promise<[string | null, string | null]> | null = null;
/** Bundle type (desktop) and installer package (Android), read once; no network. */
const installEnv = () => (envPromise ??= Promise.all([nativeBundleType(), androidInstaller()]));

const timeout = () => AbortSignal.timeout(30_000);

/** One check: latest.json through window.fetch, i.e. the native path and the configured proxy. True when GitHub answered. */
async function checkNow(): Promise<boolean> {
  const [bundle, installer] = await installEnv();
  if (isStoreInstaller(installer)) {
    update({ hidden: true });
    return true;
  }
  try {
    const res = await fetch(LATEST_JSON_URL, { signal: timeout() });
    if (!res.ok) return false;
    const latest = parseLatestJson(await res.json());
    if (!latest || !isNewer(latest.version, process.env.NEXT_PUBLIC_APP_VERSION ?? "")) {
      update({ latest: null });
      return true;
    }
    const route = updateRoute(detectOs(navigator.userAgent), bundle, installer, latest);
    update({ latest: route === "none" ? null : latest, route, bundle });
    return true;
  } catch {
    /* offline or proxy down: the next resume tries again */
    return false;
  }
}

/**
 * Checks once the opt-in setting has loaded as "on" (startup), on return to the
 * foreground at most every 6 h, and every 24 h while open (startUpdateChecks).
 */
export function useUpdateChecker(): void {
  const optIn = useSyncExternalStore(optInStore.subscribe, optInStore.getSnapshot, () => null);
  useEffect(() => {
    if (!UPDATES_ENABLED) return;
    void installEnv().then(([, installer]) => update({ hidden: isStoreInstaller(installer) }));
  }, []);
  useEffect(() => {
    if (!UPDATES_ENABLED || optIn !== "on") {
      update({ latest: null });
      return;
    }
    return startUpdateChecks(checkNow);
  }, [optIn]);
}

/** The newer release to offer; null when none, opted out, or while a scan or wallet audit runs. */
export function useUpdateOffer(): LatestRelease | null {
  const s = useSyncExternalStore(subscribe, () => state, () => state);
  const activity = useSyncExternalStore(scanActivity.subscribe, scanActivity.get, () => IDLE);
  const optIn = useSyncExternalStore(optInStore.subscribe, optInStore.getSnapshot, () => null);
  return UPDATES_ENABLED && optIn === "on" && !s.hidden && !activity.busy ? s.latest : null;
}

/** SHA-256 from the release's SHA256SUMS, which must agree with latest.json, then the Kotlin download. */
async function downloadApk(latest: LatestRelease): Promise<void> {
  const apk = latest.android;
  if (!apk) throw new Error("No APK in the release");
  const res = await fetch(new URL("SHA256SUMS", apk.url).href, { signal: timeout() });
  if (!res.ok) throw new Error(`SHA256SUMS: HTTP ${res.status}`);
  const sha = hashFromSums(await res.text(), decodeURIComponent(apk.url.slice(apk.url.lastIndexOf("/") + 1)));
  if (!sha || sha !== apk.sha256) throw new Error("SHA256SUMS does not match latest.json");
  await downloadAndroidUpdate(apk.url, sha, (progress) => update({ progress }));
}

async function applyUpdate(): Promise<void> {
  const { latest, route, phase } = state;
  if (!latest) return;
  if (route === "download") return openExternal(releasePage(latest.version));
  update({ phase: "working", progress: null });
  try {
    if (route === "updater") {
      // Returns only if the release disappeared in between; otherwise the app relaunches
      await installDesktopUpdate((progress) => update({ progress }));
      update({ phase: "idle" });
      return;
    }
    // Back from the "install unknown apps" screen: the APK is usually still in the cache
    let result: "started" | "permission" | null = null;
    if (phase === "permission") result = await installAndroidUpdate().catch(() => null);
    if (!result) {
      await downloadApk(latest);
      result = await installAndroidUpdate();
    }
    update({ phase: result === "permission" ? "permission" : "idle" });
  } catch {
    update({ phase: "error" });
  }
}

/** Calm inline question after the first successful scan; never shown during a scan. */
export function UpdatePrompt() {
  const { t } = useTranslation();
  const optIn = useSyncExternalStore(optInStore.subscribe, optInStore.getSnapshot, () => "off" as const);
  const s = useSyncExternalStore(subscribe, () => state, () => state);
  const activity = useSyncExternalStore(scanActivity.subscribe, scanActivity.get, () => IDLE);
  if (!UPDATES_ENABLED || optIn !== null || s.hidden || !activity.scanned || activity.busy) return null;
  return (
    <div className="shrink-0 flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 border-b border-hairline bg-surface-1/60 text-[13px]">
      <RefreshCw size={15} className="shrink-0 text-bitcoin" aria-hidden="true" />
      <p className="flex-1 min-w-[12rem] text-muted">
        <span className="font-medium text-foreground">{t("native.updates.askTitle", { defaultValue: "Check for new versions?" })}</span>{" "}
        {t("native.updates.askBody", {
          defaultValue: "At start-up and at most every 6 hours, am-i.exposed can ask GitHub for the latest version number, through the proxy when one is set. Nothing else is sent. Settings can change this later.",
        })}
      </p>
      <div className="flex gap-2">
        <button type="button" onClick={() => optInStore.set("on")} className="rounded-md px-3 min-h-[44px] sm:min-h-[32px] font-medium bg-bitcoin/10 text-bitcoin border border-bitcoin/30 hover:bg-bitcoin/15">
          {t("native.updates.askYes", { defaultValue: "Check for updates" })}
        </button>
        <button type="button" onClick={() => optInStore.set("off")} className="rounded-md px-3 min-h-[44px] sm:min-h-[32px] text-muted hover:text-foreground hover:bg-surface-inset">
          {t("native.updates.askNo", { defaultValue: "No thanks" })}
        </button>
      </div>
    </div>
  );
}

type T = ReturnType<typeof useTranslation>["t"];

/** The update button's label, the same in Settings and the banner. */
function updateLabel(t: T, s: UpdateState, version: string): string {
  return s.phase === "working"
    ? t("native.updates.working", { defaultValue: "Downloading..." })
    : s.route === "download"
      ? s.bundle === "deb"
        ? t("native.updates.downloadDeb", { defaultValue: "Download .deb" })
        : t("native.updates.openRelease", { defaultValue: "Open the release page" })
      : s.phase === "permission"
        ? t("native.updates.install", { defaultValue: "Install" })
        : t("native.updates.button", { version, defaultValue: "Update to {{version}}" });
}

/**
 * Visible notice of an offered update (the phone has no status bar, only the Settings dot):
 * its button does what the Settings entry does; dismissed, it stays hidden until the next version.
 */
export function UpdateBanner() {
  const { t } = useTranslation();
  const s = useSyncExternalStore(subscribe, () => state, () => state);
  const offer = useUpdateOffer();
  const dismissed = useSyncExternalStore(dismissedStore.subscribe, dismissedStore.getSnapshot, () => "");
  if (!offer || dismissed === offer.version) return null;
  const version = offer.version;
  return (
    <div role="status" data-testid="update-banner" className="shrink-0 flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 border-b border-hairline bg-surface-1/60 text-[13px]">
      <UpdateDot className="shrink-0" />
      <div className="flex-1 min-w-[12rem] space-y-1">
        <p className="font-medium text-foreground">{t("native.updates.available", { version, defaultValue: "Version {{version}} is available" })}</p>
        {s.route === "android" && (
          <p className="text-muted">
            {s.phase === "permission"
              ? t("native.updates.permissionNow", { defaultValue: "Allow installs from am-i.exposed in the screen that opened, then come back and tap Install." })
              : t("native.updates.permissionFirst", { defaultValue: "The first time, Android asks to allow installs from am-i.exposed. Android installs the update only if it is signed with the same key as this app." })}
          </p>
        )}
        {s.phase === "error" && (
          <p role="alert" className="text-severity-high">{t("native.updates.failed", { defaultValue: "The update could not be completed. The current version keeps running." })}</p>
        )}
        {s.phase === "working" && s.progress && <DownloadBar p={s.progress} />}
      </div>
      <div className="flex items-center gap-1">
        <button
          type="button"
          data-testid="update-banner-apply"
          onClick={() => void applyUpdate()}
          disabled={s.phase === "working"}
          className="inline-flex items-center gap-2 rounded-lg px-3 min-h-[44px] sm:min-h-[32px] font-semibold bg-bitcoin text-black hover:bg-bitcoin-hover disabled:opacity-70 cursor-pointer"
        >
          {s.phase === "working" && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
          {updateLabel(t, s, version)}
        </button>
        {s.phase !== "working" && (
          <button
            type="button"
            data-testid="update-banner-dismiss"
            onClick={() => dismissedStore.set(version)}
            aria-label={t("native.updates.dismiss", { defaultValue: "Hide until the next version" })}
            title={t("native.updates.dismiss", { defaultValue: "Hide until the next version" })}
            className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] sm:min-h-[32px] sm:min-w-[32px] rounded-lg text-muted hover:text-foreground cursor-pointer"
          >
            <X size={16} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}

const mb = (bytes: number) => (bytes / 1_000_000).toFixed(1);

/** Download progress under the update button: a bar, MB so far of the total, and the percent. */
function DownloadBar({ p }: { p: DownloadProgress }) {
  const { t } = useTranslation();
  const percent = p.total ? Math.min(100, Math.round((p.done / p.total) * 100)) : null;
  return (
    <div className="space-y-1">
      <div
        role="progressbar"
        aria-label={t("native.updates.working", { defaultValue: "Downloading..." })}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        className="h-1.5 overflow-hidden rounded-full bg-surface-1"
      >
        <div
          className={`h-full rounded-full bg-bitcoin transition-[width] duration-300 ${percent === null ? "w-1/3 motion-safe:animate-pulse" : ""}`}
          style={percent === null ? undefined : { width: `${percent}%` }}
        />
      </div>
      <p className="num text-xs text-muted">
        {percent === null
          ? t("native.updates.progressSize", { done: mb(p.done), defaultValue: "{{done}} MB" })
          : t("native.updates.progressBytes", { done: mb(p.done), total: mb(p.total!), percent, defaultValue: "{{done}} of {{total}} MB · {{percent}}%" })}
      </p>
    </div>
  );
}

/** Quiet dot on the status bar version (desktop) and the Settings tab (phone). */
export function UpdateDot({ className = "" }: { className?: string }) {
  return <span className={`size-1.5 rounded-full bg-bitcoin ${className}`} aria-hidden="true" />;
}

/** Settings, Updates: the opt-in switch, and the offered version with its notes and the update button. */
export function UpdatesSetting() {
  const { t } = useTranslation();
  const optIn = useSyncExternalStore(optInStore.subscribe, optInStore.getSnapshot, () => null);
  const s = useSyncExternalStore(subscribe, () => state, () => state);
  const offer = useUpdateOffer();
  if (!UPDATES_ENABLED || s.hidden) return null;
  const on = optIn === "on";
  const version = offer?.version ?? "";
  const label = updateLabel(t, s, version);
  return (
    <div className="rounded-xl border border-card-border bg-surface-inset/60">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        onClick={() => optInStore.set(on ? "off" : "on")}
        className="w-full flex items-center gap-3 px-4 py-3 min-h-[56px] text-left cursor-pointer"
      >
        <RefreshCw size={18} className="shrink-0 text-muted" aria-hidden="true" />
        <span className="flex-1 min-w-0">
          <span className="block text-sm text-foreground">{t("native.updates.title", { defaultValue: "Check for updates" })}</span>
          <span className="block text-xs text-muted">
            {t("native.updates.desc", {
              defaultValue: "At start-up and at most every 6 hours, asks GitHub for the latest version, through the proxy when one is set. Off: the app never contacts GitHub.",
            })}
          </span>
        </span>
        <span className={`shrink-0 inline-flex h-6 w-11 items-center rounded-full p-0.5 transition-colors ${on ? "bg-bitcoin" : "bg-muted/40"}`} aria-hidden="true">
          <span className={`size-5 rounded-full bg-white transition-transform ${on ? "translate-x-5" : ""}`} />
        </span>
      </button>
      {offer && (
        <div className="border-t border-card-border px-4 py-3 space-y-2">
          <p className="flex items-center gap-2 text-sm font-medium text-foreground">
            <UpdateDot />
            {t("native.updates.available", { version, defaultValue: "Version {{version}} is available" })}
          </p>
          {offer.notes && (
            <div className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-surface-1/60 p-2 text-xs text-muted">{offer.notes}</div>
          )}
          {s.route === "android" && (
            <p className="text-xs text-muted">
              {s.phase === "permission"
                ? t("native.updates.permissionNow", { defaultValue: "Allow installs from am-i.exposed in the screen that opened, then come back and tap Install." })
                : t("native.updates.permissionFirst", { defaultValue: "The first time, Android asks to allow installs from am-i.exposed. Android installs the update only if it is signed with the same key as this app." })}
            </p>
          )}
          {s.phase === "error" && (
            <p role="alert" className="text-xs text-severity-high">
              {t("native.updates.failed", { defaultValue: "The update could not be completed. The current version keeps running." })}
            </p>
          )}
          <button
            type="button"
            onClick={() => void applyUpdate()}
            disabled={s.phase === "working"}
            className="inline-flex items-center gap-2 rounded-lg px-4 min-h-[44px] text-sm font-semibold bg-bitcoin text-black hover:bg-bitcoin-hover disabled:opacity-70"
          >
            {s.phase === "working" && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            {label}
          </button>
          {s.phase === "working" && s.progress && <DownloadBar p={s.progress} />}
        </div>
      )}
    </div>
  );
}
