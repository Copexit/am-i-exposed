"use client";

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Hourglass, RotateCcw, Send } from "lucide-react";
import type { PayjoinLock } from "@/lib/payjoin/store";
import { GHOST, SECONDARY, StepHeading, when } from "./ui";

/**
 * The stop screen (spec section 8): the coins stay locked until one of the three ways
 * out settles it. "watching": the user cancels in their wallet; the session closes
 * itself once the chain watch sees the coins spent.
 */
export function StopScreen({ lock, busy, onSendOriginal, onKeepWaiting, onCancelInWallet, onClose }: {
  lock: PayjoinLock;
  busy: boolean;
  onSendOriginal: () => void;
  onKeepWaiting: () => void;
  onCancelInWallet: () => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [now] = useState(() => Date.now());

  if (lock.stopKind === "not-sent") {
    return (
      <div data-testid="pj-not-sent" className="space-y-4">
        <StepHeading sub={t("wallet.payjoin.notSent", { defaultValue: "The payment never reached the recipient. Your coins are free; you can pay normally." })}>
          {t("wallet.payjoin.stopTitle", { defaultValue: "The Payjoin did not finish" })}
        </StepHeading>
        <div className="flex justify-end"><button type="button" onClick={onClose} className={SECONDARY}>{t("common.close", { defaultValue: "Close" })}</button></div>
      </div>
    );
  }

  const watching = lock.state === "stopped" && lock.stopKind === "watching";
  // Not once the library session ended (fatal engine error): nothing to wait for
  const canWait = lock.state === "stopped" && (lock.stopKind === "stop" || watching) && !lock.closed && now < lock.expiresAt;
  const until = when(lock.expiresAt, i18n.language);

  if (watching) {
    return (
      <div data-testid="pj-watching" className="space-y-5">
        <StepHeading sub={t("wallet.payjoin.watchingHelp", { defaultValue: "To cancel, spend the same coins to yourself with a higher fee in your wallet. This payment closes itself when these coins are spent." })}>
          {t("wallet.payjoin.watchingTitle", { defaultValue: "Waiting for these coins to be spent" })}
        </StepHeading>
        <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-3">
          {canWait && <button type="button" data-testid="pj-keep-waiting" disabled={busy} onClick={onKeepWaiting} className={GHOST}>{t("wallet.payjoin.keepWaiting", { defaultValue: "Keep waiting" })}</button>}
          <button type="button" data-testid="pj-send-original" disabled={busy} onClick={onSendOriginal} className={SECONDARY}>{t("wallet.payjoin.sendOriginalNow", { defaultValue: "Send the original now" })}</button>
        </div>
      </div>
    );
  }

  const choices = [
    {
      id: "pj-send-original", icon: Send, onClick: onSendOriginal, primary: true,
      title: t("wallet.payjoin.sendOriginalNow", { defaultValue: "Send the original now" }),
      body: t("wallet.payjoin.sendOriginalHelp", { defaultValue: "Broadcasts the normal payment you signed first. The recipient is paid, without Payjoin." }),
    },
    ...(canWait ? [{
      id: "pj-keep-waiting", icon: Hourglass, onClick: onKeepWaiting, primary: false,
      title: t("wallet.payjoin.keepWaiting", { defaultValue: "Keep waiting" }),
      body: t("wallet.payjoin.keepWaitingHelp", { until, defaultValue: "The request is valid until {{until}}." }),
    }] : []),
    {
      id: "pj-cancel-in-wallet", icon: RotateCcw, onClick: onCancelInWallet, primary: false,
      title: t("wallet.payjoin.cancelInWallet", { defaultValue: "I will cancel it in my wallet" }),
      body: t("wallet.payjoin.cancelInWalletHelp", { defaultValue: "The recipient can broadcast the original as long as these coins are unspent. To cancel, spend the same coins to yourself with a higher fee in your wallet." }),
    },
  ];

  return (
    <div data-testid="pj-stop-screen" className="space-y-5">
      <StepHeading sub={t("wallet.payjoin.stopHelp", { defaultValue: "The recipient may still hold the payment you signed first, so these coins stay locked until one of these settles it." })}>
        {t("wallet.payjoin.stopTitle", { defaultValue: "The Payjoin did not finish" })}
      </StepHeading>
      <ul className="space-y-2">
        {choices.map(c => (
          <li key={c.id}>
            <button type="button" data-testid={c.id} disabled={busy} onClick={c.onClick}
              className={`group w-full flex gap-3 text-left rounded-xl border px-4 py-3.5 cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-bitcoin ${c.primary ? "border-bitcoin/40 bg-bitcoin/5 hover:bg-bitcoin/10" : "border-hairline hover:border-hairline-strong hover:bg-surface-2"}`}>
              <c.icon size={17} aria-hidden="true" className={`mt-0.5 shrink-0 ${c.primary ? "text-bitcoin" : "text-muted group-hover:text-foreground"}`} />
              <span className="min-w-0 space-y-0.5">
                <span className="flex flex-wrap items-baseline gap-x-2 text-[15px] font-medium text-foreground">
                  {c.title}
                  {c.primary && <span className="text-[12px] font-normal text-bitcoin">{t("wallet.payjoin.recommended", { defaultValue: "Recommended" })}</span>}
                </span>
                <span className="block text-[13px] text-muted leading-relaxed">{c.body}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
