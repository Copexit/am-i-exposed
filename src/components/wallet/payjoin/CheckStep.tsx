"use client";

import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Check, Loader2, Wallet } from "lucide-react";
import * as btc from "@scure/btc-signer";
import { useNetwork } from "@/context/NetworkContext";
import { createApiClient } from "@/lib/api/client";
import { bytesToHex, hexToBytes } from "@/lib/bitcoin/hex";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import { fmtN } from "@/lib/format";
import { psbtToLocalTx } from "@/lib/input/local-tx";
import { analyzeTransactionSync } from "@/lib/analysis/analyze-sync";
import { TX_BASE_SCORE } from "@/lib/scoring/score";
import { buildResultViewModel } from "@/lib/view/tx-view-model";
import type { PayjoinClaim, PayjoinView } from "@/lib/view/payjoin-claim";
import { claimFromSession, prevoutsOfPsbt, rebuildMetadata, verifyRecipientInputs } from "@/lib/payjoin/psbt";
import type { PayjoinRecord } from "@/lib/payjoin/store";
import { btcNetwork, walletKey, walletPayment, type WalletKey } from "@/lib/wallet/psbt-builder";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import type { Bookmark } from "@/hooks/useBookmarks";
import { walletDisplay } from "@/hooks/walletVault";
import { PayjoinCard } from "@/components/results/PayjoinCard";
import { KeyOriginFields, type useKeyOrigin } from "../sign/build";
import { PRIMARY, SECONDARY, StepHeading } from "./ui";

const RAW_OPTS = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true } as const;
const b64ToBytes = (s: string) => Uint8Array.from(atob(s.trim()), c => c.charCodeAt(0));

export const payScriptHex = (address: string, network: BitcoinNetwork) =>
  bytesToHex(btc.OutScript.encode(btc.Address(btcNetwork(network)).decode(address)));

const scriptKind = (s: Uint8Array) => { try { return btc.OutScript.decode(s).type; } catch { return "unknown"; } };

export interface Explained {
  claim: PayjoinClaim;
  added: { count: number; sats: number };
  /** The recipient's net gain is at most the requested amount */
  paymentOk: boolean;
  /** Sats of their own coin's fee the recipient pays out of the payment (BIP78 allows it) */
  recipientFee: number;
  /** Extra fee the sender pays compared with the Original, and the limit set at Review */
  extra: number;
  limit: number;
  /** The payment address the proposal pays instead of the request's, if it changed */
  substituted: string | null;
  typeMismatch: boolean;
  invalidSig: boolean;
  /** What Sign 2's device shows */
  payment: { address: string; sats: number } | null;
  change: { address: string; sats: number } | null;
  fee: number;
  netCost: number;
}

/** The proposal in plain numbers, all from the session record and the rebuilt PSBT: no backend lookup. */
export function explainProposal(rebuilt: string, rec: PayjoinRecord, network: BitcoinNetwork): Explained {
  const { lock } = rec;
  const progress = rec.progress!;
  const net = btcNetwork(network);
  const tx = btc.Transaction.fromPSBT(b64ToBytes(rebuilt), RAW_OPTS);
  const prev = prevoutsOfPsbt(rebuilt);
  const pay = payScriptHex(lock.recipient.address, network);
  const claim = claimFromSession(lock.originalTx, rebuilt, pay);
  const own = new Set(progress.inputs.map(i => i.outpoint));
  let sIn = 0, rIn = 0, rCount = 0, sOut = 0, rOut = 0, total = 0;
  let typeMismatch = false;
  for (let i = 0; i < tx.inputsLength; i++) {
    const inp = tx.getInput(i);
    const op = `${bytesToHex(inp.txid!)}:${inp.index}`;
    const p = prev.get(op);
    const v = Number(p?.amount ?? 0n);
    total += v;
    if (claim.inputs[i] === "s") sIn += v;
    else {
      rIn += v;
      rCount++;
      if (p && scriptKind(p.script) !== scriptKind(btc.OutScript.encode(btc.Address(net).decode(lock.recipient.address)))) typeMismatch = true;
    }
  }
  let payment: Explained["payment"] = null, change: Explained["change"] = null, substituted: string | null = null;
  let paysRequest = false;
  for (let i = 0; i < tx.outputsLength; i++) {
    const o = tx.getOutput(i);
    const v = Number(o.amount!);
    total -= v;
    let address = "";
    try { address = btc.Address(net).encode(btc.OutScript.decode(o.script!)); } catch { /* non-standard */ }
    if (claim.outputs[i] === "s") { sOut += v; change = { address, sats: v }; continue; }
    rOut += v;
    // The output paying the request's script; the first recipient output only when the address was substituted
    if (bytesToHex(o.script!) === pay) { paysRequest = true; payment = { address, sats: v }; }
    else if (!paysRequest && !payment) payment = { address, sats: v };
  }
  if (!paysRequest) substituted = payment?.address ?? "";
  // The sender's cost in the Original: own coins minus own outputs (anything but the payment)
  const orig = btc.Transaction.fromRaw(hexToBytes(lock.originalTx), RAW_OPTS);
  let origOwnOut = 0;
  for (let i = 0; i < orig.outputsLength; i++) if (bytesToHex(orig.getOutput(i).script!) !== pay) origOwnOut += Number(orig.getOutput(i).amount!);
  const origCost = progress.inputs.reduce((a, i) => a + i.value, 0) - origOwnOut;
  const netCost = sIn - sOut;
  return {
    // The recipient may pay part of its coin's fee from its output (less than the amount); more than the amount comes from the sender
    claim, added: { count: rCount, sats: rIn }, paymentOk: rOut - rIn <= lock.recipient.amount, recipientFee: Math.max(0, lock.recipient.amount - (rOut - rIn)),
    extra: netCost - origCost, limit: progress.options.feeContribution, substituted, typeMismatch,
    invalidSig: verifyRecipientInputs(rebuilt, own).some(r => r.result === "invalid"),
    payment, change, fee: total, netCost,
  };
}

type RebuildError = "network" | "not-this-wallet" | "origin" | "amount" | "recipient-incomplete" | "prev-tx" | "missing" | "other";
type Rebuild = { status: "loading" } | { status: "ok"; rebuilt: string } | { status: "error"; kind: RebuildError };

/** rebuildMetadata's reasons, as kinds a sentence can explain. */
function rebuildKind(message: string): RebuildError {
  if (/does not pay this wallet's key/.test(message)) return "not-this-wallet";
  if (/^(no-fingerprint|bad-path)/.test(message)) return "origin";
  if (/amount differs/.test(message)) return "amount";
  if (/^Recipient input/.test(message)) return "recipient-incomplete";
  if (/^prev-tx/.test(message)) return "prev-tx";
  if (/missing from the proposal/.test(message)) return "missing";
  return "other";
}

const REBUILD_EN: Record<RebuildError, string> = {
  network: "Your coins could not be loaded from the backend. Try again later, or send the original instead.",
  "not-this-wallet": "This is not the wallet that made this payment. Open that wallet, or send the original instead.",
  origin: "The signer's key origin (master fingerprint and account path) is missing or does not fit this wallet.",
  amount: "A coin of yours has another amount in the recipient's answer than in this wallet. Send the original instead.",
  "recipient-incomplete": "The recipient's answer is incomplete: their coin is not signed or lacks its details. Send the original instead.",
  "prev-tx": "The backend returned a previous transaction that does not match one of your coins. Send the original instead.",
  missing: "The recipient's answer leaves out one of your coins or your change. Send the original instead.",
  other: "The Payjoin version cannot be prepared from this wallet. Send the original instead.",
};

/**
 * Check (spec section 6, step 4): the proposal's signing metadata is rebuilt from the
 * wallet (own parents re-fetched from the backend, which knows them from the scan;
 * nothing is asked about the recipient's coins), then explained in plain words.
 */
export function CheckStep({ rec, wallet, walletName, busy, onContinue, onSendOriginal }: {
  rec: PayjoinRecord;
  /** Absent: opened without the wallet loaded */
  wallet: { key: WalletKey; origin: ReturnType<typeof useKeyOrigin> } | null;
  /** The saved wallet's name, when one of the saved wallets made this payment */
  walletName: string | null;
  busy: boolean;
  onContinue: (rebuilt: string, e: Explained) => void;
  onSendOriginal: () => void;
}) {
  const { t } = useTranslation();
  const { configFor } = useNetwork();
  // The session's network, not the one the app shows now
  const network = rec.lock.network;
  const config = useMemo(() => configFor(network), [configFor, network]);
  const [state, setState] = useState<Rebuild>({ status: "loading" });
  const [confirmSub, setConfirmSub] = useState(false);
  const [view, setView] = useState<PayjoinView>("clear");
  const progress = rec.progress;
  const proposal = progress?.proposal;
  const originOk = wallet?.origin.ok ?? false;
  const fingerprint = wallet?.origin.fingerprint, accountPath = wallet?.origin.accountPath;
  const key = wallet?.key;

  useEffect(() => {
    if (!key || !originOk || !proposal || !progress) return;
    let live = true;
    void (async (): Promise<Rebuild> => {
      const api = createApiClient(config);
      const prevTxHex = new Map<string, string>();
      try {
        if (key.scriptType !== "p2tr") {
          for (const txid of new Set(progress.inputs.map(i => i.outpoint.split(":")[0]!))) prevTxHex.set(txid, await api.getTxHex(txid));
        }
      } catch {
        return { status: "error", kind: "network" };
      }
      try {
        return { status: "ok", rebuilt: rebuildMetadata(proposal, { ...key, fingerprint: fingerprint ?? null, accountPath: accountPath ?? null }, progress.inputs, progress.changeIndex ?? null, prevTxHex) };
      } catch (e) {
        return { status: "error", kind: rebuildKind(e instanceof Error ? e.message : String(e)) };
      }
    })().then(r => { if (live) setState(r); });
    return () => { live = false; };
  }, [key, originOk, fingerprint, accountPath, proposal, progress, config]);

  const explained = useMemo(() => {
    if (state.status !== "ok") return null;
    try { return explainProposal(state.rebuilt, rec, network); } catch { return null; }
  }, [state, rec, network]);
  const card = useMemo(() => {
    if (state.status !== "ok") return null;
    try {
      const tx = psbtToLocalTx(state.rebuilt, network).tx;
      return { tx, vm: buildResultViewModel({ result: analyzeTransactionSync(tx), baseScore: TX_BASE_SCORE, tx }) };
    } catch { return null; }
  }, [state, network]);

  const sendOriginal = (
    <button type="button" data-testid="pj-send-original" disabled={busy} onClick={onSendOriginal} className={SECONDARY}>
      {t("wallet.payjoin.sendOriginalInstead", { defaultValue: "Send the original instead" })}
    </button>
  );
  const heading = (
    <StepHeading sub={t("wallet.payjoin.checkHelp", { defaultValue: "The recipient's wallet answered. Its changes passed the Payjoin checks; here is what they mean for you." })}>
      {t("wallet.payjoin.checkTitle", { defaultValue: "Check the recipient's changes" })}
    </StepHeading>
  );

  if (!wallet) {
    return (
      <div data-testid="pj-check" className="space-y-5">
        {heading}
        <p data-testid="pj-open-wallet" className="flex gap-2.5 rounded-lg bg-surface-inset px-4 py-3 text-foreground">
          <Wallet size={16} className="mt-0.5 shrink-0 text-bitcoin" aria-hidden="true" />
          {walletName
            ? t("wallet.payjoin.openWalletNamed", { name: walletName, defaultValue: "Open the wallet \"{{name}}\" to continue. Its keys are needed to prepare the Payjoin version for your signer." })
            : t("wallet.payjoin.openWallet", { defaultValue: "Open this wallet to continue. Its keys are needed to prepare the Payjoin version for your signer." })}
        </p>
        <div className="flex justify-end">{sendOriginal}</div>
      </div>
    );
  }

  let problem: string | null = null;
  if (!progress || !proposal) problem = t("wallet.payjoin.noProposal", { defaultValue: "The recipient's answer is not on this device. Send the original instead." });
  else if (state.status === "error") problem = t(`wallet.payjoin.rebuild.${state.kind}`, { defaultValue: REBUILD_EN[state.kind] });
  else if (state.status === "ok" && !explained) problem = t("wallet.payjoin.unreadable", { defaultValue: "The recipient's answer cannot be read. Send the original instead." });
  else if (explained?.invalidSig) problem = t("wallet.payjoin.badSig", { defaultValue: "A signature on the recipient's coins is not valid. Send the original instead." });
  else if (explained && !explained.paymentOk) problem = t("wallet.payjoin.paymentChanged", { defaultValue: "The recipient's answer changes the amount paid. Send the original instead." });
  else if (explained && explained.extra > explained.limit) problem = t("wallet.payjoin.feeOverLimit", { extra: fmtN(explained.extra), limit: fmtN(explained.limit), defaultValue: "The recipient's answer takes {{extra}} sats of extra fee, over your limit of {{limit}}. Send the original instead." });
  else if (explained?.substituted !== null && explained?.substituted !== undefined && progress.options.lockOutput) problem = t("wallet.payjoin.substitutedLocked", { defaultValue: "The recipient's answer pays another address than the request, which you kept fixed. Send the original instead." });

  const needsConfirm = !!explained?.substituted;

  return (
    <div data-testid="pj-check" className="space-y-5">
      {heading}
      {!originOk && <KeyOriginFields o={wallet.origin} />}
      {originOk && state.status === "loading" && !problem && (
        <p className="flex items-center gap-2 text-muted"><Loader2 size={15} className="animate-spin" aria-hidden="true" />{t("wallet.payjoin.preparing", { defaultValue: "Preparing the Payjoin version..." })}</p>
      )}
      {problem && <p role="alert" className="flex gap-2 rounded-lg border border-severity-critical/40 bg-severity-critical/10 px-4 py-3 text-foreground"><AlertTriangle size={15} className="mt-0.5 shrink-0 text-severity-critical" aria-hidden="true" />{problem}</p>}

      {!problem && explained && (
        <>
          <ul className="space-y-2 text-[15px] text-foreground">
            <li className="flex gap-2.5"><Check size={16} className="mt-1 shrink-0 text-severity-good" aria-hidden="true" />
              {t("wallet.payjoin.added", { count: explained.added.count, amount: fmtN(explained.added.sats), defaultValue: "The recipient added {{count}} coin ({{amount}} sats)." })}</li>
            <li className="flex gap-2.5"><Check size={16} className="mt-1 shrink-0 text-severity-good" aria-hidden="true" />
              {explained.recipientFee > 0
                ? t("wallet.payjoin.recipientFee", { n: fmtN(explained.recipientFee), defaultValue: "The recipient pays {{n}} sats of fee for their coin." })
                : t("wallet.payjoin.paymentSame", { defaultValue: "Your payment: unchanged." })}</li>
            <li className="flex gap-2.5"><Check size={16} className="mt-1 shrink-0 text-severity-good" aria-hidden="true" />
              {explained.extra > 0
                ? t("wallet.payjoin.extraFee", { extra: fmtN(explained.extra), limit: fmtN(explained.limit), defaultValue: "You pay {{extra}} more sats of fee for their coin (your limit: {{limit}})." })
                : t("wallet.payjoin.feeSame", { defaultValue: "Your fee: unchanged." })}</li>
          </ul>
          {explained.typeMismatch && (
            <p className="flex gap-2 text-[13px] text-muted"><AlertTriangle size={14} className="mt-0.5 shrink-0 text-severity-medium" aria-hidden="true" />
              {t("wallet.payjoin.typeMismatch", { defaultValue: "The recipient's coin is of another address type than the payment address, which makes this Payjoin easier to spot." })}</p>
          )}
          {needsConfirm && (
            <div className="rounded-lg border border-severity-medium/40 bg-severity-medium/10 px-4 py-3 space-y-2">
              <p className="text-foreground">{t("wallet.payjoin.substituted", { defaultValue: "The recipient asks to be paid at another address:" })}{" "}
                <span className="font-mono text-[13px] break-all selectable">{explained.substituted}</span></p>
              <label className="flex items-center gap-2 text-foreground cursor-pointer min-h-[44px]">
                <input type="checkbox" checked={confirmSub} onChange={e => setConfirmSub(e.target.checked)} className="accent-bitcoin size-4" data-testid="pj-confirm-sub" />
                {t("wallet.payjoin.confirmSub", { defaultValue: "This address belongs to the recipient" })}
              </label>
            </div>
          )}
          {card && (
            <PayjoinCard tx={card.tx} vm={card.vm} claim={explained.claim} view={view} onViewChange={setView} network={network} you="s" compact />
          )}
        </>
      )}

      <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-3">
        {sendOriginal}
        {!problem && explained && state.status === "ok" && (
          <button type="button" data-testid="pj-continue" disabled={busy || (needsConfirm && !confirmSub)} onClick={() => onContinue(state.rebuilt, explained)} className={PRIMARY}>
            {t("wallet.payjoin.toSign2", { defaultValue: "Continue to Sign 2" })}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * The name of the saved wallet that made this payment: a wallet bookmark (with a name,
 * same network, key readable now; a locked one's from its vault entry) whose key derives the first own coin's public key
 * from the signed Original's witness, or its script from the stored proposal.
 * ponytail: a taproot coin without UTXO data in the proposal finds no name.
 */
export function savedWalletName(rec: PayjoinRecord, bookmarks: readonly Bookmark[], resolve: (placeholder: string) => string | null): string | null {
  const first = rec.progress?.inputs[0];
  if (!first) return null;
  let witnessPub: string | null = null;
  try {
    const orig = btc.Transaction.fromRaw(hexToBytes(rec.lock.originalTx), RAW_OPTS);
    for (let i = 0; i < orig.inputsLength; i++) {
      const inp = orig.getInput(i);
      if (`${bytesToHex(inp.txid!)}:${inp.index}` === first.outpoint) witnessPub = inp.finalScriptWitness?.[1] ? bytesToHex(inp.finalScriptWitness[1]) : null;
    }
  } catch { /* unreadable: the proposal may still tell */ }
  let prevScript: string | null = null;
  try {
    const p = rec.progress?.proposal ? prevoutsOfPsbt(rec.progress.proposal).get(first.outpoint) : undefined;
    prevScript = p ? bytesToHex(p.script) : null;
  } catch { /* no proposal */ }
  for (const b of bookmarks) {
    if (b.type !== "wallet") continue;
    // A locked wallet's name, script type and network come from its vault entry (none while locked)
    const { name, scriptType, network } = walletDisplay(b);
    if (!name || network !== rec.lock.network || !scriptType) continue;
    const input = b.locked ? resolve(b.input) : b.input;
    if (!input) continue;
    try {
      const { pub, pay } = walletPayment(walletKey(input, scriptType as ScriptType), first.chain, first.index);
      if (bytesToHex(pub) === witnessPub || bytesToHex(pay.script) === prevScript) return name;
    } catch { /* not a usable key */ }
  }
  return null;
}
