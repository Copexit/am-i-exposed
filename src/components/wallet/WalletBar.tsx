"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore, type ComponentProps } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Lock, X } from "lucide-react";
import type { SavedStatus } from "@/hooks/useWalletAnalysis";
import type { Grade } from "@/lib/types";
import { GRADE_COLORS } from "@/lib/constants";
import { fmtN } from "@/lib/format";
import { SheetPanel } from "@/components/native/SheetPanel";
import { useModal } from "@/components/native/top-modal";
import { ConnectionChip, ConnectionStep } from "@/components/connect/ConnectionStep";
import { Chip } from "@/components/flows/FlowUi";
import { SavedScanBar } from "./SavedScanBar";
import { WalletBookmarkButton } from "./WalletBookmarkButton";

const WIDE = "(min-width: 640px)";
const subscribeWide = (cb: () => void) => {
  const mq = window.matchMedia(WIDE);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
};

const action = "inline-flex items-center justify-center min-h-[44px] px-3 rounded-lg text-sm font-medium text-foreground hover:bg-surface-2 transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none";

/**
 * Sticky bar on every wallet result: name, balance, grade, backend, sync and the wallet's actions.
 * Phones: three sticky rows (name + grade, balance + backend, actions), the sync area below them;
 * wider screens: one line with the sync area in it. Publishes its height as --wallet-bar-h.
 */
export function WalletBar({ name, scriptType, locked, balance, grade, saved, saveError, onFullRescan, onForget, bookmark, onSend, onCoins, onLabels }: {
  /** The bookmark's label; null: "Wallet" + script type */
  name: string | null;
  /** null while a locked bookmark's vault is locked */
  scriptType: string | null;
  /** A locked bookmark: the lock glyph */
  locked: boolean;
  balance: number;
  grade: Grade;
  saved: SavedStatus | null;
  saveError: { code: "tooLarge" | "quota"; size: number } | null;
  onFullRescan?: () => void;
  onForget?: () => void;
  bookmark: Omit<ComponentProps<typeof WalletBookmarkButton>, "promptTarget"> | null;
  /** Each absent when its panel is not shown (no coins, no addresses, no history) */
  onSend?: () => void;
  onCoins?: () => void;
  onLabels?: () => void;
}) {
  const { t } = useTranslation();
  const [connectionOpen, setConnectionOpen] = useState(false);
  // A plain list: a later action (Receive) is one more entry
  const actions = [
    { key: "send", label: t("wallet.bar.send", { defaultValue: "Send" }), onClick: onSend },
    { key: "coins", label: t("wallet.bar.coins", { defaultValue: "Coins" }), onClick: onCoins },
    { key: "labels", label: t("wallet.bar.labels", { defaultValue: "Labels" }), onClick: onLabels },
  ];
  const row = "flex w-full sm:contents items-center justify-between gap-x-3 gap-y-1 min-w-0";
  const wide = useSyncExternalStore(subscribeWide, () => window.matchMedia(WIDE).matches, () => true);
  const barRef = useRef<HTMLDivElement>(null);
  /** Below the sticky part: the bookmark's prompts (a passphrase field must not sit in a sticky bar) */
  const [promptTarget, setPromptTarget] = useState<HTMLDivElement | null>(null);

  // Scroll targets and the sticky rail clear header + bar (globals.css [id], WalletResults rail)
  useEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const root = document.documentElement;
    const ro = new ResizeObserver(() => root.style.setProperty("--wallet-bar-h", `${el.offsetHeight}px`));
    ro.observe(el);
    return () => { ro.disconnect(); root.style.removeProperty("--wallet-bar-h"); };
  }, []);

  const sync = (saved || saveError || bookmark) && (
    <div data-testid="wallet-bar-sync" className="sm:order-5 flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0">
      {(saved || saveError) && <SavedScanBar saved={saved} saveError={saveError} onFullRescan={onFullRescan} onForget={onForget} />}
      {bookmark && <WalletBookmarkButton {...bookmark} promptTarget={promptTarget} />}
    </div>
  );

  return (
    <>
    <div ref={barRef} data-testid="wallet-bar" className="sticky top-[var(--header-h)] z-10 -mx-4 sm:-mx-6 lg:-mx-8 px-4 sm:px-6 lg:px-8 bg-surface-1/90 backdrop-blur border-b border-hairline">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 py-1.5">
        <div className={row}>
          <span className="sm:order-1 inline-flex items-center gap-2 min-w-0 text-[15px] font-semibold text-foreground">
            {locked && (
              <Lock size={14} data-testid="wallet-bar-locked" role="img" aria-label={t("wallet.bar.locked", { defaultValue: "Locked wallet" })} className="shrink-0 text-muted" />
            )}
            <span className="truncate">{name ?? t("wallet.bar.unnamed", { defaultValue: "Wallet" })}</span>
            {!name && scriptType && <Chip>{scriptType}</Chip>}
          </span>
          <button
            type="button"
            onClick={() => document.getElementById("wallet-verdict")?.scrollIntoView({ block: "start", behavior: "smooth" })}
            aria-label={t("wallet.bar.toVerdict", { grade, defaultValue: "Grade {{grade}}: show the verdict" })}
            className="sm:order-3 shrink-0 inline-flex items-center justify-center min-h-[44px] min-w-[44px] rounded-lg cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none"
          >
            <span className={`rounded-md border border-hairline-strong px-2 py-0.5 text-sm font-semibold ${GRADE_COLORS[grade]}`}>{grade}</span>
          </button>
        </div>
        <div className={row}>
          <span className="sm:order-2 num text-sm text-foreground whitespace-nowrap">
            {t("wallet.bar.balance", { n: fmtN(balance), defaultValue: "{{n}} sats" })}
          </span>
          <ConnectionChip onClick={() => setConnectionOpen(true)} className="sm:order-4 max-w-[60%] sm:max-w-[220px]" />
        </div>
        <div className={`${row} flex-wrap`}>
          <div className="sm:order-6 sm:ml-auto flex items-center -mx-3 sm:mx-0">
            {actions.filter((a) => a.onClick).map((a) => (
              <button key={a.key} type="button" onClick={a.onClick} className={action}>{a.label}</button>
            ))}
          </div>
          {wide && sync}
        </div>
      </div>
      {connectionOpen && <ConnectionSheet onClose={() => setConnectionOpen(false)} />}
    </div>
    {/* Not sticky; hidden while it holds nothing. -mt-7 turns the shell's space-y-10 into a 12 px gap. */}
    <div className="-mt-7 hidden has-[>:not(:empty)]:flex flex-col gap-3">
      {!wide && sync}
      <div ref={setPromptTarget} className="flex flex-col gap-2 empty:hidden" />
    </div>
    </>
  );
}

/** The connection step's picture, read-only. Portaled: the bar's backdrop blur would trap a fixed overlay. */
function ConnectionSheet({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef<(() => void) | null>(null);
  const titleId = useId();
  const close = () => (closeRef.current ? closeRef.current() : onClose());
  useModal(ref, true, close);

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-background/80 backdrop-blur-sm sm:p-4 native-safe-top"
      onClick={(e) => { if (e.target === e.currentTarget) close(); }}
    >
      <SheetPanel
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onDismiss={onClose}
        closeRef={closeRef}
        header={
          <div className="flex items-center gap-2 px-5 sm:px-6 pt-1 sm:pt-4 pb-3">
            <h2 id={titleId} className="flex-1 text-[20px] font-semibold text-foreground text-balance">
              {t("connect.connection.title", { defaultValue: "Who sees this wallet" })}
            </h2>
            <button type="button" onClick={close} aria-label={t("common.close", { defaultValue: "Close" })}
              className="shrink-0 -mr-2 h-11 w-11 flex items-center justify-center rounded-full text-muted hover:text-foreground hover:bg-surface-inset cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none">
              <X size={20} aria-hidden="true" />
            </button>
          </div>
        }
        className="glass w-full sm:max-w-[560px] max-h-[calc(100svh-24px)] flex flex-col rounded-t-2xl sm:rounded-2xl border border-card-border shadow-lg"
      >
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 sm:px-6 pb-5">
          <ConnectionStep readOnly />
        </div>
      </SheetPanel>
    </div>,
    document.body,
  );
}
