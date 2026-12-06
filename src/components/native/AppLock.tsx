"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Lock, Trash2 } from "lucide-react";
import { createLocalStorageStore } from "@/hooks/createLocalStorageStore";
import {
  APP_LOCK_KEY,
  confirmDialog,
  openStore,
  setStoreProtection,
  showNativeWindow,
  verifyUnlock,
  wipeNativeData,
} from "@/lib/platform";
import { migrateToStore } from "@/lib/store-migration";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_MOBILE_APP = process.env.NEXT_PUBLIC_DESKTOP === "1" && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";

/** App lock on (native). Desktop: on exactly while a passphrase protects the store. */
export const appLockStore = createLocalStorageStore<boolean>(APP_LOCK_KEY, false, (raw) => raw === "1", (v) => (v ? "1" : ""));
/** Minutes without input before the app locks; 0 = never (Android still locks in the background). */
const lockMinutesStore = createLocalStorageStore<number>("ami-app-lock-minutes", 5, (raw) => Number(raw) || 0, String);
const MINUTE_CHOICES = [1, 5, 15, 60, 0] as const;
const MIN_PASSPHRASE = 8;
const ACTIVITY = ["pointerdown", "keydown", "wheel", "touchstart", "mousemove"] as const;

/**
 * Android: a biometric / device credential prompt can send the app to the background
 * (the credential screen is another activity); that is not leaving the app.
 */
let prompting = 0;
async function whilePrompting<T>(fn: () => Promise<T>): Promise<T> {
  prompting++;
  try {
    return await fn();
  } finally {
    // The return to the foreground arrives after the result
    setTimeout(() => prompting--, 1000);
  }
}

const inputClass =
  "w-full bg-surface-inset border border-card-border rounded-lg px-3 py-2.5 text-sm text-foreground placeholder:text-muted/70 focus-visible:border-bitcoin/50";
const buttonClass = "w-full rounded-lg bg-bitcoin px-4 min-h-[44px] text-sm font-semibold text-black disabled:opacity-50 cursor-pointer";

type Phase =
  | { s: "opening" }
  /** Desktop passphrase: unlock an existing store, or create one (no OS keychain) */
  | { s: "passphrase"; create: boolean }
  /** Android: the prompt was dismissed */
  | { s: "auth" }
  | { s: "failed"; code: string }
  | { s: "open" };

/** Wipe all data behind a confirmation, then back to the first-run state. */
async function confirmAndWipe(message: string, title: string): Promise<void> {
  if (!(await confirmDialog(message, title))) return;
  await wipeNativeData();
  window.location.replace("/");
}

/**
 * Native builds: renders the app only once the encrypted store is open (its data is
 * read synchronously during render), migrates the old web storage once, and covers
 * the app with the lock screen when the app lock is on and it locks.
 */
export function AppLockGate({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<Phase>({ s: "opening" });
  const [error, setError] = useState("");
  const [locked, setLocked] = useState(false);
  const lockOn = useSyncExternalStore(appLockStore.subscribe, appLockStore.getSnapshot, () => false);
  const minutes = useSyncExternalStore(lockMinutesStore.subscribe, lockMinutesStore.getSnapshot, () => 5);
  const title = t("native.lock.prompt", { defaultValue: "Unlock am-i.exposed" });

  // The latest language for the prompt, without reopening the store when it changes
  const live = useRef({ t, title });
  useEffect(() => {
    live.current = { t, title };
  });

  const open = useCallback(
    (passphrase?: string) =>
      openStore({ passphrase, title: live.current.title })
        .then(async (mode) => {
          setError("");
          // Desktop: the lock follows the key protection (a passphrase-only store on Linux without a keychain)
          if (!IS_MOBILE_APP) appLockStore.set(mode === "passphrase");
          await migrateToStore().catch(() => { /* retried at the next start */ });
          setPhase({ s: "open" });
        })
        .catch((e: unknown) => {
          const code = e instanceof Error ? e.message : String(e);
          if (code === "passphrase" || code === "no-keyring") setPhase({ s: "passphrase", create: code === "no-keyring" });
          else if (code === "wrong-key" && passphrase !== undefined) setError(live.current.t("native.lock.wrong", { defaultValue: "Wrong passphrase" }));
          else if (code === "auth") setPhase({ s: "auth" });
          else setPhase({ s: "failed", code });
        }),
    [],
  );

  useEffect(() => {
    void showNativeWindow();
    void open();
  }, [open]);

  // A hidden login start (tray watch) cannot open a store that needs the user: show the window
  useEffect(() => {
    if (phase.s !== "opening" && phase.s !== "open") void showNativeWindow({ force: true });
  }, [phase.s]);

  // Idle timer and (Android) background lock, only while the lock is on
  useEffect(() => {
    if (phase.s !== "open" || !lockOn) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      if (minutes > 0) timer = setTimeout(() => setLocked(true), minutes * 60_000);
    };
    const onHidden = () => {
      if (document.visibilityState === "hidden" && IS_MOBILE_APP && prompting === 0) setLocked(true);
    };
    arm();
    for (const ev of ACTIVITY) window.addEventListener(ev, arm, { passive: true });
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      clearTimeout(timer);
      for (const ev of ACTIVITY) window.removeEventListener(ev, arm);
      document.removeEventListener("visibilitychange", onHidden);
    };
  }, [phase.s, lockOn, minutes]);

  // Nothing about the open view in the window title while locked
  useEffect(() => {
    if (!locked) return;
    const before = document.title;
    document.title = "am-i.exposed";
    return () => { document.title = before; };
  }, [locked]);

  const unlock = async (passphrase?: string) => {
    setError("");
    if (await whilePrompting(() => verifyUnlock({ passphrase, title }))) setLocked(false);
    else if (!IS_MOBILE_APP) setError(t("native.lock.wrong", { defaultValue: "Wrong passphrase" }));
  };

  if (phase.s === "open") {
    return (
      <>
        {/* Kept mounted (the open scan survives), but unreachable while locked */}
        <div style={{ display: "contents" }} inert={locked} aria-hidden={locked || undefined}>
          {children}
        </div>
        {locked && <LockScreen auto error={error} onSubmit={(p) => void unlock(p)} />}
      </>
    );
  }
  if (phase.s === "opening") return <div className="fixed inset-0 bg-background" aria-busy="true" />;
  if (phase.s === "failed") return <FailedScreen code={phase.code} onRetry={() => void open()} />;
  return <LockScreen error={error} create={phase.s === "passphrase" && phase.create} onSubmit={(p) => void open(p)} />;
}

function AppMark() {
  return (
    <span className="relative mx-auto block size-14" aria-hidden="true">
      {/* eslint-disable-next-line @next/next/no-img-element -- static export, local SVG */}
      <img src="/icon.svg" alt="" width={56} height={56} className="rounded-2xl" />
      <span className="absolute -right-1.5 -bottom-1.5 grid size-6 place-items-center rounded-full border-2 border-background bg-surface-2 text-foreground">
        <Lock size={12} />
      </span>
    </span>
  );
}

/** Calm full-window lock screen: no content of the app, only the way back in. */
function LockScreen({ error, create = false, auto = false, onSubmit }: { error: string; create?: boolean; auto?: boolean; onSubmit: (passphrase?: string) => void }) {
  const { t } = useTranslation();
  const [pass, setPass] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const tooShort = create && pass.length < MIN_PASSPHRASE;
  const mismatch = create && again !== pass;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  // Android, app lock: the prompt as soon as the app is in front (it locks in the background)
  const submitRef = useRef(onSubmit);
  useEffect(() => {
    submitRef.current = onSubmit;
  });
  useEffect(() => {
    if (!IS_MOBILE_APP || !auto) return;
    const onVisible = () => {
      if (document.visibilityState === "visible" && prompting === 0) submitRef.current();
    };
    onVisible();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [auto]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (IS_MOBILE_APP) return onSubmit();
    if (!pass || tooShort || mismatch) return;
    setBusy(true);
    onSubmit(pass);
    setPass("");
    setAgain("");
    // Argon2id takes about half a second
    setTimeout(() => setBusy(false), 600);
  };

  return (
    <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-background p-6" role="dialog" aria-modal="true" aria-labelledby="app-lock-title">
      <form onSubmit={submit} className="w-full max-w-xs space-y-4 text-center">
        <AppMark />
        <h1 id="app-lock-title" className="text-base font-semibold text-foreground">
          {create
            ? t("native.lock.createTitle", { defaultValue: "Set a passphrase" })
            : t("native.lock.title", { defaultValue: "am-i.exposed is locked" })}
        </h1>
        {create && (
          <p className="text-xs text-muted">
            {t("native.lock.createDesc", { defaultValue: "No system keychain was found. Saved data is encrypted with this passphrase, and it is asked at every start. A forgotten passphrase cannot be recovered." })}
          </p>
        )}
        {IS_MOBILE_APP && (
          <p className="text-sm text-muted">{t("native.lock.hintMobile", { defaultValue: "Use fingerprint, face or the screen lock." })}</p>
        )}
        {!IS_MOBILE_APP && (
          <>
            <input
              ref={inputRef}
              type="password"
              autoComplete={create ? "new-password" : "current-password"}
              value={pass}
              onChange={(e) => setPass(e.target.value)}
              placeholder={t("native.lock.passphrase", { defaultValue: "Passphrase" })}
              aria-label={t("native.lock.passphrase", { defaultValue: "Passphrase" })}
              className={inputClass}
            />
            {create && (
              <input
                type="password"
                autoComplete="new-password"
                value={again}
                onChange={(e) => setAgain(e.target.value)}
                placeholder={t("native.lock.repeat", { defaultValue: "Repeat the passphrase" })}
                aria-label={t("native.lock.repeat", { defaultValue: "Repeat the passphrase" })}
                className={inputClass}
              />
            )}
            {create && pass.length > 0 && tooShort && (
              <p className="text-xs text-muted">{t("native.lock.tooShort", { defaultValue: "At least {{count}} characters", count: MIN_PASSPHRASE })}</p>
            )}
            {create && !tooShort && again.length > 0 && mismatch && (
              <p className="text-xs text-muted">{t("native.lock.mismatch", { defaultValue: "The passphrases do not match" })}</p>
            )}
          </>
        )}
        {error && <p role="alert" className="text-xs text-severity-critical">{error}</p>}
        <button type="submit" disabled={busy || (!IS_MOBILE_APP && (!pass || tooShort || mismatch))} className={buttonClass}>
          {create ? t("native.lock.createButton", { defaultValue: "Set the passphrase" }) : t("native.lock.unlock", { defaultValue: "Unlock" })}
        </button>
      </form>
    </div>
  );
}

/** The store cannot be opened: retry (keychain not ready) or start over. */
function FailedScreen({ code, onRetry }: { code: string; onRetry: () => void }) {
  const { t } = useTranslation();
  const lost = code === "keyring-missing" || code === "invalidated" || code === "wrong-key";
  return (
    <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-background p-6" role="dialog" aria-modal="true" aria-labelledby="app-lock-failed-title">
      <div className="w-full max-w-sm space-y-4 text-center">
        <AppMark />
        <h1 id="app-lock-failed-title" className="text-base font-semibold text-foreground">{t("native.lock.failedTitle", { defaultValue: "Saved data cannot be opened" })}</h1>
        <p className="text-sm text-muted">
          {lost
            ? t("native.lock.keyLost", { defaultValue: "The key of the saved data is gone (system keychain or screen lock changed). The data cannot be recovered; wiping it starts over." })
            : code === "keyring-unavailable"
              ? t("native.lock.keychainDown", { defaultValue: "The system keychain did not answer. Unlock it and retry." })
              : t("native.lock.failedDetail", { defaultValue: "Error: {{detail}}", detail: code })}
        </p>
        {!lost && (
          <button type="button" onClick={onRetry} className={buttonClass}>
            {t("native.lock.retry", { defaultValue: "Retry" })}
          </button>
        )}
        <WipeButton />
      </div>
    </div>
  );
}

/** Settings (last, on its own) and the failed-store screen. */
export function WipeButton() {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={() =>
        void confirmAndWipe(
          t("native.wipe.confirm", { defaultValue: "Delete all saved wallets, bookmarks, history, graphs, labels, settings and the cache from this device? This cannot be undone." }),
          t("native.wipe.title", { defaultValue: "Wipe all data" }),
        )
      }
      className="w-full flex items-center gap-3 rounded-xl border border-severity-critical/40 bg-severity-critical/5 px-4 min-h-[52px] text-left cursor-pointer"
    >
      <Trash2 size={18} className="shrink-0 text-severity-critical" aria-hidden="true" />
      <span className="flex-1 min-w-0">
        <span className="block text-sm text-foreground">{t("native.wipe.title", { defaultValue: "Wipe all data" })}</span>
        <span className="block text-xs text-muted">{t("native.wipe.desc", { defaultValue: "Deletes everything this app stored and its keys, then starts over." })}</span>
      </span>
    </button>
  );
}

/** Settings rows: "Lock the app", the idle delay, "Wipe all data". */
export function AppLockSettings() {
  const { t } = useTranslation();
  const on = useSyncExternalStore(appLockStore.subscribe, appLockStore.getSnapshot, () => false);
  const minutes = useSyncExternalStore(lockMinutesStore.subscribe, lockMinutesStore.getSnapshot, () => 5);
  // Desktop: the passphrase form, to turn the lock on (new) or off (current)
  const [form, setForm] = useState(false);
  const [pass, setPass] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const title = t("native.lock.prompt", { defaultValue: "Unlock am-i.exposed" });

  const fail = (e: unknown) => {
    const code = e instanceof Error ? e.message : String(e);
    setError(
      code === "no-keyring"
        ? t("native.lock.noKeyring", { defaultValue: "No system keychain: the passphrase stays required." })
        : code === "no-credential"
          ? t("native.lock.noCredential", { defaultValue: "Set a screen lock on this device first." })
          : code === "auth"
            ? ""
            : t("native.lock.error", { defaultValue: "Could not change the lock: {{detail}}", detail: code }),
    );
  };

  const toggle = async () => {
    setError("");
    if (!IS_MOBILE_APP) {
      setForm(!form);
      return;
    }
    setBusy(true);
    try {
      await whilePrompting(() => setStoreProtection(!on, { title }));
      appLockStore.set(!on);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    if (!on && (pass.length < MIN_PASSPHRASE || pass !== again)) return;
    setBusy(true);
    try {
      if (on && !(await verifyUnlock({ passphrase: pass }))) {
        setError(t("native.lock.wrong", { defaultValue: "Wrong passphrase" }));
        return;
      }
      await setStoreProtection(!on, { passphrase: pass });
      appLockStore.set(!on);
      setForm(false);
      setPass("");
      setAgain("");
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-card-border bg-surface-inset/60">
        <button
          type="button"
          role="switch"
          aria-checked={on}
          disabled={busy}
          onClick={() => void toggle()}
          className="w-full flex items-center gap-3 px-4 py-3 min-h-[56px] text-left cursor-pointer"
        >
          <Lock size={18} className="shrink-0 text-muted" aria-hidden="true" />
          <span className="flex-1 min-w-0">
            <span className="block text-sm text-foreground">{t("native.lock.setting", { defaultValue: "Lock the app" })}</span>
            <span className="block text-xs text-muted">
              {IS_MOBILE_APP
                ? t("native.lock.descMobile", { defaultValue: "Unlock with fingerprint, face or screen lock. Locks when the app goes to the background or sits idle." })
                : t("native.lock.descDesktop", { defaultValue: "Unlock with a passphrase, which also encrypts the saved data. Locks after the idle time below." })}
            </span>
          </span>
          <span className={`shrink-0 inline-flex h-6 w-11 items-center rounded-full p-0.5 transition-colors ${on ? "bg-bitcoin" : "bg-muted/40"}`} aria-hidden="true">
            <span className={`size-5 rounded-full bg-white transition-transform ${on ? "translate-x-5" : ""}`} />
          </span>
        </button>
        {form && (
          <form onSubmit={(e) => void submit(e)} className="space-y-2 px-4 pb-4">
            <p className="text-xs text-muted">
              {on
                ? t("native.lock.offPrompt", { defaultValue: "Enter the passphrase to turn the lock off. The saved data stays encrypted with a key in the system keychain." })
                : t("native.lock.onPrompt", { defaultValue: "Choose a passphrase. It cannot be recovered: forgetting it means wiping the saved data." })}
            </p>
            <input
              autoFocus
              type="password"
              autoComplete={on ? "current-password" : "new-password"}
              value={pass}
              onChange={(e) => setPass(e.target.value)}
              placeholder={t("native.lock.passphrase", { defaultValue: "Passphrase" })}
              aria-label={t("native.lock.passphrase", { defaultValue: "Passphrase" })}
              className={inputClass}
            />
            {!on && (
              <input
                type="password"
                autoComplete="new-password"
                value={again}
                onChange={(e) => setAgain(e.target.value)}
                placeholder={t("native.lock.repeat", { defaultValue: "Repeat the passphrase" })}
                aria-label={t("native.lock.repeat", { defaultValue: "Repeat the passphrase" })}
                className={inputClass}
              />
            )}
            {!on && pass.length > 0 && pass.length < MIN_PASSPHRASE && (
              <p className="text-xs text-muted">{t("native.lock.tooShort", { defaultValue: "At least {{count}} characters", count: MIN_PASSPHRASE })}</p>
            )}
            {!on && pass.length >= MIN_PASSPHRASE && again.length > 0 && again !== pass && (
              <p className="text-xs text-muted">{t("native.lock.mismatch", { defaultValue: "The passphrases do not match" })}</p>
            )}
            <button type="submit" disabled={busy || !pass || (!on && (pass.length < MIN_PASSPHRASE || pass !== again))} className={buttonClass}>
              {on ? t("native.lock.turnOff", { defaultValue: "Turn the lock off" }) : t("native.lock.turnOn", { defaultValue: "Turn the lock on" })}
            </button>
          </form>
        )}
        {error && <p role="alert" className="px-4 pb-3 text-xs text-severity-critical">{error}</p>}
        {on && (
          <label className="flex items-center justify-between gap-3 border-t border-card-border px-4 py-3 text-sm text-foreground">
            {t("native.lock.after", { defaultValue: "Lock after" })}
            <select
              value={minutes}
              onChange={(e) => lockMinutesStore.set(Number(e.target.value))}
              className="bg-surface-inset border border-card-border rounded-lg px-3 min-h-[44px] sm:min-h-[32px] text-sm text-foreground cursor-pointer"
            >
              {MINUTE_CHOICES.map((m) => (
                <option key={m} value={m}>
                  {m === 0
                    ? IS_MOBILE_APP
                      ? t("native.lock.backgroundOnly", { defaultValue: "Only in the background" })
                      : t("native.lock.never", { defaultValue: "Never" })
                    : t("native.lock.minutes", { defaultValue: "{{count}} min idle", count: m })}
                </option>
              ))}
            </select>
          </label>
        )}
    </div>
  );
}
