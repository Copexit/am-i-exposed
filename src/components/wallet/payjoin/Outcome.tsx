"use client";

import { useEffect, useState, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { Check, Copy } from "lucide-react";
import * as btc from "@scure/btc-signer";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import { truncateId } from "@/lib/constants";
import { fmtN } from "@/lib/format";
import { copyToClipboard } from "@/lib/clipboard";
import { setHash } from "@/lib/hash-nav";
import { prevoutsOfPsbt } from "@/lib/payjoin/psbt";
import type { PayjoinRecord } from "@/lib/payjoin/store";
import type { PjScreen } from "@/lib/payjoin/machine";
import { PRIMARY, SECONDARY, StepHeading } from "./ui";

const RAW_OPTS = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true } as const;
const b64ToBytes = (s: string) => Uint8Array.from(atob(s.trim()), c => c.charCodeAt(0));

/** Fee of what was paid, from the record alone (no lookup); null when the record cannot tell. */
export function paidFee(rec: PayjoinRecord, screen: PjScreen): number | null {
  const { lock, progress } = rec;
  try {
    let ins = 0, outs = 0;
    if (screen === "paid-payjoin") {
      if (!progress?.proposal) return null;
      const tx = btc.Transaction.fromPSBT(b64ToBytes(progress.proposal), RAW_OPTS);
      const prev = prevoutsOfPsbt(progress.proposal);
      for (let i = 0; i < tx.inputsLength; i++) {
        const inp = tx.getInput(i);
        const p = prev.get(`${bytesToHex(inp.txid!)}:${inp.index}`);
        if (!p) return null;
        ins += Number(p.amount);
      }
      for (let i = 0; i < tx.outputsLength; i++) outs += Number(tx.getOutput(i).amount!);
    } else {
      if (!progress) return null;
      ins = progress.inputs.reduce((a, i) => a + i.value, 0);
      const orig = btc.Transaction.fromRaw(hexToBytes(lock.originalTx), RAW_OPTS);
      for (let i = 0; i < orig.outputsLength; i++) outs += Number(orig.getOutput(i).amount!);
    }
    return ins - outs >= 0 ? ins - outs : null;
  } catch { return null; }
}

export function Outcome({ screen, rec, appNetwork, onClose }: { screen: PjScreen; rec: PayjoinRecord; appNetwork: BitcoinNetwork; onClose: () => void }) {
  const { t } = useTranslation();
  const { lock } = rec;
  const confirming = lock.state === "confirming";
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(id);
  }, [copied]);
  const [title, sub] =
    screen === "paid-payjoin"
      ? [confirming ? t("wallet.payjoin.paidPayjoinConfirming", { defaultValue: "Paid with Payjoin, confirming" }) : t("wallet.payjoin.paidPayjoin", { defaultValue: "Paid with Payjoin" }), null]
      : screen === "paid-fallback"
      ? confirming
        ? [t("wallet.payjoin.sentNormally", { defaultValue: "Sent normally, confirming" }), t("wallet.payjoin.sentNormallyHelp", { defaultValue: "The original payment is on its way. These coins stay locked until it confirms." })]
        : [t("wallet.payjoin.paidFallback", { defaultValue: "Paid normally" }), t("wallet.payjoin.paidFallbackHelp", { defaultValue: "The recipient sent your original payment. You paid normally, without Payjoin." })]
      : [t("wallet.payjoin.spentElsewhere", { defaultValue: "These coins were spent in another transaction" }), t("wallet.payjoin.spentElsewhereHelp", { defaultValue: "Neither the original nor the Payjoin can confirm now. Check the payment with the recipient." })];

  const paid = screen === "paid-payjoin" || screen === "paid-fallback";
  const txid = screen === "paid-payjoin" ? lock.payjoinTxid : lock.originalTxid;
  const fee = paid ? paidFee(rec, screen) : null;
  const amount = fmtN(lock.recipient.amount);

  /** On the home page the hash route opens the result in place; elsewhere the link loads it */
  const view = (e: MouseEvent<HTMLAnchorElement>) => {
    if (window.location.pathname === "/") { e.preventDefault(); setHash(`tx=${txid}`); }
    onClose();
  };

  return (
    <div data-testid={`pj-${screen}`} className="space-y-5">
      <StepHeading sub={sub}>{title}</StepHeading>
      {paid && txid && (
        <div className="space-y-2 text-[15px] text-foreground">
          <p data-testid="pj-paid-summary">
            {fee === null
              ? t("wallet.payjoin.paidSummaryNoFee", { amount, defaultValue: "You paid {{amount}} sats to the recipient." })
              : t("wallet.payjoin.paidSummary", { amount, fee: fmtN(fee), defaultValue: "You paid {{amount}} sats to the recipient; fee {{fee}} sats." })}
          </p>
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted">
            <span>{confirming ? t("wallet.payjoin.waitingConfirmation", { defaultValue: "Waiting for confirmation" }) : t("wallet.payjoin.confirmed", { defaultValue: "Confirmed" })}</span>
            <span aria-hidden="true">-</span>
            <span className="font-mono selectable" title={txid}>{truncateId(txid)}</span>
            <button type="button" aria-label={t("wallet.payjoin.copyTxid", { defaultValue: "Copy transaction ID" })}
              onClick={async () => { if (await copyToClipboard(txid)) setCopied(true); }}
              className="inline-flex items-center justify-center size-8 rounded-md hover:text-foreground cursor-pointer focus-visible:outline-2 focus-visible:outline-bitcoin">
              {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            </button>
            {copied && <span role="status" className="text-severity-good">{t("common.copied", { defaultValue: "Copied" })}</span>}
          </p>
        </div>
      )}
      {screen === "paid-payjoin" && confirming && (
        <p data-testid="pj-rbf-note" className="text-[13px] text-muted leading-relaxed">
          {t("wallet.payjoin.rbfNote", { defaultValue: "This Payjoin cannot be fee-bumped by the sender alone, because the recipient's input would need a new signature. If it stays stuck, spend the same coins to yourself with a higher fee in your wallet to replace it." })}
        </p>
      )}
      <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-3">
        <button type="button" onClick={onClose} className={SECONDARY}>{t("common.close", { defaultValue: "Close" })}</button>
        {paid && txid && lock.network === appNetwork && (
          <a href={`/#tx=${txid}`} data-testid="pj-view-tx" onClick={view} className={PRIMARY}>{t("wallet.payjoin.viewTx", { defaultValue: "View transaction" })}</a>
        )}
      </div>
    </div>
  );
}
