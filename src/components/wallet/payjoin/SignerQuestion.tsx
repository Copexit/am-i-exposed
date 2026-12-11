"use client";

import { useId } from "react";
import { useTranslation } from "react-i18next";
import { SIGNER_DEVICES, type SignerDevice } from "@/lib/payjoin/signer";

/** Brand names stay as they are in every language; only the generic answers are translated. */
const BRAND: Partial<Record<SignerDevice, string>> = {
  ledger: "Ledger", coldcard: "Coldcard", jade: "Jade", keepkey: "KeepKey", keystone: "Keystone",
  passport: "Passport", seedsigner: "SeedSigner", trezor: "Trezor", bitbox02: "BitBox02",
};

export function useSignerName() {
  const { t } = useTranslation();
  return (d: SignerDevice) => BRAND[d]
    ?? (d === "software" ? t("wallet.payjoin.signer.software", { defaultValue: "Sparrow or other software" }) : t("wallet.payjoin.signer.other", { defaultValue: "Other" }));
}

/** "Which device signs for this wallet?": one tap answers it (remembered per wallet by the caller). */
export function SignerQuestion({ current, onChoose, onPayNormally, normalLabel, onCancel }: {
  current: SignerDevice | null;
  onChoose: (d: SignerDevice) => void;
  /** Leave Payjoin and pay normally without answering */
  onPayNormally: () => void;
  /** The leave-Payjoin button's text (default "Pay normally instead") */
  normalLabel?: string;
  /** Editing an earlier answer: keep it */
  onCancel?: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const name = useSignerName();
  return (
    <div role="group" aria-labelledby={`${id}-q`} data-testid="payjoin-signer" className="rounded-lg border border-hairline bg-surface-2/40 px-4 py-3 space-y-2.5">
      <div className="space-y-0.5">
        <p id={`${id}-q`} className="text-sm font-medium text-foreground">
          {t("wallet.payjoin.signer.title", { defaultValue: "Which device signs for this wallet?" })}
        </p>
        <p className="text-[13px] text-muted leading-relaxed">
          {t("wallet.payjoin.signer.help", { defaultValue: "Some devices cannot sign a Payjoin. Asked once per wallet and kept on this device only." })}
        </p>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {SIGNER_DEVICES.map((d, i) => (
          <button
            key={d}
            type="button"
            // Focus lands on the current answer, or the first device
            data-pj-focus={(current ? current === d : i === 0) ? "device" : undefined}
            aria-pressed={current === d}
            onClick={() => onChoose(d)}
            className={`h-9 px-3 rounded-md border text-[13px] whitespace-nowrap transition-colors cursor-pointer ${current === d ? "border-bitcoin/50 text-bitcoin bg-bitcoin/5" : "border-card-border text-foreground hover:border-bitcoin/50 hover:text-bitcoin"}`}
          >
            {name(d)}
          </button>
        ))}
        <button type="button" data-pj-focus="normal" onClick={onPayNormally} className="h-9 px-3 text-[13px] text-bitcoin hover:text-bitcoin-hover cursor-pointer whitespace-nowrap">
          {normalLabel ?? t("wallet.payjoin.payNormally", { defaultValue: "Pay normally instead" })}
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel} className="h-9 px-3 text-[13px] text-muted hover:text-foreground cursor-pointer">
            {t("common.cancel", { defaultValue: "Cancel" })}
          </button>
        )}
      </div>
    </div>
  );
}
