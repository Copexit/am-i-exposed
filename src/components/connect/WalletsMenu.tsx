"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { usePathname, useRouter } from "next/navigation";
import { Lock, Plus, Wallet } from "lucide-react";
import { useBookmarks } from "@/hooks/useBookmarks";
import { useWalletLock, walletDisplay } from "@/hooks/walletVault";
import { UnlockWalletsPrompt } from "@/components/history/UnlockWalletsPrompt";
import { payjoinHandoff } from "@/hooks/usePayjoinSessions";
import { openConnect } from "@/lib/hash-nav";

const FOCUS = "focus-visible:outline-2 focus-visible:outline-bitcoin focus-visible:outline-offset-2";
const ROW = `w-full rounded-lg px-3 min-h-[44px] text-left text-[13px] hover:bg-surface-inset cursor-pointer ${FOCUS}`;

/**
 * Header menu: saved wallets (opened in the scanner) and "Connect a wallet".
 * `compact` matches the native toolbar's buttons (44px tap target on phones, like its Up button); `onNavigate` runs before either choice (the native shell closes Settings).
 */
export function WalletsMenu({ compact = false, onNavigate }: { compact?: boolean; onNavigate?: () => void } = {}) {
  const { t } = useTranslation();
  const router = useRouter();
  const pathname = usePathname() ?? "/";
  const { bookmarks } = useBookmarks();
  const lock = useWalletLock();
  const [open, setOpen] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const unlockRef = useRef<HTMLButtonElement>(null);
  /** Where focus goes once the prompt closes: back to Unlock (Cancel) or to the first row (unlocked) */
  const refocus = useRef<"unlock" | "row" | null>(null);
  const all = bookmarks.filter((b) => b.type === "wallet");
  // While locked, locked wallets are one count row: nothing about each shows until unlocked
  const hidden = lock.on && !lock.unlocked ? all.filter((b) => b.locked === true).length : 0;
  const wallets = hidden ? all.filter((b) => b.locked !== true) : all;
  const label = t("connect.menu.label", { defaultValue: "Wallets" });

  useEffect(() => {
    if (!refocus.current) return;
    (refocus.current === "unlock" ? unlockRef.current : ref.current?.querySelector<HTMLElement>("ul button"))?.focus();
    refocus.current = null;
  });

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    const onDown = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => { document.removeEventListener("keydown", onKey); document.removeEventListener("pointerdown", onDown); };
  }, [open]);

  // The scanner's hand-off runs its submit, which resolves a locked placeholder (asking for the password)
  const pick = (input: string) => {
    setOpen(false);
    onNavigate?.();
    payjoinHandoff.send(input);
    if (pathname !== "/") router.push("/");
  };

  const connect = () => {
    setOpen(false);
    onNavigate?.();
    if (pathname === "/") openConnect();
    else router.push("/#connect");
  };

  return (
    <div ref={ref} className="relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => { setOpen((o) => !o); setUnlocking(false); }}
        aria-label={label}
        title={label}
        aria-expanded={open}
        aria-haspopup="true"
        className={`inline-flex ${compact ? "size-11 sm:size-7 rounded-full sm:rounded-md hover:bg-surface-inset" : "size-11 rounded-lg"} items-center justify-center text-muted hover:text-foreground transition-colors cursor-pointer ${FOCUS}`}
      >
        <Wallet size={compact ? 15 : 18} aria-hidden="true" />
      </button>
      {open && (
        <ul className="absolute right-0 top-full mt-2 z-50 w-72 max-h-[70vh] overflow-y-auto rounded-xl border border-hairline-strong bg-surface-float shadow-(--shadow-pop) p-2 text-left">
          {hidden > 0 && (
            <li>
              {unlocking ? (
                <UnlockWalletsPrompt
                  onUnlocked={() => { refocus.current = "row"; setUnlocking(false); }}
                  onCancel={() => { refocus.current = "unlock"; setUnlocking(false); }}
                />
              ) : (
                <div className="flex items-center gap-2 pl-3 min-h-[44px] text-[13px]">
                  <Lock size={13} className="text-bitcoin shrink-0" aria-hidden="true" />
                  <span className="flex-1 text-foreground">{t("connect.menu.lockedCount", { count: hidden, defaultValue: "{{count}} locked wallets" })}</span>
                  <button ref={unlockRef} type="button" onClick={() => setUnlocking(true)} className={`rounded-lg px-3 min-h-[44px] text-bitcoin hover:text-bitcoin-hover font-medium cursor-pointer ${FOCUS}`}>
                    {t("walletLock.unlock", { defaultValue: "Unlock" })}
                  </button>
                </div>
              )}
            </li>
          )}
          {wallets.map((b) => {
            const d = walletDisplay(b);
            return (
              <li key={b.input}>
                <button type="button" onClick={() => pick(b.input)} className={`${ROW} flex flex-col justify-center`}>
                  <span className="block text-foreground truncate">{d.name || t("connect.menu.unnamed", { defaultValue: "Wallet" })}</span>
                  {d.scriptType && d.network && <span className="block font-mono text-[11px] text-muted">{d.scriptType} · {d.network}</span>}
                </button>
              </li>
            );
          })}
          <li className={wallets.length > 0 || hidden > 0 ? "mt-1 pt-1 border-t border-hairline" : undefined}>
            <button type="button" onClick={connect} className={`${ROW} flex items-center gap-2 text-foreground`}>
              <Plus size={14} aria-hidden="true" />
              {t("connect.cta", { defaultValue: "Connect a wallet" })}
            </button>
          </li>
        </ul>
      )}
    </div>
  );
}
