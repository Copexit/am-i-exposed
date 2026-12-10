"use client";

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { motion, useReducedMotion } from "motion/react";
import { ArrowRight, Check, EyeOff, Link2, Lock } from "lucide-react";
import type { MempoolTransaction } from "@/lib/api/types";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import type { ResultViewModel } from "@/lib/view/tx-view-model";
import { formatPayjoinClaim, outsiderReading, payjoinNet, type ClaimText, type Party, type PayjoinClaim, type PayjoinView } from "@/lib/view/payjoin-claim";
import { PREVIEW_TXID } from "@/lib/input/local-tx";
import { buildAnalystReadings } from "@/components/stage/analyst";
import { PARTY_EASE, PARTY_VAR, PayjoinViewSwitch } from "@/components/stage/PayjoinViewSwitch";
import { shareUrl } from "@/lib/share-url";
import { copyToClipboard } from "@/lib/clipboard";
import { formatSats } from "@/lib/format";

interface PayjoinCardProps {
  tx: MempoolTransaction;
  vm: ResultViewModel;
  claim: PayjoinClaim;
  view: PayjoinView;
  onViewChange: (v: PayjoinView) => void;
  network: BitcoinNetwork;
  /** Absent: no Hide button */
  onHide?: () => void;
  /** This party is labelled "You" (the user's own payment) */
  you?: Party;
  /** Embedded in a dialog: only the shown view takes room, so the card fits its content */
  compact?: boolean;
}

const btn = "inline-flex items-center gap-1.5 h-11 sm:h-8 px-3 rounded-md text-[13px] cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-bitcoin";

/**
 * The claimed Payjoin of a tx result: who paid what per the link's claim (Clear view),
 * set against what the chain shows (Everyone else's view). The claim is never inferred or scored.
 */
export function PayjoinCard({ tx, vm, claim, view, onViewChange, network, onHide, you, compact }: PayjoinCardProps) {
  const { t, i18n } = useTranslation();
  const reduce = useReducedMotion();
  const [confirming, setConfirming] = useState(false);
  const [copied, setCopied] = useState(false);
  const ids = useId();
  const copyRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // The clicked button unmounts: move focus to the confirm's Copy, then back to the trigger.
  const touched = useRef(false);
  useEffect(() => {
    if (!touched.current) return;
    (confirming ? copyRef : triggerRef).current?.focus();
  }, [confirming]);
  const confirm = (on: boolean) => { touched.current = true; setConfirming(on); };

  /** An unsigned proposal (Payjoin dialog): not from a link, nothing to share */
  const preview = tx.txid === PREVIEW_TXID;
  const net = useMemo(() => payjoinNet(tx, claim), [tx, claim]);
  const story = useMemo(() => outsiderReading(tx, claim, buildAnalystReadings(vm)), [tx, claim, vm]);

  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(id);
  }, [copied]);

  /** `...Sat` params are raw sats, shown with formatSats. */
  const say = (c: ClaimText) => {
    const params = Object.fromEntries(Object.entries(c.params ?? {}).map(([k, v]) => [k, k.endsWith("Sat") && typeof v === "number" ? formatSats(v, i18n.language) : v]));
    return t(c.key, { defaultValue: c.defaultValue, ...params });
  };

  const copy = async () => {
    confirm(false);
    if (await copyToClipboard(`${shareUrl(tx.txid, "txid", network)}&pj=${formatPayjoinClaim(claim)}`)) setCopied(true);
  };

  const figures: { label: string; sats: number; color?: string }[] = net ? [
    { label: you === "s" ? t("results.payjoin.youPaid", { defaultValue: "You paid" }) : t("results.payjoin.senderPaid", { defaultValue: "Sender paid" }), sats: net.senderNet, color: PARTY_VAR.s },
    { label: you === "r" ? t("results.payjoin.youReceived", { defaultValue: "You received" }) : t("results.payjoin.recipientReceived", { defaultValue: "Recipient received" }), sats: net.recipientNet, color: PARTY_VAR.r },
    { label: t("results.payjoin.fee", { defaultValue: "Fee" }), sats: net.fee },
  ] : [];

  const panels: Record<PayjoinView, ReactNode> = {
    clear: net ? (
      <>
        <dl className="grid gap-2 sm:grid-cols-3">
          {figures.map((f) => (
            <div key={f.label} className="rounded-lg bg-surface-inset px-3 py-2.5">
              <dt className="flex items-center gap-1.5 text-[13px] text-muted">
                {f.color && <span aria-hidden="true" className="size-2 rounded-full" style={{ background: f.color }} />}
                {f.label}
              </dt>
              <dd className="mt-0.5 font-mono text-[15px] tabular-nums text-foreground">{formatSats(f.sats, i18n.language)}</dd>
            </div>
          ))}
        </dl>
        {!preview && <p className="mt-3 text-[13px] text-faint">{t("results.payjoin.claimedNote", { defaultValue: "Claimed by this link, not proof of payment." })}</p>}
      </>
    ) : (
      <p className="text-[14px] text-muted">{t("results.payjoin.noTotals", { defaultValue: "The amounts in this claim don't add up, so no totals are shown." })}</p>
    ),
    outsider: (
      <>
        <p className="text-[15px] text-foreground">{say(story.summary)}</p>
        {story.readings.length > 0 && (
          <ul className="mt-3 space-y-2">
            {story.readings.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[14px]">
                {r.wrong ? (
                  <>
                    <s className="text-muted line-through decoration-1">{say(r.outsider)}</s>
                    <ArrowRight size={13} aria-hidden="true" className="text-faint" />
                    <span className="text-foreground">{say(r.truth)}</span>
                  </>
                ) : (
                  <>
                    <span className="text-foreground">{say(r.outsider)}</span>
                    <Check size={14} role="img" aria-label={t("results.payjoin.right", { defaultValue: "They get this right" })} className="text-muted" />
                    <span className="text-muted">{say(r.truth)}</span>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </>
    ),
  };

  const ease = [0.22, 1, 0.36, 1] as const;

  return (
    <section data-testid="payjoin-card" aria-labelledby="payjoin-card-title" className="relative overflow-hidden rounded-xl border border-hairline bg-surface-1 shadow-(--shadow-card) p-4 sm:p-5 print:hidden">
      {/* Top accent: the two party hues in the clear view, neutral in everyone else's view */}
      <span aria-hidden="true" className="absolute inset-x-0 top-0 h-0.5 bg-hairline-strong" />
      <span aria-hidden="true" className="absolute inset-x-0 top-0 h-0.5" style={{ background: `linear-gradient(90deg, ${PARTY_VAR.s}, ${PARTY_VAR.r})`, opacity: view === "clear" ? 1 : 0, transition: `opacity ${PARTY_EASE}` }} />

      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Lock size={15} aria-hidden="true" className="text-muted" />
        <h3 id="payjoin-card-title" className="text-[15px] font-semibold tracking-tight">{preview ? t("results.payjoin.titlePreview", { defaultValue: "Who owns what in this Payjoin" }) : t("results.payjoin.title", { defaultValue: "Payjoin, claimed by this link" })}</h3>
        <span className="inline-flex items-center gap-1 rounded-full border border-hairline-strong bg-surface-inset px-2.5 py-0.5 text-[12px] font-medium text-foreground">
          <EyeOff size={12} aria-hidden="true" />
          {t("results.payjoin.chip", { defaultValue: "Only visible to you" })}
        </span>
      </div>
      {!preview && <p className="mt-1.5 max-w-[70ch] text-[13px] text-faint">
        {t("results.payjoin.detail", { defaultValue: "From the # part of this link. It is never sent to any server. Your browser history keeps the link, and anyone you share it with sees this too." })}
      </p>}

      <PayjoinViewSwitch view={view} onChange={onViewChange} idBase={ids} className="mt-4 w-full sm:w-fit" />

      {/* Both views share one grid cell, so the card keeps its height and the diagram below never jumps (compact: the hidden view takes no room) */}
      <div className="mt-4 grid">
        {(["clear", "outsider"] as const).filter((v) => !compact || v === view).map((v) => {
          const on = v === view;
          return (
            <motion.div
              key={v}
              role="tabpanel"
              id={`${ids}-panel-${v}`}
              aria-labelledby={`${ids}-tab-${v}`}
              aria-hidden={!on}
              inert={!on}
              initial={false}
              animate={reduce ? { opacity: on ? 1 : 0 } : { opacity: on ? 1 : 0, y: on ? 0 : v === "clear" ? -8 : 8 }}
              // The old view leaves quickly before the new one settles in, so the two never read on top of each other.
              transition={on ? { duration: 0.3, delay: 0.15, ease } : { duration: 0.15, ease }}
              className={`col-start-1 row-start-1 ${on ? "" : "pointer-events-none"}`}
            >
              {panels[v]}
            </motion.div>
          );
        })}
      </div>

      {!preview && <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-hairline pt-3">
        {confirming ? (
          <>
            <p role="alert" className="basis-full text-[13px] text-muted">{t("results.payjoin.copyWarning", { defaultValue: "Anyone with this link sees which coins are whose." })}</p>
            <button ref={copyRef} type="button" onClick={() => void copy()} className={`${btn} bg-surface-2 text-foreground hover:bg-surface-inset`}>
              {t("common.copy", { defaultValue: "Copy" })}
            </button>
            <button type="button" onClick={() => confirm(false)} className={`${btn} text-muted hover:text-foreground`}>
              {t("common.cancel", { defaultValue: "Cancel" })}
            </button>
          </>
        ) : (
          <>
            <button ref={triggerRef} type="button" onClick={() => confirm(true)} className={`${btn} text-muted hover:text-foreground hover:bg-surface-2`}>
              {copied ? <Check size={13} aria-hidden="true" /> : <Link2 size={13} aria-hidden="true" />}
              {t("results.payjoin.copyWithView", { defaultValue: "Copy link with Payjoin view" })}
            </button>
            {copied && <span role="status" className="text-[13px] text-severity-good">{t("common.copied", { defaultValue: "Copied" })}</span>}
            {onHide && <button type="button" onClick={onHide} className={`${btn} ml-auto text-muted hover:text-foreground hover:bg-surface-2`}>
              <EyeOff size={13} aria-hidden="true" />
              {t("results.payjoin.hide", { defaultValue: "Hide" })}
            </button>}
          </>
        )}
      </div>}
    </section>
  );
}
