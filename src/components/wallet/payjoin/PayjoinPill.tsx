"use client";

import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { usePathname, useRouter } from "next/navigation";
import { AlertTriangle, ArrowLeftRight } from "lucide-react";
import { isClosed, isReceiveClosed, openPayjoinSession, payjoinHandoff, payjoinOpenRequest, receiveOpenRequest, usePayjoinSessions } from "@/hooks/usePayjoinSessions";
import { fmtN } from "@/lib/format";
import { confirmDialog } from "@/lib/platform";

const PayjoinDialog = lazy(() => import("./PayjoinDialog").then(m => ({ default: m.PayjoinDialog })));

const PILL = "inline-flex items-center gap-1.5 h-7 rounded-full border px-2.5 text-xs font-medium whitespace-nowrap";
const FOCUS = "focus-visible:outline-2 focus-visible:outline-bitcoin focus-visible:outline-offset-2";

/**
 * Open Payjoin sessions in the header (web and native shell), like the Tor pill:
 * "Payjoin in progress (n)" counts paying and receiving and opens the session (a list
 * first when there are several); amber while a receive waits for a signature. A store
 * that cannot be read and unreadable records get their own pill.
 */
export function PayjoinPill() {
  const { t } = useTranslation();
  const { sessions, receives, openCount, status, corrupt, discard } = usePayjoinSessions();
  const [menu, setMenu] = useState<"sessions" | "corrupt" | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const open = sessions.filter(s => !isClosed(s));
  const openRx = receives.filter(r => !isReceiveClosed(r));
  const signNeeded = openRx.some(r => r.screen === "sign");
  const signText = t("wallet.payjoin.pillSign", { defaultValue: "Signature needed" });
  const count = t("wallet.payjoin.pill", { n: openCount, defaultValue: "Payjoin in progress ({{n}})" });
  const label = signNeeded ? `${count}. ${signText}` : count;
  const openOne = () => {
    if (open.length === 1 && openRx.length === 0) openPayjoinSession(open[0]!.lock.id, open[0]!.lock.outpoints);
    else if (open.length === 0 && openRx.length === 1) receiveOpenRequest.set(openRx[0]!.lock.id);
    else setMenu(m => (m === "sessions" ? null : "sessions"));
  };
  const several = open.length + openRx.length > 1;

  useEffect(() => {
    if (!menu) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setMenu(null);
    };
    document.addEventListener("keydown", close);
    document.addEventListener("pointerdown", close);
    return () => { document.removeEventListener("keydown", close); document.removeEventListener("pointerdown", close); };
  }, [menu]);

  if (openCount === 0 && status === "ok" && corrupt.length === 0) return null;

  async function drop(id: string) {
    // A readable lock (only its progress is unreadable) keeps the coins locked and the payment listed
    const lockKept = sessions.some(s => s.lock.id === id);
    const message = lockKept
      ? t("wallet.payjoin.discardProgress", { defaultValue: "Discarding it forgets how far this Payjoin got. The payment stays listed, its coins stay locked, and the original payment can still be sent from it. Discard?" })
      : t("wallet.payjoin.discardRecord", { defaultValue: "Discarding it forgets this payment on this device and unlocks its coins. If its original payment was signed, the recipient may still broadcast it: check those coins in your wallet before spending them again. Discard?" });
    if (!(await confirmDialog(message, t("wallet.payjoin.recordUnreadable", { defaultValue: "A Payjoin record on this device cannot be read" })))) return;
    await discard(id).catch(() => {});
    setMenu(null);
  }

  const panel = "absolute right-0 top-full mt-2 z-50 w-72 rounded-xl border border-hairline-strong bg-surface-elevated shadow-2xl p-2 text-left";

  return (
    <div ref={ref} className="relative flex items-center gap-1.5">
      {status === "unavailable" && (
        <span role="status" className={`${PILL} border-severity-high/40 bg-severity-high/10 text-severity-high`}>
          <AlertTriangle size={12} aria-hidden="true" />
          <span className="max-w-[14rem] truncate">{t("wallet.payjoin.untracked", { defaultValue: "A Payjoin payment on this device cannot be tracked right now" })}</span>
        </span>
      )}
      {corrupt.length > 0 && (
        <button type="button" aria-expanded={menu === "corrupt"} onClick={() => setMenu(m => (m === "corrupt" ? null : "corrupt"))}
          className={`${PILL} ${FOCUS} cursor-pointer border-severity-high/40 bg-severity-high/10 text-severity-high`}>
          <AlertTriangle size={12} aria-hidden="true" />
          <span className="max-w-[14rem] truncate">{t("wallet.payjoin.recordUnreadable", { defaultValue: "A Payjoin record on this device cannot be read" })}</span>
        </button>
      )}
      {openCount > 0 && (
        <button type="button" data-testid="pj-pill" data-sign={signNeeded || undefined} aria-expanded={several ? menu === "sessions" : undefined}
          onClick={openOne}
          aria-label={label} title={label}
          className={`${PILL} ${FOCUS} cursor-pointer ${signNeeded ? "border-severity-medium/40 bg-severity-medium/10 text-severity-medium" : "border-bitcoin/40 bg-bitcoin/10 text-bitcoin"}`}>
          <ArrowLeftRight size={12} aria-hidden="true" />
          {/* Phones: the icon and the count */}
          <span aria-hidden="true" className="hidden sm:inline">{count}</span>
          <span aria-hidden="true" className="sm:hidden num">{openCount}</span>
        </button>
      )}
      {menu === "sessions" && (
        <ul className={panel}>
          {open.map(s => (
            <li key={s.lock.id}>
              <button type="button" data-testid="pj-pill-session" onClick={() => { setMenu(null); openPayjoinSession(s.lock.id, s.lock.outpoints); }}
                className={`w-full rounded-lg px-3 min-h-[44px] text-left text-[13px] hover:bg-surface-inset cursor-pointer ${FOCUS}`}>
                <span className="block num text-foreground">{t("wallet.payjoin.pillPaying", { amount: fmtN(s.lock.recipient.amount), defaultValue: "Paying {{amount}} sats" })}</span>
                <span className="block font-mono text-[11px] text-muted truncate">{s.lock.recipient.label ?? s.lock.recipient.address}</span>
              </button>
            </li>
          ))}
          {openRx.map(r => (
            <li key={r.lock.id}>
              <button type="button" data-testid="pj-pill-receive" onClick={() => { setMenu(null); receiveOpenRequest.set(r.lock.id); }}
                className={`w-full rounded-lg px-3 min-h-[44px] text-left text-[13px] hover:bg-surface-inset cursor-pointer ${FOCUS}`}>
                <span className="block num text-foreground">
                  {r.lock.amount !== undefined
                    ? t("wallet.payjoin.pillReceiving", { amount: fmtN(r.lock.amount), defaultValue: "Receiving {{amount}} sats" })
                    : t("wallet.payjoin.pillReceivingAny", { defaultValue: "Receiving" })}
                </span>
                {r.screen === "sign"
                  ? <span className="block text-[11px] font-medium text-severity-medium">{signText}</span>
                  : <span className="block font-mono text-[11px] text-muted truncate">{r.lock.address}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {menu === "corrupt" && (
        <div className={`${panel} space-y-2 p-3`}>
          <p className="text-[13px] text-muted leading-relaxed">{t("wallet.payjoin.unreadableHelp", { defaultValue: "Part of a saved Payjoin payment cannot be read on this device." })}</p>
          {corrupt.map(id => (
            <button key={id} type="button" data-testid="pj-pill-discard" onClick={() => void drop(id)}
              className={`w-full rounded-lg border border-severity-high/40 px-3 min-h-[40px] text-[13px] text-severity-high hover:bg-severity-high/10 cursor-pointer ${FOCUS}`}>
              {t("wallet.payjoin.discard", { defaultValue: "Discard this record" })}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * The app-wide Payjoin dialog (opened from the pill or a failed broadcast) when no loaded
 * wallet holds the session's coins: it works without the wallet. It opens on the app's
 * network; a session on another one says so and offers the switch (PayjoinDialog).
 */
export function PayjoinHost() {
  const id = useSyncExternalStore(payjoinOpenRequest.subscribe, payjoinOpenRequest.get, () => null);
  const router = useRouter();
  const pathname = usePathname();
  if (!id) return null;
  return (
    <Suspense fallback={null}>
      <PayjoinDialog
        key={id}
        sessionId={id}
        onSigned={(payload, opts) => {
          if (!opts) return;
          payjoinHandoff.send(payload, opts);
          if (pathname !== "/") router.push("/");
        }}
        onClose={() => payjoinOpenRequest.set(null)}
      />
    </Suspense>
  );
}
