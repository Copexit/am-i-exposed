"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

/** The lines of the one-time consent (spec section 10), in order. */
const LINES = ["consentJoin", "consentSees", "consentFee", "consentServers", "consentGithub", "consentOpen", "consentFallback"] as const;

/**
 * "Receive with Payjoin": shown once per wallet, from the Payjoin switch on the Receive screen.
 * `web`: the website's line on the session key kept in this browser. `warning`: the website on
 * mainnet, the experimental warning with its confirm, as for sending (on every turn-on: once the
 * consent is kept, `warningOnly` shows just the warning).
 */
export function ReceiveConsent({ onAccept, onDecline, web = false, warning = false, warningOnly = false }: {
  onAccept: () => void; onDecline: () => void; web?: boolean; warning?: boolean; warningOnly?: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  const accept = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLInputElement>(null);
  const [understood, setUnderstood] = useState(false);
  // The confirm first when there is one (Turn on is disabled until it is ticked)
  useEffect(() => { (confirm.current ?? accept.current)?.focus(); }, []);
  return (
    <section role="group" aria-labelledby={`${id}-title`} data-testid="pj-receive-consent" className="rounded-lg border border-hairline bg-surface-2/40 px-4 py-3 space-y-2.5">
      <h3 id={`${id}-title`} className="text-sm font-medium text-foreground">
        {t("wallet.payjoin.receive.consentTitle", { defaultValue: "Receive with Payjoin" })}
      </h3>
      {!warningOnly && (web ? [...LINES, "consentWebKey" as const] : LINES).map((k) => (
        <p key={k} className="text-[13px] text-muted leading-relaxed">{t(`wallet.payjoin.receive.${k}`)}</p>
      ))}
      {warning && (
        <div data-testid="pj-receive-experimental-warning" className="rounded-lg border border-severity-medium/40 bg-severity-medium/10 px-4 py-3 space-y-2">
          <p className="text-[13px] text-severity-medium leading-relaxed">
            {t("wallet.payjoin.receive.experimentalWarning", { defaultValue: "Payjoin receiving on the website is experimental. Try it on testnet4 or signet first, and start with a small amount." })}
          </p>
          <label className="flex items-center gap-2 min-h-[44px] text-[13px] text-foreground cursor-pointer">
            <input ref={confirm} type="checkbox" data-testid="pj-receive-confirm-experimental" checked={understood} onChange={(e) => setUnderstood(e.target.checked)} className="accent-bitcoin size-4" />
            {t("wallet.payjoin.experimentalConfirm", { defaultValue: "I understand this is experimental" })}
          </label>
        </div>
      )}
      <div className="flex flex-wrap gap-2 pt-1">
        <button ref={accept} type="button" data-testid="pj-receive-accept" onClick={onAccept} disabled={warning && !understood}
          className="min-h-[44px] px-4 rounded-lg bg-bitcoin text-black text-[13px] font-medium hover:bg-bitcoin-hover transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default">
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
