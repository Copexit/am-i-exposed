"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ClipboardX, Link2 } from "lucide-react";
import { createLocalStorageStore } from "@/hooks/createLocalStorageStore";
import { BITCOIN_HANDLER_KEY, CLIPBOARD_CLEAR_KEY, canHandleBitcoinLinks, listenNativeLinks, setBitcoinHandler } from "@/lib/platform";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

const flag = (key: string) => createLocalStorageStore<boolean>(key, false, (raw) => raw === "1", (v) => (v ? "1" : ""));
const clipboardClearStore = flag(CLIPBOARD_CLEAR_KEY);
const bitcoinHandlerStore = flag(BITCOIN_HANDLER_KEY);

const noSubscribe = () => () => {};

/**
 * Opens a scan for every am-i-exposed:// link (and, with the switch on, every
 * bitcoin: link) the app is started or brought up with. `open` gets the hash.
 */
export function useNativeLinks(open: (hash: string) => void): void {
  const latest = useRef(open);
  useEffect(() => {
    latest.current = open;
  });
  useEffect(() => {
    if (!IS_NATIVE) return;
    let live = true;
    let off: (() => void) | null = null;
    listenNativeLinks((url) => {
      void import("@/lib/deep-link").then(({ deepLinkHash }) => {
        const hash = deepLinkHash(url, bitcoinHandlerStore.getSnapshot());
        if (hash && live) latest.current(hash);
      });
    })
      .then((unlisten) => {
        if (live) off = unlisten;
        else unlisten();
      })
      .catch(() => {});
    return () => {
      live = false;
      off?.();
    };
  }, []);
}

export function SwitchRow({ icon, title, desc, on, busy, onToggle, children }: {
  icon: ReactNode;
  title: string;
  desc: string;
  on: boolean;
  busy?: boolean;
  onToggle: () => void;
  children?: ReactNode;
}) {
  return (
    <div className="rounded-xl border border-card-border bg-surface-inset/60">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        disabled={busy}
        onClick={onToggle}
        className="w-full flex items-center gap-3 px-4 py-3 min-h-[56px] text-left cursor-pointer disabled:opacity-60"
      >
        <span className="shrink-0 text-muted" aria-hidden="true">{icon}</span>
        <span className="flex-1 min-w-0">
          <span className="block text-sm text-foreground">{title}</span>
          <span className="block text-xs text-muted">{desc}</span>
        </span>
        <span className={`shrink-0 inline-flex h-6 w-11 items-center rounded-full p-0.5 transition-colors ${on ? "bg-bitcoin" : "bg-muted/40"}`} aria-hidden="true">
          <span className={`size-5 rounded-full bg-white transition-transform ${on ? "translate-x-5" : ""}`} />
        </span>
      </button>
      {children}
    </div>
  );
}

/** Settings row of the apps: clear the clipboard after a copy. */
export function ClipboardClearSetting() {
  const { t } = useTranslation();
  const clearOn = useSyncExternalStore(clipboardClearStore.subscribe, clipboardClearStore.getSnapshot, () => false);
  if (!IS_NATIVE) return null;
  return (
    <SwitchRow
      icon={<ClipboardX size={18} />}
      title={t("native.clipboardClear.title", { defaultValue: "Clear the clipboard after copying" })}
      desc={t("native.clipboardClear.desc", { defaultValue: "60 s after copying an address, txid or xpub, the clipboard is emptied, unless something else was copied since." })}
      on={clearOn}
      onToggle={() => clipboardClearStore.set(!clearOn)}
    />
  );
}

/** Settings row of the apps: the opt-in bitcoin: handler, where the system allows it. */
export function BitcoinHandlerSetting() {
  const { t } = useTranslation();
  const handlerOn = useSyncExternalStore(bitcoinHandlerStore.subscribe, bitcoinHandlerStore.getSnapshot, () => false);
  const handlerAvailable = useSyncExternalStore(noSubscribe, canHandleBitcoinLinks, () => false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!IS_NATIVE || !handlerAvailable) return null;

  const toggleHandler = async () => {
    const next = !handlerOn;
    setBusy(true);
    setFailed(false);
    try {
      // The OS registration first: the switch only shows on once the app really is the handler
      await setBitcoinHandler(next);
      bitcoinHandlerStore.set(next);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SwitchRow
      icon={<Link2 size={18} />}
      title={t("native.bitcoinHandler.title", { defaultValue: "Open bitcoin: payment links" })}
      desc={t("native.bitcoinHandler.desc", { defaultValue: "Payment links open here first, to check the address before paying. While on, they no longer open in your wallet directly; switch off to give them back (you may need to pick your wallet again as the default)." })}
      on={handlerOn}
      busy={busy}
      onToggle={() => void toggleHandler()}
    >
      {failed && (
        <p role="alert" className="px-4 pb-3 text-xs text-severity-high">
          {t("native.bitcoinHandler.failed", { defaultValue: "The system did not accept the change. Nothing was changed." })}
        </p>
      )}
    </SwitchRow>
  );
}
