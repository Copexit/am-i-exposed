"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useRouter } from "next/navigation";
import { ChevronRight, Lock, Plus, Wallet } from "lucide-react";
import { PageShell } from "@/components/PageShell";
import { useBookmarks } from "@/hooks/useBookmarks";
import { useWalletLock, walletDisplay } from "@/hooks/walletVault";
import { UnlockWalletsPrompt } from "@/components/history/UnlockWalletsPrompt";
import { payjoinHandoff } from "@/hooks/usePayjoinSessions";
import { gradeColor } from "@/lib/constants";

const FOCUS = "focus-visible:outline-2 focus-visible:outline-bitcoin focus-visible:outline-offset-2";

/**
 * Wallets: the saved watch-only wallets (opened in the scanner) and "Connect a wallet".
 * While locked, locked wallets are one count row: nothing about each shows until unlocked.
 */
export function WalletsPage() {
  const { t } = useTranslation();
  const router = useRouter();
  const { bookmarks } = useBookmarks();
  const lock = useWalletLock();
  const [unlocking, setUnlocking] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  const unlockRef = useRef<HTMLButtonElement>(null);
  /** Where focus goes once the prompt closes: back to Unlock (Cancel) or to the first row (unlocked) */
  const refocus = useRef<"unlock" | "row" | null>(null);
  const all = bookmarks.filter((b) => b.type === "wallet");
  const hidden = lock.on && !lock.unlocked ? all.filter((b) => b.locked === true).length : 0;
  const wallets = hidden ? all.filter((b) => b.locked !== true) : all;

  useEffect(() => {
    if (!refocus.current) return;
    (refocus.current === "unlock" ? unlockRef.current : listRef.current?.querySelector<HTMLElement>("li button[data-wallet]"))?.focus();
    refocus.current = null;
  });

  // The scanner's hand-off runs its submit, which resolves a locked placeholder (asking for the password)
  const pick = (input: string) => {
    payjoinHandoff.send(input);
    router.push("/");
  };
  const connect = () => router.push("/#connect");
  const empty = wallets.length === 0 && hidden === 0;

  return (
    <PageShell spacing="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-3">
          <h1 className="text-[28px] sm:text-[40px] leading-tight font-semibold tracking-tight text-foreground">
            {t("walletsPage.title", { defaultValue: "Wallets" })}
          </h1>
          <p className="text-[17px] text-muted leading-relaxed max-w-[64ch]">
            {t("walletsPage.subtitle", { defaultValue: "Watch-only: balance, coins, privacy grade, receiving and sending. Keys stay on your signing device; only the public key is used here." })}
          </p>
        </div>
        <button type="button" data-testid="wallets-connect" onClick={connect}
          className={`inline-flex items-center gap-2 rounded-lg bg-bitcoin hover:bg-bitcoin-hover text-black font-semibold transition-colors px-4 min-h-[44px] cursor-pointer ${FOCUS}`}>
          <Plus size={16} aria-hidden="true" />
          {t("connect.cta", { defaultValue: "Connect a wallet" })}
        </button>
      </div>

      {empty ? (
        <div data-testid="wallets-empty" className="rounded-xl border border-hairline bg-surface-1 px-6 py-10 text-center space-y-3">
          <Wallet size={28} className="mx-auto text-bitcoin" aria-hidden="true" />
          <p className="text-foreground font-medium">{t("walletsPage.emptyTitle", { defaultValue: "No wallets saved on this device yet" })}</p>
          <p className="text-muted max-w-[56ch] mx-auto leading-relaxed">
            {t("walletsPage.emptyBody", { defaultValue: "Connect a hardware wallet, scan its QR code or paste an xpub or descriptor. Nothing can be spent from here: signing happens on your device." })}
          </p>
        </div>
      ) : (
        <ul ref={listRef} data-testid="wallets-list" className="rounded-xl border border-hairline bg-surface-1 divide-y divide-hairline">
          {hidden > 0 && (
            <li className="px-4 py-2">
              {unlocking ? (
                <UnlockWalletsPrompt
                  onUnlocked={() => { refocus.current = "row"; setUnlocking(false); }}
                  onCancel={() => { refocus.current = "unlock"; setUnlocking(false); }}
                />
              ) : (
                <div className="flex items-center gap-3 min-h-[52px]">
                  <Lock size={16} className="text-bitcoin shrink-0" aria-hidden="true" />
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
                <button type="button" data-wallet onClick={() => pick(b.input)}
                  className={`w-full flex items-center gap-4 px-4 min-h-[64px] text-left hover:bg-surface-inset cursor-pointer first:rounded-t-xl last:rounded-b-xl ${FOCUS}`}>
                  <Wallet size={18} className="text-muted shrink-0" aria-hidden="true" />
                  <span className="flex-1 min-w-0">
                    <span className="block text-foreground truncate">{d.name || t("connect.menu.unnamed", { defaultValue: "Wallet" })}</span>
                    {d.scriptType && d.network && <span className="block font-mono text-[12px] text-muted">{d.scriptType} · {d.network}</span>}
                  </span>
                  {b.grade && b.locked !== true && <span className="font-semibold text-[18px]" style={{ color: gradeColor(b.grade) }}>{b.grade}</span>}
                  <ChevronRight size={16} className="text-muted shrink-0" aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </PageShell>
  );
}
