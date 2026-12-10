"use client";

import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Lock } from "lucide-react";
import { unlock, unlockWithPasskey, usePasskeys } from "@/hooks/walletVault";
import { WrongPasswordError } from "@/lib/crypto/envelope";
import { DamagedVaultError } from "@/lib/backup/wallet-vault";
import { PasskeyError, canSignalUnknownPasskey } from "@/lib/crypto/passkey";
import { inputClass } from "@/components/settings/BackupExportDialog";
// Inlined per module (see platform.ts)
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

/** A new passkey without PRF: no wrap was stored. Where the browser cannot signal the credential as unused, says to delete it by hand. */
export const noPrfMessage = (t: TFunction): string =>
  t("walletLock.passkeyNoPrf", { defaultValue: "This passkey cannot unlock wallets here (its password manager does not support it). The password still works." }) +
  (canSignalUnknownPasskey() ? "" : " " + t("walletLock.passkeyDeleteHint", { defaultValue: "Delete \"am-i.exposed wallet lock\" from the password manager." }));

/** Password prompt for the wallet key lock, with "Unlock with passkey" when the vault has passkeys (web). `onUnlocked` runs once the vault is open in this tab. */
export function UnlockWalletsPrompt({ onUnlocked, onCancel }: { onUnlocked: () => void; onCancel: () => void }) {
  const { t } = useTranslation();
  const id = useId();
  const [pw, setPw] = useState("");
  const [error, setError] = useState<"wrong" | "damaged" | "failed" | "passkey" | null>(null);
  const [busy, setBusy] = useState(false);
  const pwRef = useRef<HTMLInputElement>(null);
  const keys = usePasskeys();
  const withPasskey = !IS_NATIVE && keys.length > 0;

  const submit = async () => {
    if (!pw || busy) return;
    setBusy(true);
    setError(null);
    try {
      await unlock(pw);
      onUnlocked();
    } catch (e) {
      setError(e instanceof WrongPasswordError ? "wrong" : e instanceof DamagedVaultError ? "damaged" : "failed");
      setBusy(false);
    }
  };

  const submitPasskey = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await unlockWithPasskey();
      onUnlocked();
    } catch (e) {
      // Cancelled, no PRF result, bad tag: the password field is the way in
      setError(e instanceof PasskeyError ? "passkey" : e instanceof DamagedVaultError ? "damaged" : "failed");
      setBusy(false);
      pwRef.current?.focus();
    }
  };

  return (
    <form
      role="group"
      aria-labelledby={`${id}-title`}
      aria-busy={busy}
      data-testid="unlock-wallets-prompt"
      className="rounded-lg border border-card-border bg-surface-elevated p-3 space-y-2 text-xs"
      onKeyDown={(e) => { if (e.key === "Escape" && !busy) { e.stopPropagation(); onCancel(); } }}
      onSubmit={(e) => { e.preventDefault(); void submit(); }}
    >
      <p id={`${id}-title`} className="flex gap-1.5 font-medium text-foreground">
        <Lock size={13} className="text-bitcoin shrink-0 mt-px" aria-hidden="true" />
        {t("walletLock.unlockTitle", { defaultValue: "Saved wallet keys are locked" })}
      </p>
      <label className="block space-y-1">
        <span className="block text-muted leading-relaxed">{t("walletLock.unlockHint", { defaultValue: "Enter the wallet lock password. They stay unlocked in this tab until a reload or \"Lock now\"." })}</span>
        <input ref={pwRef} type="password" autoComplete="current-password" autoFocus value={pw}
          onChange={(e) => { setPw(e.target.value); setError(null); }}
          aria-invalid={error === "wrong" || undefined} aria-describedby={`${id}-err`}
          className={inputClass} data-testid="unlock-wallets-password" />
      </label>
      <p id={`${id}-err`} role="alert" className="text-severity-critical empty:hidden">
        {error === "wrong" && t("backup.wrongPassword", { defaultValue: "Wrong password. Try again." })}
        {error === "damaged" && t("walletLock.damaged", { defaultValue: "The wallet lock data is damaged. \"Forgot password\" in the settings resets it." })}
        {error === "failed" && t("walletLock.failed", { defaultValue: "The wallet lock could not be updated. Browser storage may be full." })}
        {error === "passkey" && t("walletLock.passkeyFailed", { defaultValue: "Passkey unlock did not work. Use the password." })}
      </p>
      <div className="flex justify-end gap-3">
        {withPasskey && (
          <button type="button" onClick={() => void submitPasskey()} disabled={busy} data-testid="unlock-wallets-passkey"
            className="mr-auto text-bitcoin hover:text-bitcoin-hover font-medium cursor-pointer min-h-[44px] px-1 disabled:opacity-40">
            {t("walletLock.unlockPasskey", { defaultValue: "Unlock with passkey" })}
          </button>
        )}
        <button type="button" onClick={onCancel} disabled={busy} className="text-muted hover:text-foreground cursor-pointer min-h-[44px] px-1 disabled:opacity-40">
          {t("wallet.bookmark.cancel", { defaultValue: "Cancel" })}
        </button>
        <button type="submit" disabled={busy || !pw} data-testid="unlock-wallets-submit"
          className="text-bitcoin hover:text-bitcoin-hover font-medium cursor-pointer min-h-[44px] px-1 disabled:opacity-40 disabled:cursor-not-allowed">
          {busy ? t("walletLock.unlocking", { defaultValue: "Unlocking..." }) : t("walletLock.unlock", { defaultValue: "Unlock" })}
        </button>
      </div>
    </form>
  );
}
