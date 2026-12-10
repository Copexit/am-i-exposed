"use client";

/**
 * The receiver's signature step (receive spec sections 6 and 9): the engine's proposal,
 * checked against the sender's Original before anything is shown (preSignCheck), rebuilt
 * for the signer from the loaded wallet, signed within the countdown, and checked again
 * when it comes back (checkReceiveSign). Only that checked copy (to_sign plus the own
 * input's final scripts) goes to the runner, which finalizes it in the engine.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { INPUT_VB } from "@/lib/analysis/coin-selection";
import { addressScript } from "@/lib/api/electrum";
import { createApiClient } from "@/lib/api/client";
import { bytesToHex } from "@/lib/bitcoin/hex";
import type { NetworkConfig } from "@/lib/bitcoin/networks";
import { fmtN } from "@/lib/format";
import { useNetwork } from "@/context/NetworkContext";
import { hasReceiveWallet, receiveWalletsChanged, usePayjoinSessions, type ReceiveSignInput } from "@/hooks/usePayjoinSessions";
import { b64ToBytes, fromB64, outs, vbKey } from "@/lib/payjoin/psbt";
import { checkReceiveSign, compatibilityCopy, preSignCheck, rebuildForReceive } from "@/lib/payjoin/receive/psbt";
import { getSignerCompat, setSignerCompat } from "@/lib/payjoin/signer";
import { walletPayment } from "@/lib/wallet/psbt-builder";
import type { ReceiveLock } from "@/lib/payjoin/store";
import { SignStep, SignWithin, useCountdown, type Built } from "../../sign/SignStep";

type Ready = {
  status: "ok"; toSign: string; rebuilt: string; originalPsbtB64: string;
  coin: { outpoint: string; value: number }; payment: number; back: number; feeShare: number; ceiling: number;
};
type Prep =
  | { status: "loading" }
  | { status: "gone" }
  | { status: "refused"; reason: string }
  | { status: "error"; kind: "load" | "origin" }
  | Ready;

const REFUSED_EN: Record<string, string> = {
  "sender-type": "The sender pays from a kind of address this check does not accept.",
  inputs: "The coins spent are different.",
  tx: "The transaction version, locktime or sequences differ from the sender's payment.",
  outputs: "The outputs are different.",
  fee: "Your share of the fee is above the limit.",
  unreadable: "This is not a PSBT or transaction that can be read.",
};
const DIFF_EN: Record<string, string> = {
  inputs: "The coins spent are different.",
  outputs: "The outputs are different.",
  locktime: "The locktime changed.",
  version: "The transaction version changed.",
  sequence: "Replace-by-fee or sequence settings changed.",
  "unsigned-own-input": "One of your coins is not signed, or not signed for the whole transaction.",
  "not-tx": "This is not a PSBT or transaction that can be read.",
};

/**
 * Checks first (preSignCheck with the wallet's own value of the reserved coin), then the
 * rebuild: a proposal that does not match the Original is never shown to the signer.
 */
async function prepare(input: ReceiveSignInput | null, lock: ReceiveLock, config: NetworkConfig): Promise<Prep> {
  if (!input) return { status: "gone" };
  const { toSign, original, wallet, maxFeeRate } = input;
  const op = lock.reservedOutpoint;
  if (!wallet || !op) return { status: "error", kind: "load" };
  const owner = wallet.infos.find((i) => i.utxos.some((u) => `${u.txid}:${u.vout}` === op));
  const utxo = owner?.utxos.find((u) => `${u.txid}:${u.vout}` === op);
  // The reserved coin is no longer in the wallet's fresh data: nothing to sign for
  if (!owner || !utxo) return { status: "refused", reason: "inputs" };
  // Whole sats, rounded up as the library rounds the fee (an Electrum backend's fastest has one decimal; preSignCheck takes a BigInt).
  // At most 1 sat over the exact product: the input still pays no more than the contribute-time rate allows
  const ceiling = Math.ceil(INPUT_VB[vbKey(wallet.key.scriptType)] * maxFeeRate);
  const sessionHex = bytesToHex(addressScript(lock.address));
  const pre = preSignCheck(toSign, original, { outpoint: op, value: utxo.value }, sessionHex, ceiling);
  if (!pre.ok) return { status: "refused", reason: pre.reason };

  // The index stored at start (past the scanned range too), else the scan's; neither (a session older than the field): no signing
  const stored = lock.addressIndex;
  // Non-hardened only (below 2^31): a hardened index cannot be derived from the xpub and would throw
  const storedOk = stored !== undefined && Number.isInteger(stored) && stored >= 0 && stored < 0x80000000 && walletPayment(wallet.key, 0, stored).pay.address === lock.address;
  const outIndex = storedOk ? stored : wallet.infos.find((i) => i.derived.address === lock.address && !i.derived.isChange)?.derived.index;
  if (outIndex === undefined) return { status: "error", kind: "load" };
  const prevTxHex = new Map<string, string>();
  if (wallet.key.scriptType !== "p2tr") {
    try {
      prevTxHex.set(utxo.txid, await createApiClient(config).getTxHex(utxo.txid));
    } catch {
      return { status: "error", kind: "load" };
    }
  }
  let rebuilt: string;
  try {
    rebuilt = rebuildForReceive(
      toSign, wallet.key, { outpoint: op, chain: owner.derived.isChange ? 1 : 0, index: owner.derived.index, value: utxo.value },
      { address: lock.address, chain: 0, index: outIndex }, prevTxHex,
    );
  } catch (e) {
    const m = e instanceof Error ? e.message : "";
    return { status: "error", kind: m === "no-fingerprint" || m === "bad-path" ? "origin" : "load" };
  }
  const toSession = (xs: { scriptHex: string; value: number }[]) => xs.filter((x) => x.scriptHex.toLowerCase() === sessionHex).reduce((s, x) => s + x.value, 0);
  const payment = toSession(original.outputs);
  const back = toSession(outs(fromB64(toSign)).map((o) => ({ scriptHex: bytesToHex(o.script!), value: Number(o.amount!) })));
  return {
    status: "ok", toSign, rebuilt, originalPsbtB64: original.originalPsbtB64,
    coin: { outpoint: op, value: utxo.value }, payment, back, feeShare: utxo.value + payment - back, ceiling,
  };
}

/** A refusal or a missing key origin: no retry can help, the session ends and the reason stays shown */
const endsSession = (p: Prep) => p.status === "refused" || (p.status === "error" && p.kind === "origin");

const short = (s: string) => (s.length > 16 ? `${s.slice(0, 8)}...${s.slice(-6)}` : s);

/** The sign screen of a receive in `sign`; nothing once it moved on. */
export function ReceiveSign({ id }: { id: string }) {
  const { t } = useTranslation();
  const { configFor } = useNetwork();
  const { receives, receiveSignInput, submitSigned, stopReceive } = usePayjoinSessions();
  const lock = receives.find((r) => r.lock.id === id)?.lock;
  const walletId = lock?.walletId ?? "";
  const loaded = useSyncExternalStore(receiveWalletsChanged.subscribe, () => hasReceiveWallet(walletId), () => false);
  const left = useCountdown(lock?.signDeadline);
  const inSign = lock?.state === "sign";
  const [prep, setPrep] = useState<Prep>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [compatChosen, setCompatChosen] = useState(false);
  // Remembered with the wallet's signer answer: a refusal once means the compatibility copy from then on
  const compat = compatChosen || getSignerCompat(walletId);
  const [submit, setSubmit] = useState<"idle" | "busy" | "failed">("idle");
  const [stopFailed, setStopFailed] = useState(false);
  /** A refused proposal (or a missing key origin) ends the session once (the machine broadcasts the Original): never signed, never left waiting */
  const stopped = useRef(false);
  const config = useMemo(() => (lock ? configFor(lock.network) : null), [configFor, lock?.network]); // eslint-disable-line react-hooks/exhaustive-deps -- the network of the session only

  useEffect(() => {
    if (!inSign || !loaded || !lock || !config) return;
    let live = true;
    void receiveSignInput(id)
      .then((input) => prepare(input, lock, config), (): Prep => ({ status: "error", kind: "load" }))
      .then((p) => {
        if (endsSession(p) && !stopped.current) {
          stopped.current = true;
          stopReceive(id, p.status === "refused" ? "refused" : "other").catch(() => setStopFailed(true));
        }
        if (live) setPrep(p);
      });
    return () => { live = false; };
    // The lock's later writes (seen marks, updatedAt) do not change what is signed
  }, [id, inSign, loaded, config, receiveSignInput, stopReceive, attempt]); // eslint-disable-line react-hooks/exhaustive-deps

  const ready = prep.status === "ok" ? prep : null;
  const copy = useMemo(() => (ready ? (compat ? compatibilityCopy(ready.rebuilt, ready.originalPsbtB64) : ready.rebuilt) : null), [ready, compat]);
  // Draft and change are unused: SignStep gets its own check and device lines
  const built = useMemo<Built | null>(() => (copy ? { psbt: b64ToBytes(copy), draft: { inputs: [], outputs: [], fee: 0, lockTime: 0 }, changeIndex: null, changeAddr: null } : null), [copy]);
  const check = useCallback((payload: string): { ok: true; payload: string } | { ok: false; diffs: string[] } => {
    if (!ready) return { ok: false, diffs: [] };
    const r = checkReceiveSign(ready.toSign, payload, ready.coin.outpoint);
    return r.ok ? { ok: true, payload: r.finalizedB64 } : { ok: false, diffs: r.diffs.map((d) => t(`wallet.payjoin.diff.${d}`, { defaultValue: DIFF_EN[d] })) };
  }, [ready, t]);
  const onSigned = (finalizedB64: string) => {
    setSubmit("busy");
    submitSigned(id, finalizedB64).then(() => setSubmit("idle"), () => setSubmit("failed"));
  };
  const refused = () => { setSignerCompat(walletId); setCompatChosen(true); };

  // A refusal stays readable after its Stop moved the session on
  if (!lock || (!inSign && !endsSession(prep))) return null;
  const sats = t("common.sats", { defaultValue: "sats" });
  const countdown = left !== null && <SignWithin left={left} />;

  return (
    <section data-testid="pj-receive-sign" aria-labelledby={`${id}-sign-title`} className="space-y-4">
      <div className="space-y-1">
        <h3 id={`${id}-sign-title`} className="text-[15px] font-medium text-foreground">{t("wallet.payjoin.receive.signTitle", { defaultValue: "Payment arriving" })}</h3>
        {ready && <p className="text-[13px] text-foreground num">{t("wallet.payjoin.receive.fromSender", { amount: fmtN(ready.payment), defaultValue: "{{amount}} sats from the sender" })}</p>}
        {inSign && <p className="text-[13px] text-severity-medium">{t("wallet.payjoin.receive.signNeeded", { defaultValue: "Signature needed." })}</p>}
        {inSign && !(ready && built) && countdown}
      </div>

      {!loaded ? (
        <p role="status" data-testid="pj-receive-sign-open" className="text-[13px] text-foreground leading-relaxed">
          {t("wallet.payjoin.receive.openWallet", { defaultValue: "Open this wallet to sign" })}
        </p>
      ) : prep.status === "loading" ? (
        <p role="status" className="flex items-center gap-2 text-[13px] text-muted">
          <Loader2 size={14} className="animate-spin" aria-hidden="true" />
          {t("wallet.payjoin.receive.signLoading", { defaultValue: "Preparing the transaction for your signer..." })}
        </p>
      ) : prep.status === "refused" ? (
        <div role="alert" data-testid="pj-receive-refused" className="rounded-lg border border-severity-critical/40 bg-severity-critical/10 px-4 py-3 space-y-1.5 text-[13px]">
          <p className="font-medium text-foreground">{t("wallet.payjoin.receive.refused", { defaultValue: "This Payjoin is not the payment that was checked, so it was not signed. The sender's normal payment is broadcast instead." })}</p>
          <p className="text-foreground">{t(`wallet.payjoin.receive.refusedWhy.${prep.reason}`, { defaultValue: REFUSED_EN[prep.reason] ?? REFUSED_EN.unreadable })}</p>
        </div>
      ) : prep.status === "error" || prep.status === "gone" ? (
        <div role="alert" data-testid="pj-receive-sign-error" className="space-y-2 text-[13px]">
          <p className="text-severity-high leading-relaxed">
            {prep.status === "error" && prep.kind === "origin"
              ? t("wallet.payjoin.receive.signOrigin", { defaultValue: "The signer needs this wallet's master fingerprint. Enter it once in Create transaction; this payment arrives without Payjoin." })
              : t("wallet.payjoin.receive.signLoadFailed", { defaultValue: "The transaction could not be prepared for the signer." })}
          </p>
          {/* A missing fingerprint is not fixed by retrying here */}
          {!(prep.status === "error" && prep.kind === "origin") && (
            <button type="button" data-testid="pj-receive-sign-retry" onClick={() => { setPrep({ status: "loading" }); setAttempt((n) => n + 1); }}
              className="min-h-[44px] px-4 rounded-lg border border-card-border text-foreground hover:border-bitcoin/50 cursor-pointer">
              {t("errors.try_again", { defaultValue: "Try again" })}
            </button>
          )}
        </div>
      ) : built && (
        <>
          <dl data-testid="pj-receive-amounts" className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-[13px]">
            <dt className="text-muted">{t("wallet.payjoin.receive.coinJoins", { defaultValue: "One coin from this wallet joins:" })}</dt>
            <dd className="text-foreground num text-right">{fmtN(prep.coin.value)} {sats} <span className="font-mono text-muted">({short(prep.coin.outpoint)})</span></dd>
            <dt className="text-muted">{t("wallet.payjoin.receive.backTo", { address: short(lock.address), defaultValue: "Back to your address {{address}}:" })}</dt>
            <dd className="text-foreground num text-right">{fmtN(prep.back)} {sats}</dd>
            <dt className="text-muted">{t("wallet.payjoin.receive.feeShare", { defaultValue: "Your share of the fee:" })}</dt>
            <dd className="text-foreground num text-right">{t("wallet.payjoin.receive.feeShareValue", { fee: fmtN(prep.feeShare), limit: fmtN(prep.ceiling), defaultValue: "{{fee}} sats (limit {{limit}})" })}</dd>
          </dl>
          {submit === "busy" ? (
            <p role="status" className="flex items-center gap-2 text-[13px] text-muted">
              <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              {t("wallet.payjoin.receive.handing", { defaultValue: "Handing the signed Payjoin to the sender..." })}
            </p>
          ) : (
            <SignStep
              key={compat ? "compat" : "plain"}
              built={built}
              amount={prep.back}
              network={lock.network}
              onExported={() => {}}
              check={check}
              payjoin
              deadline={lock.signDeadline}
              onSigned={onSigned}
              deviceLines={
                <p data-testid="pj-receive-device-lines" className="text-muted">
                  {t("wallet.payjoin.receive.deviceLines", {
                    back: fmtN(prep.back), address: lock.address, coin: fmtN(prep.coin.value),
                    defaultValue: "Your device may show an amount leaving to an address you do not know: that is the sender's change, paid from the sender's coins, not yours. Check instead that {{back}} sats come back to your address {{address}}: your coin of {{coin}} sats plus the payment, minus your fee share.",
                  })}
                </p>
              }
            />
          )}
          {submit === "failed" && <p role="alert" className="text-[13px] text-severity-high">{t("wallet.payjoin.actFailed", { defaultValue: "This change could not be saved on this device. Try again." })}</p>}
          {compat ? (
            <p data-testid="pj-receive-compat" className="text-[13px] text-muted leading-relaxed">
              {t("wallet.payjoin.receive.deviceRefused", { defaultValue: "Some devices refuse a transaction with inputs from another wallet. Try the compatibility copy, or receive without Payjoin." })}
            </p>
          ) : (
            <button type="button" data-testid="pj-receive-refused-link" onClick={refused}
              className="inline-flex items-center min-h-[44px] text-[13px] text-bitcoin hover:text-bitcoin-hover cursor-pointer">
              {t("wallet.payjoin.receive.refusedLink", { defaultValue: "My device refused this" })}
            </button>
          )}
        </>
      )}

      {stopFailed && <p role="alert" className="text-[13px] text-severity-high">{t("wallet.payjoin.actFailed", { defaultValue: "This change could not be saved on this device. Try again." })}</p>}
      {inSign && <div className="flex justify-end">
        <button type="button" data-testid="pj-receive-without" onClick={() => { setStopFailed(false); stopReceive(id).catch(() => setStopFailed(true)); }}
          className="min-h-[44px] px-4 rounded-lg border border-card-border text-[13px] text-foreground hover:border-severity-high/50 hover:text-severity-high transition-colors cursor-pointer">
          {t("wallet.payjoin.receive.withoutPayjoin", { defaultValue: "Receive without Payjoin" })}
        </button>
      </div>}
    </section>
  );
}
