"use client";

import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Lock, LockOpen } from "lucide-react";
import { useBookmarks } from "@/hooks/useBookmarks";
import {
  addPasskey, disableLock, enableLock, forgetLockedWallets, lockNow, removePasskey, sealPassPending, usePasskeys, useWalletLock,
} from "@/hooks/walletVault";
import { passkeyPossible } from "@/lib/crypto/passkey";
import { WrongPasswordError } from "@/lib/crypto/envelope";
import { idbClear } from "@/lib/api/idb-cache";
import { UnlockWalletsPrompt, noPrfMessage } from "@/components/history/UnlockWalletsPrompt";
import { MIN_PASSWORD_LENGTH, inputClass } from "./BackupExportDialog";
// Inlined per module, not imported: Turbopack folds the env check here
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

/** Shown after an import that left wallet bookmarks out because of the lock. */
export const skippedMessage = (t: TFunction, count: number) =>
  t("walletLock.importSkipped", { count, defaultValue: "{{count}} wallet bookmarks skipped: with the wallet lock on, wallets are restored only from a full backup while the lock is unlocked, and locked ones only when the backup holds this same lock." });

type Mode = "idle" | "enable" | "unlock" | "disable" | "forgot" | "passkey";

/** Storage events: another tab finishing (or leaving) a sealing pass updates the note here */
const subscribeStorage = (cb: () => void) => { window.addEventListener("storage", cb); return () => window.removeEventListener("storage", cb); };

/** "Lock saved wallets with a password": turn on/off, unlock, lock now, forgot password, passkeys (web). */
export function WalletLockSettings() {
  const { t, i18n } = useTranslation();
  const id = useId();
  const { bookmarks } = useBookmarks();
  const { on, unlocked } = useWalletLock();
  const [mode, setMode] = useState<Mode>("idle");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [error, setError] = useState<"wrong" | "failed" | "passkey-add" | null>(null);
  const [busy, setBusy] = useState(false);
  /** Enable: also delete the response cache (past lookups of the wallets' addresses, kept in clear) */
  const [clearCache, setClearCache] = useState(true);
  const [clearCacheFailed, setClearCacheFailed] = useState(false);
  const pending = useSyncExternalStore(subscribeStorage, sealPassPending, () => false);
  const keys = usePasskeys();
  const [canPasskey, setCanPasskey] = useState(false);
  /** The last added passkey had no PRF: no wrap stored, the message stays until the next action */
  const [noPrf, setNoPrf] = useState(false);
  useEffect(() => { void passkeyPossible().then(setCanPasskey); }, []);
  const lockedCount = bookmarks.filter((b) => b.locked === true).length;
  const plainCount = bookmarks.filter((b) => b.type === "wallet" && b.locked !== true).length;

  const go = (m: Mode) => { setMode(m); setPw(""); setPw2(""); setError(null); if (m !== "idle") setNoPrf(false); };
  /** `action` returns true when done, false or an error kind when not */
  const run = async (action: () => Promise<boolean | "passkey-add">) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNoPrf(false);
    try {
      const r = await action();
      if (r === true) go("idle");
      else setError(r || "failed");
    } catch (e) {
      setError(e instanceof WrongPasswordError ? "wrong" : "failed");
    }
    setBusy(false);
  };

  // Apps: the whole store is encrypted (and the app lock gates it), so this browser-storage lock
  // only shows to turn off or unlock a lock that already exists (e.g. restored from a backup)
  if (IS_NATIVE && !on) return null;

  const tooShort = pw.length < MIN_PASSWORD_LENGTH;
  const mismatch = pw2.length > 0 && pw !== pw2;
  const btn = "text-[11px] min-h-[44px] px-2 rounded-lg border border-card-border hover:border-muted/50 text-muted hover:text-foreground transition-colors cursor-pointer";
  const formBox = "rounded-lg border border-card-border bg-surface-elevated p-3 space-y-2 text-xs";
  const actions = (submitLabel: string, disabled: boolean, danger = false) => (
    <div className="flex justify-end gap-3">
      <button type="button" onClick={() => go("idle")} disabled={busy} className="text-muted hover:text-foreground cursor-pointer min-h-[44px] disabled:opacity-40">
        {t("wallet.bookmark.cancel", { defaultValue: "Cancel" })}
      </button>
      <button type="submit" disabled={busy || disabled} data-testid="wallet-lock-submit"
        className={`${danger ? "text-severity-critical" : "text-bitcoin hover:text-bitcoin-hover"} font-medium cursor-pointer min-h-[44px] disabled:opacity-40 disabled:cursor-not-allowed`}>
        {busy ? t("backup.encrypting", { defaultValue: "Encrypting..." }) : submitLabel}
      </button>
    </div>
  );
  const errorLine = (
    <p id={`${id}-err`} role="alert" className="text-severity-critical empty:hidden">
      {error === "wrong" && t("backup.wrongPassword", { defaultValue: "Wrong password. Try again." })}
      {error === "failed" && t("walletLock.failed", { defaultValue: "The wallet lock could not be updated. Browser storage may be full." })}
      {error === "passkey-add" && t("walletLock.passkeyAddFailed", { defaultValue: "The passkey could not be added. The password still works." })}
    </p>
  );
  const passkeyScope = <p className="text-muted leading-relaxed">{t("walletLock.passkeyScope", { defaultValue: "A passkey unlocks the same encrypted data as the password. It does not make the unlocked wallet safer: while unlocked, code running on this page can use the key." })}</p>;
  const notes = (
    <ul className="space-y-1 text-muted list-disc pl-4 leading-relaxed">
      <li>{t("connect.storage.encryptedNote", { defaultValue: "Encrypted with your password. While unlocked, the key stays in this tab's memory and cannot be copied out, but code running on this page can still use it. Reloading the page locks it again." })}</li>
      <li>{t("walletLock.noRecovery", { defaultValue: "The password cannot be recovered. Without it, locked wallet bookmarks can only be deleted." })}</li>
      <li>{t("walletLock.scope", { defaultValue: "The lock protects the keys from anyone reading this browser's storage. It does not protect against malware on this device." })}</li>
    </ul>
  );

  return (
    <div className="border-t border-card-border pt-3 space-y-2" data-testid="wallet-lock-settings">
      <p className="flex items-center gap-1.5 text-sm text-foreground">
        {on ? <Lock size={12} className="text-bitcoin" aria-hidden="true" /> : <LockOpen size={12} aria-hidden="true" />}
        {t("walletLock.title", { defaultValue: "Lock saved wallets with a password" })}
      </p>
      <p className="text-[11px] text-muted/70" data-testid="wallet-lock-status">
        {!on
          ? t("walletLock.statusOff", { defaultValue: "Off: wallet bookmarks (keys, names, fingerprints) and their saved scans are stored unencrypted in this browser." })
          : unlocked
            ? t("walletLock.statusUnlocked", { defaultValue: "On, unlocked in this tab until a reload or \"Lock now\"." })
            : t("walletLock.statusLocked", { defaultValue: "On: the keys, names, fingerprints, signer answers and saved scans of wallet bookmarks are encrypted. The password is asked before a locked wallet opens." })}
        {on && plainCount > 0 && ` ${t("walletLock.notLocked", { count: plainCount, defaultValue: "{{count}} wallet bookmarks are not locked yet. Unlock to lock them." })}`}
      </p>
      {on && !busy && pending && (
        <p role="status" className="text-[11px] text-severity-medium" data-testid="wallet-lock-seal-pending">
          {t("walletLock.sealPending", { defaultValue: "Some saved data could not be encrypted yet. Unlock again to finish." })}
        </p>
      )}
      {clearCacheFailed && (
        <p role="alert" className="text-[11px] text-severity-medium" data-testid="wallet-lock-clear-cache-failed">
          {t("walletLock.clearCacheFailed", { defaultValue: "The response cache could not be cleared. Clear it under API Cache in the settings." })}
        </p>
      )}

      {mode === "idle" && (
        <div className="flex flex-wrap gap-2">
          {!on && <button type="button" className={btn} onClick={() => go("enable")} data-testid="wallet-lock-enable">{t("walletLock.turnOn", { defaultValue: "Turn on" })}</button>}
          {on && !unlocked && <button type="button" className={btn} onClick={() => go("unlock")}>{t("walletLock.unlock", { defaultValue: "Unlock" })}</button>}
          {on && unlocked && <button type="button" className={btn} onClick={lockNow} data-testid="wallet-lock-now">{t("walletLock.lockNow", { defaultValue: "Lock now" })}</button>}
          {on && <button type="button" className={btn} onClick={() => go("disable")}>{t("walletLock.turnOff", { defaultValue: "Turn off" })}</button>}
          {on && !unlocked && <button type="button" className={`${btn} hover:text-severity-critical`} onClick={() => go("forgot")}>{t("walletLock.forgot", { defaultValue: "Forgot password" })}</button>}
          {on && unlocked && canPasskey && <button type="button" className={btn} onClick={() => go("passkey")} data-testid="wallet-lock-add-passkey">{t("walletLock.addPasskey", { defaultValue: "Add a passkey" })}</button>}
        </div>
      )}

      {noPrf && <p role="status" className="text-[11px] text-severity-medium" data-testid="wallet-lock-passkey-no-prf">{noPrfMessage(t)}</p>}

      {!IS_NATIVE && on && keys.length > 0 && (mode === "idle" || mode === "passkey") && (
        <div className="space-y-1 text-xs">
          <p className="text-muted">{t("walletLock.passkeys", { defaultValue: "Passkeys" })}</p>
          <ul className="space-y-1" data-testid="wallet-lock-passkeys">
            {keys.map((k) => {
              const date = new Date(k.createdAt).toLocaleDateString(i18n.language);
              return (
                <li key={k.credId} className="flex items-center justify-between gap-2 min-h-[44px]">
                  <span className="text-foreground">{k.label} <span className="text-muted">· {date}</span></span>
                  {/* The wrap is rewritten under the data key, so only while unlocked */}
                  {unlocked && (
                    <button type="button" className={btn} disabled={busy} onClick={() => void run(async () => (await removePasskey(k.credId)) === "ok")}
                      aria-label={t("walletLock.removePasskeyAria", { label: k.label, date, defaultValue: "Remove {{label}}, added {{date}}" })}>
                      {t("walletLock.removePasskey", { defaultValue: "Remove" })}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          {mode !== "passkey" && passkeyScope}
          {mode === "idle" && errorLine}
        </div>
      )}

      {mode === "unlock" && <UnlockWalletsPrompt onUnlocked={() => go("idle")} onCancel={() => go("idle")} />}

      {mode === "enable" && (
        <form className={formBox} aria-label={t("walletLock.title", { defaultValue: "Lock saved wallets with a password" })} aria-busy={busy}
          onKeyDown={(e) => { if (e.key === "Escape" && !busy) { e.stopPropagation(); go("idle"); } }}
          onSubmit={(e) => {
            e.preventDefault();
            if (tooShort || pw !== pw2) return;
            void run(async () => {
              const ok = await enableLock(pw);
              if (ok && clearCache) setClearCacheFailed(await idbClear().then(() => false, () => true));
              return ok;
            });
          }}>
          <label className="block space-y-1">
            <span className="text-muted">{t("backup.password", { defaultValue: "Password" })}</span>
            <input type="password" autoComplete="new-password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)}
              aria-describedby={`${id}-hint`} className={inputClass} data-testid="wallet-lock-password" />
          </label>
          <label className="block space-y-1">
            <span className="text-muted">{t("backup.passwordRepeat", { defaultValue: "Repeat the password" })}</span>
            <input type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)}
              aria-invalid={mismatch || undefined} className={inputClass} data-testid="wallet-lock-password-repeat" />
          </label>
          <p id={`${id}-hint`} aria-live="polite" className={mismatch ? "text-severity-critical" : "text-muted"}>
            {mismatch
              ? t("backup.passwordMismatch", { defaultValue: "The passwords do not match." })
              : t("backup.passwordMin", { min: MIN_PASSWORD_LENGTH, defaultValue: "At least {{min}} characters" })}
          </p>
          <label className="flex items-center gap-2 min-h-[44px] cursor-pointer">
            <input type="checkbox" checked={clearCache} onChange={(e) => setClearCache(e.target.checked)} className="accent-bitcoin" data-testid="wallet-lock-clear-cache" />
            <span className="text-muted">{t("walletLock.clearCache", { defaultValue: "Also clear the response cache" })}</span>
          </label>
          {notes}
          {errorLine}
          {actions(t("walletLock.turnOn", { defaultValue: "Turn on" }), tooShort || pw !== pw2)}
        </form>
      )}

      {mode === "passkey" && (
        <form className={formBox} aria-label={t("walletLock.addPasskey", { defaultValue: "Add a passkey" })} aria-busy={busy}
          onKeyDown={(e) => { if (e.key === "Escape" && !busy) { e.stopPropagation(); go("idle"); } }}
          onSubmit={(e) => {
            e.preventDefault();
            if (!pw) return;
            void run(async () => {
              const r = await addPasskey(pw, t("walletLock.passkeyLabel", { defaultValue: "Passkey" }));
              if (r === "no-prf") setNoPrf(true);
              // no-prf ends the flow (the password lock stands); "locked" = the tab locked meanwhile
              return r === "ok" || r === "no-prf" ? true : r === "locked" ? false : "passkey-add";
            });
          }}>
          <label className="block space-y-1">
            <span className="block text-muted leading-relaxed">{t("walletLock.addPasskeyHint", { defaultValue: "Enter the wallet lock password, then create the passkey." })}</span>
            <input type="password" autoComplete="current-password" autoFocus value={pw} onChange={(e) => { setPw(e.target.value); setError(null); }}
              aria-invalid={error === "wrong" || undefined} aria-describedby={`${id}-err`} className={inputClass} data-testid="wallet-lock-password" />
          </label>
          {passkeyScope}
          {errorLine}
          {actions(t("walletLock.addPasskey", { defaultValue: "Add a passkey" }), !pw)}
        </form>
      )}

      {mode === "disable" && (
        <form className={formBox} aria-label={t("walletLock.turnOff", { defaultValue: "Turn off" })} aria-busy={busy}
          onKeyDown={(e) => { if (e.key === "Escape" && !busy) { e.stopPropagation(); go("idle"); } }}
          onSubmit={(e) => { e.preventDefault(); if (pw) void run(() => disableLock(pw)); }}>
          <label className="block space-y-1">
            <span className="block text-muted leading-relaxed">{t("walletLock.disableHint", { defaultValue: "Enter the password. The keys are then stored unencrypted again." })}</span>
            <input type="password" autoComplete="current-password" autoFocus value={pw} onChange={(e) => { setPw(e.target.value); setError(null); }}
              aria-invalid={error === "wrong" || undefined} aria-describedby={`${id}-err`} className={inputClass} data-testid="wallet-lock-password" />
          </label>
          {errorLine}
          {actions(t("walletLock.turnOff", { defaultValue: "Turn off" }), !pw)}
        </form>
      )}

      {mode === "forgot" && (
        <form className={formBox} aria-label={t("walletLock.forgot", { defaultValue: "Forgot password" })}
          onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); go("idle"); } }}
          onSubmit={(e) => { e.preventDefault(); void forgetLockedWallets(); go("idle"); }}>
          <p className="text-foreground leading-relaxed">
            {t("walletLock.forgotConfirm", { count: lockedCount, defaultValue: "Delete the wallet lock, the {{count}} locked wallet bookmarks and their encrypted saved scans (with their labels)? Their keys cannot be recovered. Other bookmarks and saved graphs are kept." })}
          </p>
          {actions(t("walletLock.forgotDelete", { defaultValue: "Delete" }), false, true)}
        </form>
      )}
    </div>
  );
}
