"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { AnimatePresence, motion } from "motion/react";
import { AlertTriangle, Check, RotateCw, Shield } from "lucide-react";
import { torStart, torStop } from "@/lib/platform";
import { backendChoiceStore, customApiStore, proxyStore, reopenBackendSetup, torScreenRequest, useSavedSetup, useTorStatus } from "./BackendSetup";
import { useModal } from "./top-modal";

/** After the app start, shown only when reconnecting takes longer than this. */
const GRACE_MS = 700;
/** How long "Connected through Tor" stays before the screen fades. */
const CONNECTED_MS = 900;

/**
 * Full-window screen while the built-in Tor connects (or fails to), on desktop and phones,
 * for any server reached through it. Nothing is requested meanwhile (requests wait for
 * Tor), so the screen says what is happening and offers the ways out: wait, retry,
 * another backend, or (mempool.space only) no Tor at all after an explicit warning that
 * mempool.space then sees the IP address. An own server through Tor was set up that way
 * on purpose (an .onion address has no direct route): "Choose another backend" covers it.
 */
export function TorConnecting() {
  const { t } = useTranslation();
  const tor = useTorStatus();
  const canGoDirect = useSavedSetup()?.server === "public";
  const pending = tor !== null && !tor.ready;
  const asked = useSyncExternalStore(torScreenRequest.subscribe, torScreenRequest.get, () => 0);
  const [show, setShow] = useState(false);
  const [confirmDirect, setConfirmDirect] = useState(false);
  // Until Tor is first connected (app start): show at once, the progress is the start screen
  const starting = useRef(true);
  const seenAsk = useRef(asked);
  const visible = show;
  const connected = show && !pending;
  // Focus moves in (the app behind waits for Tor); no Escape: there is nothing behind to go back to
  const ref = useRef<HTMLDivElement>(null);
  useModal(ref, visible);

  // Connecting: show at app start or when asked (top bar pill) at once, otherwise only if it
  // takes longer than the grace time (a warm reconnect takes about a second)
  useEffect(() => {
    if (!pending) return;
    const now = starting.current || asked !== seenAsk.current;
    seenAsk.current = asked;
    const id = setTimeout(() => setShow(true), now ? 0 : GRACE_MS);
    return () => clearTimeout(id);
  }, [pending, asked]);

  // Connected while shown: the bar fills and says so for a moment, then the screen fades
  // (it never pops in and out)
  useEffect(() => {
    if (tor?.ready) starting.current = false;
    if (pending || !show) return;
    const id = setTimeout(() => {
      setShow(false);
      setConfirmDirect(false);
    }, CONNECTED_MS);
    return () => clearTimeout(id);
  }, [pending, show, tor?.ready]);

  function connectDirectly(): void {
    void torStop().catch(() => {});
    customApiStore.remove();
    proxyStore.remove();
    backendChoiceStore.set("public");
    window.location.reload();
  }

  const progress = connected ? 100 : Math.max(0, Math.min(100, Math.round(tor?.progress ?? 0)));
  const failed = !connected && Boolean(tor?.error);
  const stage = connected
    ? t("native.torScreen.stageReady", { defaultValue: "Private circuit ready" })
    : progress < 15
      ? t("native.torScreen.stageContact", { defaultValue: "Contacting the Tor network" })
      : progress < 80
        ? t("native.torScreen.stageDirectory", { defaultValue: "Downloading the network directory" })
        : t("native.torScreen.stageCircuit", { defaultValue: "Building a private circuit" });

  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          key="tor-connecting"
          ref={ref}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-labelledby="tor-connecting-title"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          className="fixed inset-0 z-[60] native-safe-top flex items-center justify-center bg-background/95 backdrop-blur-sm px-6"
        >
          <div className="w-full max-w-sm flex flex-col items-center text-center gap-5">
            <div className={`relative grid place-items-center size-16 rounded-2xl ${failed ? "bg-severity-high/10 text-severity-high" : "bg-bitcoin/10 text-bitcoin"}`}>
              {failed ? <AlertTriangle size={28} aria-hidden="true" /> : connected ? <Check size={28} aria-hidden="true" /> : <Shield size={28} aria-hidden="true" />}
              {!failed && !connected && <span className="absolute inset-0 rounded-2xl border border-bitcoin/40 motion-safe:animate-ping" aria-hidden="true" />}
            </div>

            <div className="space-y-1.5">
              <h2 id="tor-connecting-title" className="text-lg font-semibold text-foreground">
                {failed
                  ? t("native.torScreen.titleFailed", { defaultValue: "Tor is not connected" })
                  : connected
                    ? t("native.torScreen.titleConnected", { defaultValue: "Connected through Tor" })
                    : t("native.torScreen.title", { defaultValue: "Connecting to Tor" })}
              </h2>
              <p className="text-sm text-muted leading-relaxed">
                {failed
                  ? t("native.torScreen.failedDesc", {
                      defaultValue: "Check the internet connection. Tor is retried every 10 seconds; lookups wait for it and never go out directly.",
                    })
                  : t("native.torScreen.desc", {
                      defaultValue: "Lookups wait until Tor is ready, so nothing leaves this device outside Tor. The first connection can take up to a minute; later starts take seconds.",
                    })}
              </p>
            </div>

            <div className="w-full space-y-2" aria-live="polite">
              {failed ? (
                tor?.error && (
                  <p className="selectable rounded-lg border border-card-border bg-surface-inset px-3 py-2 text-left text-xs text-muted break-words">
                    {tor.error}
                  </p>
                )
              ) : (
              <>
              <div
                className="h-2 w-full rounded-full bg-surface-inset overflow-hidden"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress}
                aria-label={stage}
              >
                <motion.div
                  className="h-full rounded-full bg-bitcoin"
                  initial={false}
                  animate={{ width: `${Math.max(progress, 4)}%` }}
                  transition={{ type: "spring", stiffness: 120, damping: 24 }}
                />
              </div>
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted">{stage}</span>
                <span className="num text-foreground">{progress}%</span>
              </div>
              </>
              )}
            </div>

            {failed && (
              <button
                type="button"
                onClick={() => void torStart().catch(() => {})}
                className="inline-flex items-center justify-center gap-2 min-h-[44px] px-5 rounded-lg bg-bitcoin text-black text-sm font-semibold cursor-pointer"
              >
                <RotateCw size={16} aria-hidden="true" />
                {t("native.torScreen.retry", { defaultValue: "Retry now" })}
              </button>
            )}

            {connected ? null : confirmDirect && canGoDirect ? (
              <div className="w-full rounded-xl border border-severity-medium/40 bg-severity-medium/5 p-4 text-left space-y-3">
                <p className="text-sm text-foreground leading-relaxed">
                  {t("native.torScreen.directWarning", {
                    defaultValue:
                      "Without Tor, mempool.space sees your IP address together with every address and transaction you look up. Your own node avoids this.",
                  })}
                </p>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setConfirmDirect(false)}
                    className="min-h-[44px] rounded-lg border border-card-border text-sm text-foreground hover:bg-surface-inset cursor-pointer"
                  >
                    {t("native.torScreen.keepWaiting", { defaultValue: "Keep waiting" })}
                  </button>
                  <button
                    type="button"
                    onClick={connectDirectly}
                    className="min-h-[44px] rounded-lg bg-severity-medium/15 border border-severity-medium/50 text-sm font-medium text-foreground hover:bg-severity-medium/25 cursor-pointer"
                  >
                    {t("native.torScreen.connectDirectly", { defaultValue: "Connect directly" })}
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center gap-1">
                {canGoDirect && (
                  <button
                    type="button"
                    onClick={() => setConfirmDirect(true)}
                    className="min-h-[44px] px-4 text-sm text-muted hover:text-foreground underline-offset-4 hover:underline cursor-pointer"
                  >
                    {t("native.torScreen.useWithoutTor", { defaultValue: "Use without Tor" })}
                  </button>
                )}
                <button
                  type="button"
                  onClick={reopenBackendSetup}
                  className="min-h-[44px] px-4 text-sm text-muted hover:text-foreground underline-offset-4 hover:underline cursor-pointer"
                >
                  {t("native.torScreen.otherBackend", { defaultValue: "Choose another backend" })}
                </button>
              </div>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
