"use client";

import { useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { createLocalStorageStore } from "@/hooks/createLocalStorageStore";
import { isRelayUrl, RELAY_SETTING_KEY } from "@/lib/payjoin/relays";

const relayStore = createLocalStorageStore<string>(RELAY_SETTING_KEY, "", (raw) => raw, (v) => v);

/** "Payjoin relay": an optional https OHTTP relay used instead of the built-in ones (self-hosters). */
export function PayjoinRelaySetting() {
  const { t } = useTranslation();
  const saved = useSyncExternalStore(relayStore.subscribe, relayStore.getSnapshot, relayStore.getServerSnapshot);
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? saved;
  const invalid = value.trim() !== "" && !isRelayUrl(value);

  const commit = () => {
    if (draft === null || invalid) return;
    if (draft.trim()) relayStore.set(draft.trim());
    else relayStore.remove();
    setDraft(null);
  };

  return (
    <div className="border-t border-card-border pt-2 space-y-1">
      <label htmlFor="payjoin-relay" className="text-xs font-medium text-muted uppercase tracking-wider block">
        {t("wallet.payjoin.relaySetting", { defaultValue: "Payjoin relay" })}
      </label>
      <input
        id="payjoin-relay"
        type="url"
        inputMode="url"
        spellCheck={false}
        autoComplete="off"
        placeholder="https://"
        value={value}
        aria-invalid={invalid}
        aria-describedby="payjoin-relay-help"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter") commit(); }}
        className="w-full bg-surface-inset border border-card-border rounded-lg px-3 py-2 text-sm text-foreground font-mono placeholder:text-faint focus-visible:border-bitcoin"
      />
      <p id="payjoin-relay-help" className={`text-xs ${invalid ? "text-severity-critical" : "text-muted"}`}>
        {invalid
          ? t("wallet.payjoin.relaySettingInvalid", { defaultValue: "Enter an https:// address." })
          : t("wallet.payjoin.relaySettingHelp", { defaultValue: "Optional. Your own OHTTP relay for Payjoin payments, used instead of the built-in relays. Empty: a built-in relay is picked for each payment." })}
          {!invalid && <> {t("wallet.payjoin.relaySettingFirst", { defaultValue: "When set, it is always used first, and it must be a different server than the recipient's Payjoin directory." })}</>}
      </p>
    </div>
  );
}
