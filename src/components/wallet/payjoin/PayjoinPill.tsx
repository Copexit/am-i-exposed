"use client";

import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { usePathname, useRouter } from "next/navigation";
import { AlertTriangle, ArrowLeftRight } from "lucide-react";
import { useNetwork } from "@/context/NetworkContext";
import { openPayjoinSession, payjoinHandoff, payjoinOpenRequest, usePayjoinSessions } from "@/hooks/usePayjoinSessions";
import { isOutcome } from "@/lib/payjoin/machine";
import { fmtN } from "@/lib/format";
import { confirmDialog } from "@/lib/platform";

const PayjoinDialog = lazy(() => import("./PayjoinDialog").then(m => ({ default: m.PayjoinDialog })));

const PILL = "inline-flex items-center gap-1.5 h-7 rounded-full border px-2.5 text-xs font-medium whitespace-nowrap";
const FOCUS = "focus-visible:outline-2 focus-visible:outline-bitcoin focus-visible:outline-offset-2";

/**
 * Open Payjoin payments in the header (web and native shell), like the Tor pill:
 * "Payjoin payment in progress (n)" opens the payment (a list first when there are
 * several); a store that cannot be read and unreadable records get their own pill.
 */
export function PayjoinPill() {
  const { t } = useTranslation();
  const { sessions, openCount, status, corrupt, discard } = usePayjoinSessions();
  const [menu, setMenu] = useState<"sessions" | "corrupt" | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const open = sessions.filter(s => !(s.lock.seenAt !== undefined && (isOutcome(s.screen) || s.lock.stopKind === "not-sent")));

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
        <button type="button" data-testid="pj-pill" aria-expanded={open.length > 1 ? menu === "sessions" : undefined}
          onClick={() => (open.length === 1 ? openPayjoinSession(open[0]!.lock.id) : setMenu(m => (m === "sessions" ? null : "sessions")))}
          className={`${PILL} ${FOCUS} cursor-pointer border-bitcoin/40 bg-bitcoin/10 text-bitcoin`}>
          <ArrowLeftRight size={12} aria-hidden="true" />
          {t("wallet.payjoin.pill", { n: openCount, defaultValue: "Payjoin payment in progress ({{n}})" })}
        </button>
      )}
      {menu === "sessions" && (
        <ul className={panel}>
          {open.map(s => (
            <li key={s.lock.id}>
              <button type="button" data-testid="pj-pill-session" onClick={() => { setMenu(null); openPayjoinSession(s.lock.id); }}
                className={`w-full rounded-lg px-3 min-h-[44px] text-left text-[13px] hover:bg-surface-inset cursor-pointer ${FOCUS}`}>
                <span className="block num text-foreground">{fmtN(s.lock.recipient.amount)} {t("common.sats", { defaultValue: "sats" })}</span>
                <span className="block font-mono text-[11px] text-muted truncate">{s.lock.recipient.label ?? s.lock.recipient.address}</span>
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
 * The app-wide Payjoin dialog (opened from the pill or a failed broadcast), outside any
 * wallet: it works without the wallet loaded. Opening a session on another network
 * switches the app to it first, so the hand-off is analyzed and broadcast there.
 */
export function PayjoinHost() {
  const id = useSyncExternalStore(payjoinOpenRequest.subscribe, payjoinOpenRequest.get, () => null);
  const { sessions } = usePayjoinSessions();
  const { network, setNetwork } = useNetwork();
  const router = useRouter();
  const pathname = usePathname();
  const sessionNetwork = sessions.find(s => s.lock.id === id)?.lock.network;
  const switched = useRef<string | null>(null);

  useEffect(() => {
    if (!id || !sessionNetwork || switched.current === id) return;
    switched.current = id;
    if (sessionNetwork !== network) setNetwork(sessionNetwork);
  }, [id, sessionNetwork, network, setNetwork]);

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
        onClose={() => { switched.current = null; payjoinOpenRequest.set(null); }}
      />
    </Suspense>
  );
}
