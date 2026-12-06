"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff, LogIn, PanelBottomClose } from "lucide-react";
import { createLocalStorageStore } from "@/hooks/createLocalStorageStore";
import { fetchTipHeight } from "@/hooks/useWalletAnalysis";
import { lockedPlaceholder } from "@/hooks/walletVault";
import { useNetwork } from "@/context/NetworkContext";
import { createApiClient, isLocalApi } from "@/lib/api/client";
import { abortSignalTimeout } from "@/lib/abort-signal";
import { formatTimeAgo } from "@/lib/format";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import {
  WATCH_TRAY_KEY, isAutostartOn, notifyNative, requestNotificationPermission, revealNativeWindow,
  setAutostart, setCloseToTray, setWatchTray, showNativeWindow,
} from "@/lib/platform";
import {
  alertText, loadWatch, noWatchedWallets, notificationText, removeWatchEntry, saveWatchEntry, startWatchLoop, subscribeWatch,
  updateWatchEntry, watchedWallets, MAX_ALERTS, type AlertKind,
} from "@/lib/wallet/watch-store";
import { SwitchRow } from "./Integrations";

// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";
const IS_MOBILE_APP = process.env.NEXT_PUBLIC_DESKTOP === "1" && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";

const trayStore = createLocalStorageStore<boolean>(WATCH_TRAY_KEY, false, (raw) => raw === "1", (v) => (v ? "1" : ""));
const useWatched = () => useSyncExternalStore(subscribeWatch, watchedWallets, noWatchedWallets);

/** The wallet view to open after a notification, when the app comes to the front. */
let pendingOpen: string | null = null;
let openView: ((hash: string) => void) | null = null;
function takePending(): void {
  const hash = pendingOpen;
  pendingOpen = null;
  if (hash) openView?.(hash);
}

const walletHash = (input: string) => `xpub=${encodeURIComponent(lockedPlaceholder(input) ?? input)}`;

/**
 * Apps: runs the wallet watch while the app is open (a check at start, on
 * focus, and every ~10 min) and, on desktop with the tray setting on, keeps it
 * running in the tray. Mounted inside the app lock gate, so the encrypted store
 * is open. `open` gets the hash of a wallet view.
 */
export function useWalletWatcher(open: (hash: string) => void): void {
  const { t } = useTranslation();
  const { configFor } = useNetwork();
  const live = useRef({ t, configFor });
  useEffect(() => {
    live.current = { t, configFor };
    openView = open;
  });
  const watched = useWatched();
  const trayOn = useSyncExternalStore(trayStore.subscribe, trayStore.getSnapshot, () => false);

  useEffect(() => {
    if (!IS_NATIVE) return;
    let loop: ReturnType<typeof startWatchLoop> | null = null;
    let alive = true;

    const runAll = async () => {
      const { checkWallet } = await import("@/lib/wallet/watch");
      const raised: AlertKind[] = [];
      let first: string | null = null;
      for (const e of watchedWallets()) {
        const cfg = live.current.configFor(e.network);
        const backend = cfg.mempoolBaseUrl;
        try {
          const r = await checkWallet(e, {
            api: createApiClient(cfg, undefined, { fresh: true }),
            backend,
            local: isLocalApi(backend),
            getTipHeight: () => fetchTipHeight(backend, abortSignalTimeout(60_000)),
          });
          if (!r) continue;
          // Alerts cleared during the check stay cleared
          await updateWatchEntry(e.id, (cur) => ({ ...r.entry, alerts: [...r.fresh, ...cur.alerts].slice(0, MAX_ALERTS) }));
          if (r.fresh.length > 0) {
            raised.push(...r.fresh.map((a) => a.kind));
            first ??= walletHash(e.input);
          }
        } catch {
          // Backend down or a bad entry: the next turn tries again
        }
      }
      if (raised.length === 0 || !alive) return;
      // In front: the alert list shows them. Away: a generic notification, and the wallet opens on return
      if (document.visibilityState === "visible" && document.hasFocus()) return;
      pendingOpen = first;
      const { title, body } = notificationText(raised, live.current.t);
      await notifyNative(title, body);
    };

    void loadWatch()
      .then((list) => {
        if (!alive) return;
        // A login start in the tray with nothing left to watch: show the window
        if (list.length === 0) void showNativeWindow({ force: true });
        loop = startWatchLoop(runAll);
        loop.poke();
      })
      .catch(() => {});
    const onFront = () => {
      if (document.visibilityState !== "visible") return;
      takePending();
      loop?.poke();
    };
    document.addEventListener("visibilitychange", onFront);
    window.addEventListener("focus", onFront);
    return () => {
      alive = false;
      loop?.stop();
      document.removeEventListener("visibilitychange", onFront);
      window.removeEventListener("focus", onFront);
    };
  }, []);

  // Desktop tray: only with the setting on and at least one wallet watched
  const trayActive = IS_NATIVE && !IS_MOBILE_APP && trayOn && watched.length > 0;
  const count = watched.length;
  useEffect(() => {
    if (!IS_NATIVE || IS_MOBILE_APP) return;
    void setCloseToTray(trayActive);
    void setWatchTray(trayActive ? {
      status: t("native.watch.trayStatus", { count, defaultValue: "Watching {{count}} wallets" }),
      open: t("native.watch.trayOpen", { defaultValue: "Open" }),
      quit: t("native.watch.trayQuit", { defaultValue: "Quit" }),
      onOpen: () => {
        void revealNativeWindow();
        takePending();
      },
    } : null);
  }, [trayActive, count, t]);
}

/** Settings (desktop, once a wallet is watched): keep watching in the tray, start at login. */
export function WalletWatchSettings() {
  const { t } = useTranslation();
  const watched = useWatched();
  const trayOn = useSyncExternalStore(trayStore.subscribe, trayStore.getSnapshot, () => false);
  const [autostart, setAutostartState] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    void isAutostartOn().then(setAutostartState);
  }, []);
  if (!IS_NATIVE || IS_MOBILE_APP || (watched.length === 0 && !trayOn)) return null;

  const change = async (on: boolean) => {
    setBusy(true);
    setFailed(false);
    try {
      await setAutostart(on);
      setAutostartState(on);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const toggleTray = () => {
    trayStore.set(!trayOn);
    // Start at login only makes sense with the tray
    if (trayOn && autostart) void change(false);
  };

  return (
    <>
      <SwitchRow
        icon={<PanelBottomClose size={18} />}
        title={t("native.watch.tray.title", { defaultValue: "Keep watching in the tray when the window is closed" })}
        desc={t("native.watch.tray.desc", { defaultValue: "Closing the window hides it; the tray icon opens it again or quits. Off: closing the window quits the app." })}
        on={trayOn}
        onToggle={toggleTray}
      />
      {trayOn && (
        <SwitchRow
          icon={<LogIn size={18} />}
          title={t("native.watch.autostart.title", { defaultValue: "Start at login (hidden in the tray)" })}
          desc={t("native.watch.autostart.desc", { defaultValue: "Watched wallets are checked from the moment you log in. The window opens from the tray icon." })}
          on={autostart}
          busy={busy}
          onToggle={() => void change(!autostart)}
        >
          {failed && (
            <p role="alert" className="px-4 pb-3 text-xs text-severity-high">
              {t("native.bitcoinHandler.failed", { defaultValue: "The system did not accept the change. Nothing was changed." })}
            </p>
          )}
        </SwitchRow>
      )}
    </>
  );
}

/** Wallet view (apps, saved scans only): "Watch this wallet" and its alerts. */
export function WalletWatchPanel({ id, input, scriptType, network, txids }: {
  id: string;
  input: string;
  scriptType: ScriptType;
  network: BitcoinNetwork;
  txids: () => string[];
}) {
  const { t, i18n } = useTranslation();
  const watched = useWatched();
  const [denied, setDenied] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (IS_NATIVE) void loadWatch().catch(() => {});
  }, []);
  if (!IS_NATIVE) return null;
  const entry = watched.find((e) => e.id === id);

  const toggle = async () => {
    setBusy(true);
    try {
      if (entry) return await removeWatchEntry(id);
      // Asked here, when the user turns a watch on, never before
      setDenied(!(await requestNotificationPermission()));
      await saveWatchEntry({ id, input, scriptType, network, seen: txids(), checkedAt: Date.now(), alerts: [] });
    } catch {
      // Store unavailable: the switch stays as it was
    } finally {
      setBusy(false);
    }
  };

  const btn = "inline-flex items-center gap-1.5 min-h-[36px] px-2 rounded-md text-muted hover:text-foreground hover:bg-surface-2 transition-colors cursor-pointer disabled:opacity-40";
  return (
    <div className="space-y-2 text-[13px]" data-testid="wallet-watch">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <button type="button" aria-pressed={!!entry} disabled={busy} onClick={() => void toggle()} className={`${btn} -mx-2`}>
          {entry ? <Eye size={13} aria-hidden="true" className="text-bitcoin" /> : <EyeOff size={13} aria-hidden="true" />}
          {entry ? t("native.watch.watching", { defaultValue: "Watching" }) : t("native.watch.watch", { defaultValue: "Watch this wallet" })}
          {entry && entry.alerts.length > 0 && (
            <span className="ml-1 rounded-full bg-severity-high/15 px-1.5 text-[11px] font-medium text-severity-high">{entry.alerts.length}</span>
          )}
        </button>
        {entry && (
          <span className="text-muted">
            {IS_MOBILE_APP
              ? t("native.watch.descMobile", { defaultValue: "Checked for new activity when the app is opened or brought back. Android does not let it check in the background." })
              : t("native.watch.desc", { defaultValue: "Checked for new activity about every 10 minutes while the app runs." })}
          </span>
        )}
        {!entry && (
          <span className="text-muted">
            {t("native.watch.keyNote", {
              defaultValue: "Watching keeps this wallet's public key (xpub) in the app's encrypted storage, so it can be checked again. Stop watching to remove it.",
            })}
          </span>
        )}
      </div>
      {denied && entry && (
        <p role="status" className="text-severity-medium">
          {t("native.watch.denied", { defaultValue: "Notifications are off for this app: alerts show only here." })}
        </p>
      )}
      {entry && entry.alerts.length > 0 && (
        <div className="rounded-xl border border-card-border bg-surface-inset/60 px-4 py-3 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-foreground">{t("native.watch.alerts", { defaultValue: "Watch alerts" })}</span>
            <button type="button" className={btn} onClick={() => void updateWatchEntry(id, (e) => ({ ...e, alerts: [] }))}>
              {t("native.watch.clear", { defaultValue: "Clear" })}
            </button>
          </div>
          <ul className="space-y-1">
            {entry.alerts.map((a) => (
              <li key={`${a.kind}:${a.txid}`} className="flex flex-wrap items-baseline justify-between gap-x-3">
                <a href={`/#tx=${a.txid}`} className="text-foreground hover:text-bitcoin">{alertText(a.kind, t)}</a>
                <span className="text-muted">{formatTimeAgo(Math.floor(a.at / 1000), i18n.language)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
