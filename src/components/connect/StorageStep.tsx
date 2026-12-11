"use client";

import { useEffect, useId, useState, useSyncExternalStore, type JSX, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Info, ShieldCheck } from "lucide-react";
import { addPasskey, enableLock, unlock, unlockWithPasskey, usePasskeys, useWalletLock } from "@/hooks/walletVault";
import { PasskeyError, passkeyPossible } from "@/lib/crypto/passkey";
import { noPrfMessage } from "@/components/history/UnlockWalletsPrompt";
import { WrongPasswordError } from "@/lib/crypto/envelope";
import { DamagedVaultError } from "@/lib/backup/wallet-vault";
import { useAnalysisSettings } from "@/hooks/useAnalysisSettings";
import { idbClear } from "@/lib/api/idb-cache";
import { inputClass, MIN_PASSWORD_LENGTH } from "@/components/settings/BackupExportDialog";
import { appLockStore } from "@/components/native/AppLock";
import { OPEN_SETTINGS_EVENT } from "@/components/native/SupportCard";
import type { StorageChoice } from "@/lib/connect/state";

// Inlined per module (see platform.ts)
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

/** Safari (any WebKit browser that is not Chrome, Firefox or Edge on iOS) outside a Home Screen web app: storage capped at 7 days without a visit. */
export function isSafariBrowser(ua: string, standalone: boolean): boolean {
  return !standalone && /AppleWebKit/.test(ua) && !/Chrome|CriOS|FxiOS|EdgiOS/.test(ua);
}

function safariHere(): boolean {
  if (IS_NATIVE || typeof navigator === "undefined") return false;
  const standalone = window.matchMedia?.("(display-mode: standalone)").matches === true ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return isSafariBrowser(navigator.userAgent, standalone);
}

const button = "w-full sm:w-auto inline-flex items-center justify-center min-h-[44px] rounded-lg px-5 text-sm font-semibold bg-bitcoin hover:bg-bitcoin-hover text-black transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none disabled:opacity-50 disabled:cursor-not-allowed";
const card = (on: boolean) => `block rounded-xl border p-3 ${on ? "border-bitcoin/60 bg-surface-inset" : "border-hairline"}`;
const radioRow = "flex items-center gap-3 min-h-[44px] cursor-pointer text-[15px] font-medium text-foreground";
const note = "text-[13px] text-muted leading-relaxed";

/** Step 5: where the wallet is kept. The lock work (turn on, unlock) happens here, before the scan starts. */
export function StorageStep({ onSubmit }: { onSubmit: (choice: StorageChoice) => void }): JSX.Element {
  const { t } = useTranslation();
  const id = useId();
  const lock = useWalletLock();
  const appLock = useSyncExternalStore(appLockStore.subscribe, appLockStore.getSnapshot, () => false);
  const [safari] = useState(safariHere);
  const { settings, update } = useAnalysisSettings();
  const cacheOff = !settings.enableCache;
  const [name, setName] = useState("");
  const [kind, setKind] = useState<StorageChoice["kind"]>("remember");
  const [encrypt, setEncrypt] = useState(true);
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"wrong" | "damaged" | "failed" | "passkey" | "passkey-add" | "no-prf" | "cache" | null>(null);
  const [canPasskey, setCanPasskey] = useState(false);
  const [withPasskey, setWithPasskey] = useState(true);
  /** Turning the lock on: lookups made before it leave the response cache too */
  const [clearCache, setClearCache] = useState(true);
  const keys = usePasskeys();
  useEffect(() => { void passkeyPossible().then(setCanPasskey); }, []);

  const web = !IS_NATIVE;
  const remember = kind === "remember";
  const newLock = web && remember && !lock.on && encrypt;
  const askUnlock = web && remember && lock.on && !lock.unlocked;
  const mismatch = newLock && pw2.length > 0 && pw !== pw2;
  const ready = newLock ? pw.length >= MIN_PASSWORD_LENGTH && pw === pw2 : askUnlock ? pw.length > 0 : true;

  const submit = async () => {
    if (busy || !ready) return;
    setBusy(true);
    setError(null);
    const label = remember ? name.trim() : "";
    try {
      if (newLock && !(await enableLock(pw))) throw new Error("enableLock");
      const cacheFailed = newLock && clearCache && !(await idbClear().then(() => true, () => false));
      if (newLock && canPasskey && withPasskey) {
        // The lock is on with the password either way; a passkey that did not take stays here to say so (Save again continues)
        const r = await addPasskey(pw, t("walletLock.passkeyLabel", { defaultValue: "Passkey" }));
        if (r !== "ok") {
          setError(r === "no-prf" ? "no-prf" : "passkey-add");
          setBusy(false);
          return;
        }
      }
      if (cacheFailed) {
        // The lock is on either way; Save again continues
        setError("cache");
        setBusy(false);
        return;
      }
      if (askUnlock) await unlock(pw);
      onSubmit(remember ? { kind: "remember", encrypt: web && (lock.on || encrypt), name: label } : { kind: "session", name: label });
    } catch (e) {
      setError(e instanceof WrongPasswordError ? "wrong" : e instanceof DamagedVaultError ? "damaged" : "failed");
      setBusy(false);
    }
  };

  const submitWithPasskey = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await unlockWithPasskey();
      onSubmit({ kind: "remember", encrypt: true, name: name.trim() });
    } catch (e) {
      setError(e instanceof PasskeyError ? "passkey" : e instanceof DamagedVaultError ? "damaged" : "failed");
      setBusy(false);
      document.getElementById(`${id}-unlock-pw`)?.focus();
    }
  };

  const passwordField = (label: string, value: string, set: (v: string) => void, extra: { autoComplete: string; invalid?: boolean; id?: string }): ReactNode => (
    <label className="block space-y-1">
      <span className="text-[13px] text-muted">{label}</span>
      <input id={extra.id} type="password" value={value} autoComplete={extra.autoComplete} aria-invalid={extra.invalid || undefined}
        onChange={(e) => { set(e.target.value); setError(null); }} className={`${inputClass} min-h-[44px]`} />
    </label>
  );

  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void submit(); }} aria-busy={busy}>
      {/* A name is kept only with a remembered wallet */}
      {remember && (
        <label className="block space-y-1">
          <span className="text-[13px] text-muted">{t("connect.storage.name", { defaultValue: "Name (optional)" })}</span>
          <input type="text" value={name} maxLength={40} onChange={(e) => setName(e.target.value.slice(0, 40))}
            placeholder={t("connect.storage.namePlaceholder", { defaultValue: "My Coldcard" })} className={`${inputClass} min-h-[44px]`} />
        </label>
      )}

      <span id={`${id}-group`} className="sr-only">{t("connect.storage.title", { defaultValue: "Keep this wallet?" })}</span>
      <div role="radiogroup" aria-labelledby={`${id}-group`} className="space-y-2">
        <div className={card(remember)}>
          <label className={radioRow}>
            <input type="radio" name={`${id}-kind`} checked={remember} onChange={() => setKind("remember")} className="accent-bitcoin w-4 h-4" />
            {web
              ? t("connect.storage.remember", { defaultValue: "Remember on this device" })
              : t("connect.storage.rememberApp", { defaultValue: "Remember in this app" })}
          </label>
          {remember && (
            <div className="pl-7 pb-1 space-y-3">
              {web ? (
                <>
                  {!lock.on && (
                    <label className="flex items-center gap-3 min-h-[44px] cursor-pointer text-sm text-foreground">
                      <input type="checkbox" checked={encrypt} onChange={(e) => { setEncrypt(e.target.checked); setError(null); }} className="accent-bitcoin w-4 h-4" />
                      {t("connect.storage.encrypt", { defaultValue: "Encrypt with a password" })}
                    </label>
                  )}
                  {newLock && (
                    <div className="space-y-2">
                      {passwordField(t("backup.password", { defaultValue: "Password" }), pw, setPw, { autoComplete: "new-password" })}
                      {passwordField(t("backup.passwordRepeat", { defaultValue: "Repeat the password" }), pw2, setPw2, { autoComplete: "new-password", invalid: mismatch })}
                      <p aria-live="polite" className={mismatch ? "text-[13px] text-severity-critical" : note}>
                        {mismatch
                          ? t("backup.passwordMismatch", { defaultValue: "The passwords do not match." })
                          : pw.length > 0 && pw.length < MIN_PASSWORD_LENGTH
                            ? t("backup.passwordMin", { min: MIN_PASSWORD_LENGTH, defaultValue: "At least {{min}} characters" })
                            : null}
                      </p>
                      <label className="flex items-center gap-3 min-h-[44px] cursor-pointer text-sm text-foreground">
                        <input type="checkbox" checked={clearCache} onChange={(e) => setClearCache(e.target.checked)} className="accent-bitcoin w-4 h-4" />
                        {t("walletLock.clearCache", { defaultValue: "Also clear the response cache" })}
                      </label>
                      {canPasskey && (
                        <label className="flex items-center gap-3 min-h-[44px] cursor-pointer text-sm text-foreground">
                          <input type="checkbox" checked={withPasskey} onChange={(e) => setWithPasskey(e.target.checked)} className="accent-bitcoin w-4 h-4" />
                          {t("connect.storage.passkey", { defaultValue: "Also unlock with a passkey" })}
                        </label>
                      )}
                    </div>
                  )}
                  {lock.on && lock.unlocked && <p className="text-sm text-foreground">{t("connect.storage.underLock", { defaultValue: "Saved under your wallet lock." })}</p>}
                  {askUnlock && passwordField(t("connect.storage.lockPassword", { defaultValue: "Wallet lock password" }), pw, setPw, { autoComplete: "current-password", invalid: error === "wrong", id: `${id}-unlock-pw` })}
                  {askUnlock && keys.length > 0 && (
                    <button type="button" onClick={() => void submitWithPasskey()} disabled={busy}
                      className="min-h-[44px] px-1 -mx-1 text-sm text-bitcoin hover:underline underline-offset-4 cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none rounded disabled:opacity-50">
                      {t("walletLock.unlockPasskey", { defaultValue: "Unlock with passkey" })}
                    </button>
                  )}
                  {(lock.on || encrypt) ? (
                    <p className={note}>{t("connect.storage.encryptedNote", { defaultValue: "Encrypted with your password. While unlocked, the key stays in this tab's memory and cannot be copied out, but code running on this page can still use it. Reloading the page locks it again." })}</p>
                  ) : (
                    <p className={note}>{t("connect.storage.clearWarning", { defaultValue: "Anyone using this browser profile can open this wallet and see its addresses and balance." })}</p>
                  )}
                </>
              ) : (
                <>
                  <p className={note}>{t("connect.storage.appStore", { defaultValue: "Stored in the app's encrypted store." })}</p>
                  {appLock ? (
                    <p className="flex items-center gap-1.5 text-sm text-severity-good"><ShieldCheck size={14} aria-hidden="true" />{t("connect.storage.appLockOn", { defaultValue: "App lock: on" })}</p>
                  ) : (
                    <div className="space-y-1">
                      <p className={note}>{t("connect.storage.appLockOff", { defaultValue: "App lock: off. Anyone who can open this app sees this wallet." })}</p>
                      <button type="button" onClick={() => window.dispatchEvent(new Event(OPEN_SETTINGS_EVENT))}
                        className="min-h-[44px] px-1 -mx-1 text-sm text-bitcoin hover:underline underline-offset-4 cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none rounded">
                        {t("connect.storage.turnOnAppLock", { defaultValue: "Turn on app lock" })}
                      </button>
                    </div>
                  )}
                </>
              )}
              {cacheOff && (
                <div className="space-y-1">
                  <p className={note}>{t("connect.storage.cacheOff", { defaultValue: "Saved wallets need 'Persist cache' for instant reopening; it is off, so each open rescans." })}</p>
                  <button type="button" onClick={() => update({ enableCache: true })}
                    className="min-h-[44px] px-1 -mx-1 text-sm text-bitcoin hover:underline underline-offset-4 cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none rounded">
                    {t("connect.storage.turnOnCache", { defaultValue: "Turn on Persist cache" })}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        <div className={card(!remember)}>
          <label className={radioRow}>
            <input type="radio" name={`${id}-kind`} checked={!remember} onChange={() => { setKind("session"); setError(null); }} className="accent-bitcoin w-4 h-4" />
            {t("connect.storage.session", { defaultValue: "Only this session" })}
          </label>
          <p className={`pl-7 ${note}`}>{t("connect.storage.sessionNote", { defaultValue: "Closing or reloading this tab forgets the wallet." })}</p>
        </div>
      </div>

      {safari && (
        <p className={`flex gap-1.5 ${note}`}>
          <Info size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
          <span>{t("connect.storage.safariNote", { defaultValue: "Safari deletes this site's stored data after 7 days without a visit. To keep this wallet longer, use the app or add this site to the Home Screen." })}</span>
        </p>
      )}

      {error && (
        <p role="alert" className="text-[13px] text-severity-critical">
          {error === "wrong"
            ? t("backup.wrongPassword", { defaultValue: "Wrong password. Try again." })
            : error === "damaged"
              ? t("walletLock.damaged", { defaultValue: "The wallet lock data is damaged. \"Forgot password\" in the settings resets it." })
              : error === "passkey"
                ? t("walletLock.passkeyFailed", { defaultValue: "Passkey unlock did not work. Use the password." })
                : error === "no-prf"
                  ? noPrfMessage(t)
                  : error === "cache"
                    ? t("walletLock.clearCacheFailed", { defaultValue: "The response cache could not be cleared. Clear it under API Cache in the settings." })
                    : error === "passkey-add"
                      ? t("walletLock.passkeyAddFailed", { defaultValue: "The passkey could not be added. The password still works." })
                      : t("walletLock.failed", { defaultValue: "The wallet lock could not be updated. Browser storage may be full." })}
        </p>
      )}

      <div className="flex justify-end">
        <button type="submit" disabled={!ready || busy} className={button}>
          {remember ? t("connect.storage.save", { defaultValue: "Save and sync" }) : t("connect.storage.sync", { defaultValue: "Sync" })}
        </button>
      </div>
    </form>
  );
}
