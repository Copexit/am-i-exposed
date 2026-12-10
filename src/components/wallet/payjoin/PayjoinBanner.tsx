"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeftRight, Info } from "lucide-react";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import type { PaymentRequest } from "@/lib/payjoin/bip21";
import type { ParsedUri, PjInfo } from "@/lib/payjoin/types";
import { getSigner, setSigner, signerSupport, type SignerDevice } from "@/lib/payjoin/signer";
import { rememberSigner } from "@/components/wallet/sign/build";
import { SignerQuestion, useSignerName } from "./SignerQuestion";

export type PayjoinReason = "v1" | "expired" | "p2pkh" | "signer" | "used" | "store" | "invalid";

export type PayjoinMode =
  | { kind: "none" }
  | { kind: "checking" }
  /** Everything else allows Payjoin: which device signs? */
  | { kind: "ask" }
  | { kind: "off"; reason: PayjoinReason }
  /** "Pay normally instead" */
  | { kind: "declined" }
  | { kind: "on"; pj: PjInfo; signer: SignerDevice };

/** What the engine and the store said about one URI. parsed null: unreadable. */
interface UriCheck { uri: string; parsed: ParsedUri | null; expired: boolean; used: boolean | "unavailable" | null }

async function checkUri(uri: string): Promise<UriCheck> {
  let parsed: ParsedUri | null = null;
  try {
    const { loadPayjoinEngine } = await import("@/lib/payjoin/engine");
    parsed = await (await loadPayjoinEngine()).parseUri(uri);
  } catch { /* unreadable */ }
  const pj = parsed?.pj;
  if (!pj || pj.version !== "v2") return { uri, parsed, expired: false, used: null };
  if (pj.expiresAt !== null && pj.expiresAt * 1000 <= Date.now()) return { uri, parsed, expired: true, used: null };
  if (!pj.mailboxIdHash) return { uri, parsed: null, expired: false, used: null };
  try {
    const { payjoinStore } = await import("@/lib/payjoin/store");
    return { uri, parsed, expired: false, used: await payjoinStore().isMailboxUsed(pj.mailboxIdHash) };
  } catch {
    // StoreUnavailable: never assume the request is unused
    return { uri, parsed, expired: false, used: "unavailable" };
  }
}

/**
 * Payment mode for the entered request (spec sections 3 and 4). The engine loads only
 * once a request with `pj` is entered in a wallet that can use it.
 */
export function usePayjoinMode({ request, walletType, walletId, query, mailboxKey }: {
  request: PaymentRequest | null;
  walletType: ScriptType;
  /** null: Payjoin is not offered here (no single-sig wallet to build with, or nowhere to hand it over) */
  walletId: string | null;
  /** The wallet as scanned: the signer answer also goes into its vault entry while the wallet lock is on */
  query?: string;
  /** Changes when the open sessions' mailboxes change: the used-mailbox check runs again */
  mailboxKey: string;
}) {
  const [check, setCheck] = useState<UriCheck | null>(null);
  const [declined, setDeclined] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [chosen, setChosen] = useState<{ id: string; d: SignerDevice } | null>(null);
  const signer = walletId === null ? null : chosen?.id === walletId ? chosen.d : getSigner(walletId);
  const uri = request?.pj && walletId !== null && walletType !== "p2pkh" ? request.uri : null;

  useEffect(() => {
    if (!uri) return;
    let live = true;
    void checkUri(uri).then(c => { if (live) setCheck(c); });
    return () => { live = false; };
  }, [uri, mailboxKey]);

  const mode: PayjoinMode = (() => {
    if (!request?.pj || walletId === null) return { kind: "none" };
    if (walletType === "p2pkh") return { kind: "off", reason: "p2pkh" };
    if (declined === request.uri) return { kind: "declined" };
    if (check?.uri !== request.uri) return { kind: "checking" };
    if (!check.parsed) return { kind: "off", reason: "invalid" };
    const pj = check.parsed.pj;
    if (!pj) return { kind: "none" };
    if (pj.version !== "v2") return { kind: "off", reason: "v1" };
    if (check.expired) return { kind: "off", reason: "expired" };
    if (check.used === "unavailable") return { kind: "off", reason: "store" };
    if (check.used) return { kind: "off", reason: "used" };
    if (signer === null || editing) return { kind: "ask" };
    if (signerSupport(signer) === "blocked") return { kind: "off", reason: "signer" };
    return { kind: "on", pj, signer };
  })();

  return {
    mode,
    signer,
    editing,
    chooseSigner: (d: SignerDevice) => {
      if (walletId === null) return;
      if (query) rememberSigner(query, walletType, d);
      else setSigner(walletId, d);
      setChosen({ id: walletId, d });
      setEditing(false);
    },
    setEditing,
    decline: () => setDeclined(request?.uri ?? null),
    undecline: () => setDeclined(null),
  };
}

/** Small pill: Payjoin sending is not yet tested against real recipient wallets or hardware */
export function ExperimentalBadge() {
  const { t } = useTranslation();
  return (
    <span data-testid="pj-experimental" className="inline-block shrink-0 rounded-full border border-severity-medium/40 bg-severity-medium/10 px-2 py-0.5 text-[11px] font-medium leading-none text-severity-medium">
      {t("wallet.payjoin.experimental", { defaultValue: "Experimental" })}
    </span>
  );
}

const LINE = "flex items-start gap-2 text-[13px] leading-relaxed";
const LINK = "text-bitcoin hover:text-bitcoin-hover underline-offset-2 hover:underline cursor-pointer";

type FocusTarget = "device" | "change" | "use" | "normal";

/**
 * Banner, signer question or one-line reason for the entered request; nothing without `pj`.
 * One live region, always mounted, whose content changes. A state change the user caused
 * moves focus to the control that now answers it (the button they pressed is gone).
 */
export function PayjoinBanner({ state }: { state: ReturnType<typeof usePayjoinMode> }) {
  const { t } = useTranslation();
  const name = useSignerName();
  const { mode, signer } = state;
  const box = useRef<HTMLDivElement>(null);
  const want = useRef<FocusTarget | null>(null);
  const focusNext = (target: FocusTarget) => { want.current = target; };
  useEffect(() => {
    if (!want.current) return;
    const el = box.current?.querySelector<HTMLElement>(`[data-pj-focus="${want.current}"]`);
    if (el) { el.focus(); want.current = null; }
  });
  const decline = () => { focusNext("use"); state.decline(); };
  const changeDevice = (
    <button type="button" data-pj-focus="change" onClick={() => { focusNext("device"); state.setEditing(true); }} className={LINK}>
      {t("wallet.payjoin.changeDevice", { defaultValue: "Change device" })}
    </button>
  );

  let content: ReactNode = null;
  if (mode.kind === "checking") {
    content = <p className={`${LINE} text-muted`}>{t("wallet.payjoin.checking", { defaultValue: "Checking the Payjoin request..." })}</p>;
  } else if (mode.kind === "ask") {
    content = (
      <SignerQuestion
        current={signer}
        onChoose={d => { focusNext("change"); state.chooseSigner(d); }}
        onPayNormally={decline}
        onCancel={state.editing && signer ? () => { focusNext("change"); state.setEditing(false); } : undefined}
      />
    );
  } else if (mode.kind === "declined") {
    content = (
      <p data-testid="payjoin-declined" className={`${LINE} text-muted`}>
        <span>
          {t("wallet.payjoin.declined", { defaultValue: "Paying normally, without Payjoin." })}{" "}
          <button type="button" data-pj-focus="use" onClick={() => { focusNext("normal"); state.undecline(); }} className={LINK}>{t("wallet.payjoin.useIt", { defaultValue: "Use Payjoin" })}</button>
        </span>
      </p>
    );
  } else if (mode.kind === "off") {
    content = (
      <p data-testid="payjoin-reason" className={`${LINE} text-muted`}>
        <Info size={14} className="mt-[3px] shrink-0" aria-hidden="true" />
        <span>
          {t(`wallet.payjoin.reason.${mode.reason}`, { defaultValue: REASON_EN[mode.reason] })}
          {mode.reason === "signer" && <>{" "}{changeDevice}</>}
        </span>
      </p>
    );
  } else if (mode.kind === "on") {
    content = (
      <div data-testid="payjoin-banner" className="flex flex-col sm:flex-row sm:items-start gap-3 rounded-lg border border-bitcoin/30 bg-bitcoin/5 px-4 py-3">
        <ArrowLeftRight size={16} className="hidden sm:block mt-0.5 shrink-0 text-bitcoin" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">{t("wallet.payjoin.accepts", { defaultValue: "This recipient accepts Payjoin." })}<ExperimentalBadge /></p>
          <p className="text-[13px] text-muted leading-relaxed">
            {t("wallet.payjoin.signsWith", { device: name(mode.signer), defaultValue: "Signs with {{device}}." })} {changeDevice}
          </p>
          {signerSupport(mode.signer) === "unverified" && (
            <p className="text-[13px] text-muted leading-relaxed">
              {t("wallet.payjoin.unverified", { defaultValue: "Payjoin has not been tested with this device yet. Check every amount on its screen at both signatures." })}
            </p>
          )}
        </div>
        <button type="button" data-pj-focus="normal" onClick={decline} className={PAY_NORMALLY}>
          {t("wallet.payjoin.payNormally", { defaultValue: "Pay normally instead" })}
        </button>
      </div>
    );
  }
  return <div ref={box} aria-live="polite" data-testid="payjoin-live" className="empty:mb-0">{content}</div>;
}

const PAY_NORMALLY = "h-9 px-3 rounded-lg border border-card-border text-[13px] text-foreground hover:border-bitcoin/50 hover:text-bitcoin transition-colors cursor-pointer whitespace-nowrap self-start";

const REASON_EN: Record<PayjoinReason, string> = {
  v1: "This Payjoin version is not supported; you can pay normally.",
  expired: "This Payjoin request has expired; you can pay normally.",
  p2pkh: "Legacy (P2PKH) wallets cannot pay with Payjoin; you can pay normally.",
  signer: "This device cannot sign Payjoin transactions.",
  used: "This payment request was already used. Ask the recipient for a new one.",
  store: "Payjoin payments cannot be saved on this device right now; you can pay normally.",
  invalid: "This Payjoin request cannot be read; you can pay normally.",
};
