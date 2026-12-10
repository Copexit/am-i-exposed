"use client";

import { useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";

/** The lines of the one-time consent (spec section 10), in order. */
const LINES = ["consentJoin", "consentSees", "consentFee", "consentServers", "consentGithub", "consentOpen", "consentFallback"] as const;

/** "Receive with Payjoin": shown once per wallet, from the Payjoin switch on the Receive screen. */
export function ReceiveConsent({ onAccept, onDecline }: { onAccept: () => void; onDecline: () => void }) {
  const { t } = useTranslation();
  const id = useId();
  const accept = useRef<HTMLButtonElement>(null);
  useEffect(() => { accept.current?.focus(); }, []);
  return (
    <section role="group" aria-labelledby={`${id}-title`} data-testid="pj-receive-consent" className="rounded-lg border border-hairline bg-surface-2/40 px-4 py-3 space-y-2.5">
      <h3 id={`${id}-title`} className="text-sm font-medium text-foreground">
        {t("wallet.payjoin.receive.consentTitle", { defaultValue: "Receive with Payjoin" })}
      </h3>
      {LINES.map((k) => (
        <p key={k} className="text-[13px] text-muted leading-relaxed">{t(`wallet.payjoin.receive.${k}`)}</p>
      ))}
      <div className="flex flex-wrap gap-2 pt-1">
        <button ref={accept} type="button" data-testid="pj-receive-accept" onClick={onAccept}
          className="min-h-[44px] px-4 rounded-lg bg-bitcoin text-black text-[13px] font-medium hover:bg-bitcoin-hover transition-colors cursor-pointer">
          {t("wallet.payjoin.receive.turnOn", { defaultValue: "Turn on" })}
        </button>
        <button type="button" data-testid="pj-receive-decline" onClick={onDecline}
          className="min-h-[44px] px-4 rounded-lg text-[13px] text-muted hover:text-foreground cursor-pointer">
          {t("wallet.payjoin.receive.notNow", { defaultValue: "Not now" })}
        </button>
      </div>
    </section>
  );
}
