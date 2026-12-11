"use client";

import { lazy, Suspense, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { QRCodeSVG } from "qrcode.react";
import { Check, Copy } from "lucide-react";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import { showingReceive, usePayjoinSessions } from "@/hooks/usePayjoinSessions";
import { MAX_OPEN_RECEIVE } from "@/lib/payjoin/receive/address";
import { getReceiveConsent, setReceiveConsent } from "@/lib/payjoin/receive/consent";
import { TERMINAL } from "@/lib/payjoin/receive/machine";
import { getSigner, setSigner, signerSupport, type SignerDevice } from "@/lib/payjoin/signer";
import { PAYJOIN_USED_KEY, requestNotificationPermission, storage } from "@/lib/platform";
import { copyToClipboard } from "@/lib/clipboard";
import { SignerQuestion } from "../SignerQuestion";
import { when } from "../ui";
import { ReceiveConsent } from "./ReceiveConsent";

// The sign screen (and its PSBT code) loads only when a signature is needed
const ReceiveSign = lazy(() => import("./ReceiveSign").then((m) => ({ default: m.ReceiveSign })));
// Status and outcome (they read the record's PSBT for the amounts): only once a payment is arriving
const ReceiveOutcome = lazy(() => import("./ReceiveOutcome").then((m) => ({ default: m.ReceiveOutcome })));

// Inlined per module: the bundler folds the env check
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

export interface ReceivePayjoinProps {
  walletId: string;
  network: BitcoinNetwork;
  /** The address the Receive screen shows: the session pays to it */
  address: string;
  /** Its external index (stored with the session: the signer needs the derivation even past the scanned range) */
  addressIndex?: number;
  amount?: number;
  /** Hides the screen's plain QR while this shows the session's request in its place */
  hidePlain: (hidden: boolean) => void;
}

type Problem = "cap" | "unreachable" | "addressGiven" | "blocked" | "stopFailed" | "outdated";

/** The Payjoin option of the Receive screen (its payjoinSlot): apps and website. */
export function ReceivePayjoin({ walletId, network, address, addressIndex, amount, hidePlain }: ReceivePayjoinProps) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const { receives, startReceive, stopReceive, receiveGap } = usePayjoinSessions();
  const [step, setStep] = useState<"off" | "consent" | "warning" | "signer" | "starting">("off");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [gapRun, setGapRun] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);

  const webMainnet = !IS_NATIVE && network === "mainnet";
  const mine = receives.filter((r) => r.lock.walletId === walletId);
  // Addresses are never reused across sessions: the one for this address, if any (also one opened from the pill)
  const session = mine.find((r) => r.lock.address === address);
  const running = session && !TERMINAL.includes(session.lock.state) ? session : undefined;
  const live = running !== undefined;
  const active = live || (step === "starting" && !session);
  const sessionId = session?.lock.id;
  // Once its sign screen showed, it stays mounted (a refusal's reason outlives the move to fallback; it renders nothing otherwise)
  const [signFor, setSignFor] = useState<string | null>(null);
  if (running?.screen === "sign" && signFor !== running.lock.id) setSignFor(running.lock.id);

  // Starting ends once the session shows (a record removed later must not bring "Connecting..." back)
  if (step === "starting" && session) setStep("off");
  // Once the sender's payment came (an Original or a transaction paying the address), the outcome takes the plain QR's place too
  const paid = session !== undefined && (session.lock.originalTx !== undefined || session.lock.paidBy !== undefined);
  useEffect(() => { hidePlain(active || paid); }, [active, paid, hidePlain]);
  // The session's screen is up: no OS notification for it
  useEffect(() => (live && sessionId ? showingReceive(sessionId) : undefined), [live, sessionId]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  // Only on a device that already used Payjoin (nothing is given out otherwise, and nothing Payjoin opens before the switch)
  useEffect(() => {
    let used = false;
    try { used = storage.getItem(PAYJOIN_USED_KEY) === "1"; } catch { /* no session was ever created here */ }
    if (!used) return;
    let on = true;
    receiveGap(walletId, network).then((g) => { if (on && g?.warn) setGapRun(g.run); }, () => {});
    return () => { on = false; };
  }, [walletId, network, receiveGap]);

  const start = async () => {
    if (mine.filter((r) => !TERMINAL.includes(r.lock.state)).length >= MAX_OPEN_RECEIVE) {
      setStep("off");
      setProblem("cap");
      return;
    }
    setStep("starting");
    try {
      await startReceive({ walletId, network, address, ...(addressIndex !== undefined ? { addressIndex } : {}), ...(amount !== undefined ? { amount } : {}) });
      setStep("off");
      // "Payjoin: signature needed" reaches the user only with the permission (asked once, when a request starts)
      void requestNotificationPermission();
    } catch (e) {
      setStep("off");
      const m = e instanceof Error ? e.message : "";
      setProblem(m === "too-many-sessions" ? "cap" : m === "address-given" ? "addressGiven" : m === "engine-outdated" ? "outdated" : "unreachable");
    }
  };
  const withSigner = (d: SignerDevice | null) => {
    if (!d) { setStep("signer"); return; }
    if (signerSupport(d) === "blocked") { setStep("off"); setProblem("blocked"); return; }
    void start();
  };
  const toggle = () => {
    setProblem(null);
    if (running) {
      void stopReceive(running.lock.id).catch(() => setProblem("stopFailed"));
      return;
    }
    if (!getReceiveConsent(walletId)) setStep("consent");
    // The website on mainnet: the experimental warning and its confirm on every turn-on, as for sending
    else if (webMainnet) setStep("warning");
    else withSigner(getSigner(walletId));
  };

  const ended = session !== undefined && !live ? session.lock.endKind : undefined;
  const keyChanged = IS_NATIVE
    ? t("wallet.payjoin.receive.keyChanged", { defaultValue: "The Payjoin server's key changed. Update the app or try again later. This request works as a normal payment." })
    : t("wallet.payjoin.receive.keyChangedWeb", { defaultValue: "The Payjoin server's key changed. Reload the page or try again later. This request works as a normal payment." });
  const notice = problem === "cap"
    ? t("wallet.payjoin.receive.cap", { max: MAX_OPEN_RECEIVE, defaultValue: "{{max}} Payjoin requests are already open for this wallet. Stop one or wait for a payment." })
    : problem === "unreachable" || ended === "unreachable"
      ? t("wallet.payjoin.receive.unreachable", { defaultValue: "Payjoin servers cannot be reached right now. This request works as a normal payment." })
      : problem === "addressGiven"
        ? t("wallet.payjoin.receive.addressGiven", { defaultValue: "This address was already given out for a Payjoin request. Close Receive and open it again for a new address." })
        : ended === "key-rejected"
          ? keyChanged
          : problem === "outdated"
            ? t("wallet.payjoin.receive.outdated", { defaultValue: "This version of the site cannot receive with Payjoin yet. Reload the page later. This request works as a normal payment." })
          : problem === "blocked"
            ? t("wallet.payjoin.reason.signer", { defaultValue: "This device cannot sign Payjoin transactions." })
            : problem === "stopFailed"
              ? t("wallet.payjoin.actFailed", { defaultValue: "This change could not be saved on this device. Try again." })
              : null;

  return (
    <div data-testid="pj-receive" className="space-y-3 border-t border-hairline pt-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span id={`${id}-switch`} className="text-sm text-foreground">{t("wallet.payjoin.receive.switch", { defaultValue: "Payjoin" })}</span>
        <button
          type="button"
          role="switch"
          aria-checked={active}
          aria-labelledby={`${id}-switch`}
          data-testid="pj-receive-switch"
          // A session already ran for this address: a new request gets a new address (close and open Receive again)
          disabled={session ? !live : step === "starting"}
          onClick={toggle}
          className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors disabled:opacity-50 disabled:cursor-default after:absolute after:-inset-3 after:content-[''] ${active ? "bg-bitcoin" : "bg-surface-inset"}`}
        >
          <span className={`pointer-events-none inline-block h-4 w-4 rounded-full bg-foreground shadow-sm transition-transform ${active ? "translate-x-4" : "translate-x-0"}`} />
        </button>
        <span className="text-[11px] uppercase tracking-wide text-severity-medium">{t("wallet.payjoin.experimental", { defaultValue: "Experimental" })}</span>
        <details className="w-full text-[13px] text-muted">
          <summary className="inline-flex items-center min-h-[44px] cursor-pointer text-bitcoin hover:text-bitcoin-hover">
            {t("wallet.payjoin.receive.about", { defaultValue: "About Payjoin" })}
          </summary>
          <p className="leading-relaxed pb-1">{t("wallet.payjoin.receive.aboutText")}</p>
        </details>
      </div>

      {gapRun !== null && (
        <p data-testid="pj-receive-gap" className="text-[13px] text-severity-medium leading-relaxed">
          {t("wallet.payjoin.receive.gapWarn", { count: gapRun, defaultValue: "{{count}} addresses handed out in a row have not been paid yet. Wallets that scan with a gap of 20 may not find later payments; am-i.exposed scans this wallet with a larger gap." })}
        </p>
      )}

      {step === "consent" && (
        <ReceiveConsent
          web={!IS_NATIVE}
          warning={webMainnet}
          onAccept={() => { setReceiveConsent(walletId, true); withSigner(getSigner(walletId)); }}
          onDecline={() => setStep("off")}
        />
      )}
      {step === "warning" && (
        <ReceiveConsent warning warningOnly onAccept={() => withSigner(getSigner(walletId))} onDecline={() => setStep("off")} />
      )}
      {step === "signer" && (
        <SignerQuestion
          current={null}
          onChoose={(d) => { setSigner(walletId, d); withSigner(d); }}
          onPayNormally={() => setStep("off")}
          normalLabel={t("wallet.payjoin.receive.normally", { defaultValue: "Receive normally instead" })}
        />
      )}

      {/* The switch is off for good here: the request got its address, a new one needs a new address */}
      {session && !live && (
        <p data-testid="pj-receive-new-address" className="text-[13px] text-muted leading-relaxed">
          {t("wallet.payjoin.receive.newAddressHint", { defaultValue: "A new Payjoin request needs a new address. Close Receive and open it again." })}
        </p>
      )}

      {notice && <p role="alert" data-testid="pj-receive-notice" className="text-[13px] text-severity-high leading-relaxed">{notice}</p>}

      {active && (!session || session.screen === "connecting") && (
        <p role="status" data-testid="pj-receive-connecting" className="text-[13px] text-muted">
          {t("wallet.payjoin.receive.connecting", { defaultValue: "Connecting to a Payjoin server..." })}
        </p>
      )}
      {sessionId !== undefined && signFor === sessionId && <Suspense fallback={null}><ReceiveSign id={sessionId} /></Suspense>}
      {/* Past the request (payment arriving, waiting, or an outcome): its status or outcome, never the request's QR again */}
      {session && session.lock.state !== "open" && session.screen !== "sign" && <Suspense fallback={null}><ReceiveOutcome id={session.lock.id} /></Suspense>}
      {running && running.screen === "open" && (
        <div className="space-y-3">
          <div className="flex justify-center">
            <QRCodeSVG value={running.lock.uri} size={240} level="M" marginSize={2} bgColor="#ffffff" fgColor="#000000" className="w-[min(240px,70vw)] h-auto rounded-lg"
              aria-label={t("wallet.receive.qr", { defaultValue: "QR code of the payment request" })} />
          </div>
          <div className="flex justify-center">
            <button type="button" data-testid="pj-receive-copy" onClick={() => void copyToClipboard(running.lock.uri).then((ok) => setCopied(ok))}
              className="inline-flex items-center gap-2 min-h-[44px] px-4 rounded-lg border border-card-border text-[13px] text-foreground hover:border-bitcoin/50 hover:text-bitcoin transition-colors cursor-pointer">
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied ? t("wallet.receive.copied", { defaultValue: "Copied" }) : t("wallet.payjoin.receive.copyRequest", { defaultValue: "Copy request" })}
            </button>
          </div>
          <p className="text-[13px] text-foreground">
            {t("wallet.payjoin.receive.validUntil", { time: when(running.lock.expiresAt, i18n.language), defaultValue: "Payjoin on. Valid until {{time}}." })}
          </p>
          <p className="text-[13px] text-muted leading-relaxed">
            {t("wallet.payjoin.receive.waiting", { defaultValue: "Waiting for the sender. Keep am-i.exposed open while they pay." })}
          </p>
        </div>
      )}
      {/* The sign screen has its own way out (Receive without Payjoin); nothing to stop once stopped or confirming */}
      {live && running.screen !== "sign" && running.lock.endKind !== "stopped" && running.lock.state !== "confirming" && (
        <div className="flex justify-end">
          <button type="button" data-testid="pj-receive-stop" onClick={toggle}
            className="min-h-[44px] px-4 rounded-lg border border-card-border text-[13px] text-foreground hover:border-severity-high/50 hover:text-severity-high transition-colors cursor-pointer">
            {t("wallet.payjoin.receive.stop", { defaultValue: "Stop Payjoin" })}
          </button>
        </div>
      )}
    </div>
  );
}
