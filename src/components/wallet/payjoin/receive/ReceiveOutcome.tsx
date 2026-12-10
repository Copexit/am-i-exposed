"use client";

/**
 * Where a receive session ended up (receive spec section 9): the status line while it
 * runs, the outcome screen once it is terminal, and the wallet view's banner per session.
 * The outcome screen reads the record's amounts first, then marks it seen (the provider
 * then removes the record; the view stays, closed).
 */
import { useEffect, useState, useSyncExternalStore, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import * as btc from "@scure/btc-signer";
import { addressScript } from "@/lib/api/electrum";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import { fmtN } from "@/lib/format";
import { setHash } from "@/lib/hash-nav";
import { useNetwork } from "@/context/NetworkContext";
import { hasReceiveWallet, isReceiveClosed, receiveWalletsChanged, usePayjoinSessions, type ReceiveView } from "@/hooks/usePayjoinSessions";
import { claimFromSession, fromB64, outs, prevoutsOfPsbt, RAW_OPTS } from "@/lib/payjoin/psbt";
import { isReceiveOutcome } from "@/lib/payjoin/receive/machine";
import type { FallbackWhy, ReceiveLock, ReceiveRecord } from "@/lib/payjoin/store";
import { formatPayjoinClaim } from "@/lib/view/payjoin-claim";

type TFunction = ReturnType<typeof useTranslation>["t"];

export type ReceivedSummary = { payment: number; coin: number; feeShare: number; claim: string };

/** Amounts and ownership claim of a Payjoin received, from the record alone (no lookup); null when it cannot tell. */
export function receivedSummary({ lock, progress }: ReceiveRecord): ReceivedSummary | null {
  if (!lock.originalTx || !progress?.toSign || !lock.reservedOutpoint) return null;
  try {
    const script = bytesToHex(addressScript(lock.address)).toLowerCase();
    const toSession = (os: { script?: Uint8Array; amount?: bigint }[]) =>
      os.filter((o) => o.script && bytesToHex(o.script) === script).reduce((s, o) => s + Number(o.amount ?? 0n), 0);
    const payment = toSession(outs(btc.Transaction.fromRaw(hexToBytes(lock.originalTx), RAW_OPTS)));
    const back = toSession(outs(fromB64(progress.toSign)));
    const coinOut = prevoutsOfPsbt(progress.toSign).get(lock.reservedOutpoint);
    if (!coinOut || payment <= 0) return null;
    const coin = Number(coinOut.amount);
    return { payment, coin, feeShare: coin + payment - back, claim: formatPayjoinClaim(claimFromSession(lock.originalTx, progress.toSign, script)) };
  } catch {
    return null;
  }
}

/** Whether the session's wallet view is open (its checks and signature need the wallet), re-read as views come and go. */
const useWalletOpen = (walletId: string) =>
  useSyncExternalStore(receiveWalletsChanged.subscribe, () => hasReceiveWallet(walletId), () => false);

/** The one-line status of a session (receive screen, wallet banner); `walletOpen`: false while checks wait for the wallet. */
export function receiveStatus(t: TFunction, v: ReceiveView, walletOpen = true): string {
  if (!walletOpen && v.lock.state === "checking") return t("wallet.payjoin.receive.statusOpenWallet", { defaultValue: "Payment arriving. Open this wallet so it can be checked." });
  switch (v.screen) {
    case "connecting": return t("wallet.payjoin.receive.connecting", { defaultValue: "Connecting to a Payjoin server..." });
    case "open": return t("wallet.payjoin.receive.statusOpen", { defaultValue: "Payjoin on. Waiting for the sender." });
    case "working": return t("wallet.payjoin.receive.statusWorking", { defaultValue: "Payment arriving. Preparing the Payjoin..." });
    case "sign": return t("wallet.payjoin.receive.signNeeded", { defaultValue: "Signature needed." });
    case "waiting":
      return v.lock.state === "confirming"
        ? t("wallet.payjoin.receive.statusConfirming", { defaultValue: "Payment seen. Waiting for 1 confirmation." })
        : v.lock.state === "fallback"
          ? t("wallet.payjoin.receive.statusFallback", { defaultValue: "Broadcasting the sender's normal payment..." })
          : t("wallet.payjoin.receive.statusPosted", { defaultValue: "Sent to the sender. Waiting for the payment to appear." });
    case "received-payjoin": return t("wallet.payjoin.receive.receivedPayjoin", { defaultValue: "Received with Payjoin." });
    case "received-plain": return t("wallet.payjoin.receive.receivedPlain", { defaultValue: "Received without Payjoin." });
    case "ended": return t("wallet.payjoin.receive.ended", { defaultValue: "Payjoin request ended." });
    case "expired": return t("wallet.payjoin.receive.expired", { defaultValue: "Payjoin request expired." });
  }
}

/** The line per stored fallback cause (key, English) */
const WHY: Record<FallbackWhy, [string, string]> = {
  stopped: ["why.stopped", "Payjoin was stopped, so the sender's normal payment was broadcast."],
  refused: ["why.refused", "The Payjoin did not match the payment that was checked, so it was not signed and the sender's normal payment was broadcast."],
  "no-coin": ["noCoin", "No coin can join right now (it needs a confirmed coin that is not frozen). The payment was received without Payjoin."],
  "coin-spent": ["why.coinSpent", "The coin that was to join was spent elsewhere, so the sender's normal payment was broadcast."],
  "refresh-failed": ["why.refreshFailed", "This wallet's coins could not be refreshed in time, so the sender's normal payment was broadcast."],
  "script-type": ["why.scriptType", "The sender pays from a different address type than this wallet uses, so no coin joined and the sender's normal payment was broadcast."],
  "sign-window": ["windowOver", "The signature window passed. The sender's normal payment was broadcast."],
  "proposal-window": ["why.proposalOver", "The sender did not complete the Payjoin in time, so their normal payment was broadcast."],
  "post-failed": ["why.postFailed", "The signed Payjoin could not be handed to the sender, so their normal payment was broadcast."],
  unreachable: ["why.unreachable", "Payjoin servers could not be reached, so the sender's normal payment was broadcast."],
  expired: ["why.expired", "The request reached its 24 hours, so the sender's normal payment was broadcast."],
  other: ["why.other", "The Payjoin could not be completed, so the sender's normal payment was broadcast."],
};

/** Why a payment arrived without Payjoin, in one line: the cause stored with the move to fallback (generic for older records). */
function plainReason(t: TFunction, l: ReceiveLock): string {
  if (l.originalTx === undefined) return t("wallet.payjoin.receive.why.senderNormal", { defaultValue: "The sender sent a normal payment, without Payjoin." });
  if (l.sent !== "original") return t("wallet.payjoin.receive.why.senderBroadcast", { defaultValue: "The sender broadcast their normal payment." });
  // A stored cause this version does not know (newer version, corrupt row) gets the generic line
  const why = l.fallbackWhy !== undefined && Object.hasOwn(WHY, l.fallbackWhy) ? l.fallbackWhy : "other";
  const [key, en] = WHY[why];
  return t(`wallet.payjoin.receive.${key}`, { defaultValue: en });
}

const short = (s: string) => (s.length > 16 ? `${s.slice(0, 8)}...${s.slice(-6)}` : s);

/** The outcome of a receive session; its status line while it still runs; nothing when it is gone. */
export function ReceiveOutcome({ id }: { id: string }) {
  const { t } = useTranslation();
  const { network } = useNetwork();
  const { receives, receiveRecord, markReceiveSeen } = usePayjoinSessions();
  const v = receives.find((r) => r.lock.id === id);
  const terminal = v !== undefined && isReceiveOutcome(v.screen);
  const walletOpen = useWalletOpen(v?.lock.walletId ?? "");
  const [summary, setSummary] = useState<ReceivedSummary | null>(null);

  useEffect(() => {
    if (!terminal) return;
    let live = true;
    // The amounts first: once seen, the record goes from the store
    void receiveRecord(id).catch(() => null).then((rec) => {
      // Unmounted before the read came back: not shown, so not seen
      if (!live) return;
      if (rec) setSummary(receivedSummary(rec));
      return markReceiveSeen(id);
    }).catch(() => {});
    return () => { live = false; };
  }, [id, terminal, receiveRecord, markReceiveSeen]);

  if (!v) return null;
  const { lock, screen } = v;
  if (!terminal) {
    return <p role="status" data-testid="pj-receive-status" className="text-[13px] text-foreground leading-relaxed">{receiveStatus(t, v, walletOpen)}</p>;
  }

  const sats = t("common.sats", { defaultValue: "sats" });
  const paidBy = lock.paidBy;
  const pjHash = screen === "received-payjoin" && paidBy && summary ? `tx=${paidBy}&pj=${summary.claim}` : null;
  /** On the home page the hash route opens the Payjoin view in place; elsewhere the link loads it */
  const view = (e: MouseEvent<HTMLAnchorElement>) => {
    if (pjHash && window.location.pathname === "/") { e.preventDefault(); setHash(pjHash); }
  };

  return (
    <section role="status" data-testid={`pj-receive-${screen}`} className="space-y-2 text-[13px]">
      <p className="text-[15px] font-medium text-foreground">{receiveStatus(t, v)}</p>
      {screen === "received-payjoin" && summary && (
        <dl data-testid="pj-receive-outcome-amounts" className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1">
          <dt className="text-muted">{t("wallet.payjoin.receive.fromSenderLabel", { defaultValue: "From the sender:" })}</dt>
          <dd className="text-foreground num text-right">{fmtN(summary.payment)} {sats}</dd>
          <dt className="text-muted">{t("wallet.payjoin.receive.coinJoined", { defaultValue: "Your coin that joined:" })}</dt>
          <dd className="text-foreground num text-right">{fmtN(summary.coin)} {sats} <span className="font-mono text-muted">({short(lock.reservedOutpoint ?? "")})</span></dd>
          <dt className="text-muted">{t("wallet.payjoin.receive.feeShare", { defaultValue: "Your share of the fee:" })}</dt>
          <dd className="text-foreground num text-right">{fmtN(summary.feeShare)} {sats}</dd>
        </dl>
      )}
      {screen === "received-plain" && (
        <p data-testid="pj-receive-why" className="text-foreground leading-relaxed">
          {plainReason(t, lock)}
          {lock.reservedOutpoint !== undefined && <> {t("wallet.payjoin.receive.coinFree", { defaultValue: "Your coin that would have joined is free again." })}</>}
        </p>
      )}
      {screen === "ended" && (
        <p data-testid="pj-receive-why" className="text-foreground leading-relaxed">
          {lock.endKind === "check-failed"
            ? t("wallet.payjoin.receive.why.checkFailed", { defaultValue: "The sender's payment did not pass the checks, so it was not broadcast." })
            : lock.sent === "original"
              ? t("wallet.payjoin.receive.why.rejected", { defaultValue: "The network refused the sender's normal payment." })
              : null}
          {" "}{t("wallet.payjoin.receive.endedHelp", { defaultValue: "Nothing was received. The address stays in this wallet and still accepts payments." })}
        </p>
      )}
      {screen === "expired" && (
        <p data-testid="pj-receive-why" className="text-foreground leading-relaxed">
          {t("wallet.payjoin.receive.expiredHelp", { defaultValue: "No payment came within 24 hours. The address stays in this wallet and still accepts payments." })}
        </p>
      )}
      {pjHash && lock.network === network && (
        <a href={`/#${pjHash}`} data-testid="pj-receive-view" onClick={view}
          className="inline-flex items-center min-h-[44px] text-bitcoin hover:text-bitcoin-hover underline-offset-2 hover:underline">
          {t("wallet.payjoin.receive.seeAsOthers", { defaultValue: "See it as others see it" })}
        </a>
      )}
    </section>
  );
}

/** "Signature needed. Sign within m:ss" (receive spec section 9), ticking every second */
function SignLeft({ deadline }: { deadline?: number }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const need = t("wallet.payjoin.receive.signNeeded", { defaultValue: "Signature needed." });
  if (deadline === undefined) return <p className="text-severity-medium">{need}</p>;
  const s = Math.ceil(Math.max(0, deadline - now) / 1000);
  const time = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  return <p role="timer" className="text-severity-medium num">{need} {t("wallet.psbt.signWithin", { time, defaultValue: "Sign within {{time}}" })}</p>;
}

const BTN = "min-h-[44px] px-3 rounded-lg border border-card-border text-[13px] text-foreground transition-colors cursor-pointer";

/** One banner per receive session of this wallet still needing the user: "Receiving with Payjoin, 23 h left. [Open] [Stop]". */
export function ReceiveBanners({ walletId, network, onOpen }: { walletId: string; network: BitcoinNetwork; onOpen: (lock: ReceiveLock) => void }) {
  const { t } = useTranslation();
  const { receives, stopReceive } = usePayjoinSessions();
  const [now, setNow] = useState(() => Date.now());
  const [failed, setFailed] = useState<string | null>(null);
  const walletOpen = useWalletOpen(walletId);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const mine = receives.filter((r) => r.lock.walletId === walletId && r.lock.network === network && !isReceiveClosed(r));
  if (mine.length === 0) return null;
  return (
    <div className="space-y-2">
      {mine.map((v) => {
        const { lock } = v;
        const terminal = isReceiveOutcome(v.screen);
        const hours = Math.max(1, Math.ceil((lock.expiresAt - now) / 3_600_000));
        const sign = v.screen === "sign";
        return (
          <div key={lock.id} role="status" data-testid="pj-receive-banner"
            className={`flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3 rounded-lg border px-4 py-2 ${sign ? "border-severity-medium/40 bg-severity-medium/10" : "border-bitcoin/30 bg-bitcoin/5"}`}>
            <div className="min-w-0 flex-1 text-[13px] leading-relaxed">
              <p className="text-foreground">
                {terminal ? receiveStatus(t, v) : t("wallet.payjoin.receive.bannerLeft", { hours, defaultValue: "Receiving with Payjoin, {{hours}} h left" })}
                {lock.amount !== undefined && <span className="num text-muted"> ({fmtN(lock.amount)} {t("common.sats", { defaultValue: "sats" })})</span>}
              </p>
              {!terminal && v.screen !== "open" && (sign
                ? <SignLeft deadline={lock.signDeadline} />
                : <p className="text-muted">{receiveStatus(t, v, walletOpen)}</p>)}
              {failed === lock.id && <p role="alert" className="text-severity-high">{t("wallet.payjoin.actFailed", { defaultValue: "This change could not be saved on this device. Try again." })}</p>}
            </div>
            <div className="flex gap-2 shrink-0">
              <button type="button" data-testid="pj-receive-banner-open" onClick={() => onOpen(lock)} className={`${BTN} hover:border-bitcoin/50 hover:text-bitcoin`}>
                {t("wallet.payjoin.receive.open", { defaultValue: "Open" })}
              </button>
              {/* Nothing to stop once stopped, or once a payment is confirming (Stop there only marks it) */}
              {!terminal && lock.endKind !== "stopped" && lock.state !== "confirming" && (
                <button type="button" data-testid="pj-receive-banner-stop" onClick={() => { setFailed(null); stopReceive(lock.id).catch(() => setFailed(lock.id)); }}
                  className={`${BTN} hover:border-severity-high/50 hover:text-severity-high`}>
                  {t("wallet.payjoin.receive.stopShort", { defaultValue: "Stop" })}
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
