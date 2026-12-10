"use client";

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { createApiClient } from "@/lib/api/client";
import type { NetworkConfig } from "@/lib/bitcoin/networks";
import { fetchTipHeight } from "@/hooks/useWalletAnalysis";
import type { CoinSelectionPlan } from "@/lib/analysis/coin-selection";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import {
  antiSnipingLockTime, buildPsbt, CHANGE_GAP, changeAddress, freshCoins, isFingerprint, nextChangeIndex, parsePath,
  PsbtBuildError, reservedChange, StaleCoinsError, type WalletKey,
} from "@/lib/wallet/psbt-builder";
import type { Built } from "./SignStep";

type T = ReturnType<typeof useTranslation>["t"];

/**
 * The plan as an unsigned PSBT (Create transaction and the Payjoin dialog): coins checked
 * fresh with the backend, the next unused change address, an anti-sniping locktime.
 */
export async function buildFromPlan(p: {
  plan: CoinSelectionPlan; recipient: string; amount: number; key: WalletKey; fingerprint: string; accountPath: string;
  infos: readonly WalletAddressInfo[]; config: NetworkConfig;
  /** More change indexes to skip: open Payjoin sessions' change (plans.ts sessionChangeIndexes) */
  reserved?: readonly number[];
}): Promise<Built> {
  const { plan, key, infos, config } = p;
  const byAddress = new Map(infos.map(i => [i.derived.address, i.derived]));
  const coins = plan.selected.map(c => {
    const d = byAddress.get(c.address);
    if (!d) throw new PsbtBuildError("address-mismatch", c.address);
    return { txid: c.utxo.txid, vout: c.utxo.vout, value: c.utxo.value, address: c.address, chain: (d.isChange ? 1 : 0) as 0 | 1, index: d.index };
  });
  const fresh = createApiClient(config, undefined, { fresh: true });
  const [withPrev, tip] = await Promise.all([
    freshCoins(fresh, coins, key.scriptType),
    fetchTipHeight(config.mempoolBaseUrl, AbortSignal.timeout(30_000)),
  ]);
  if (tip === null) throw new Error("tip");
  let changeIndex = plan.change > 0 ? nextChangeIndex(infos, [...reservedChange(key), ...(p.reserved ?? [])]) : null;
  // Another wallet on the same key may have used the next change address since the scan.
  for (let n = 0; changeIndex !== null && n < CHANGE_GAP; n++, changeIndex++) {
    const a = await fresh.getAddress(changeAddress(key, changeIndex));
    if (a.chain_stats.tx_count + a.mempool_stats.tx_count === 0) break;
  }
  const { psbt, draft } = buildPsbt({
    key, fingerprint: p.fingerprint, accountPath: p.accountPath, coins: withPrev, recipient: p.recipient, amount: p.amount,
    change: changeIndex === null ? null : { value: plan.change, index: changeIndex },
    fee: plan.fee, lockTime: antiSnipingLockTime(tip),
  });
  return { psbt, draft, changeIndex, changeAddr: changeIndex === null ? null : changeAddress(key, changeIndex) };
}

export function buildErrorText(e: unknown, t: T): string {
  return e instanceof StaleCoinsError ? t("wallet.psbt.errStale", { defaultValue: "A coin in this plan was spent or changed since the scan. Refresh the wallet and try again." })
    : e instanceof PsbtBuildError ? t(`wallet.psbt.err.${e.reason}`, { defaultValue: ERR_EN[e.reason] })
    : t("wallet.psbt.errNetwork", { defaultValue: "The coins could not be checked with the backend. Try again." });
}

export const ERR_EN: Record<PsbtBuildError["reason"], string> = {
  "no-fingerprint": "Enter the master fingerprint (8 characters, 0-9 and a-f).",
  "bad-path": "Enter the account path, for example m/84'/0'/0'.",
  "address-mismatch": "A coin's address does not match this wallet's key. Rescan the wallet.",
  "prev-tx": "The backend returned a previous transaction that does not match a coin. Nothing was created.",
  "fee-mismatch": "The amounts do not add up to the reviewed fee. Nothing was created.",
  dust: "An output is below the dust limit and would not be relayed.",
  recipient: "The recipient is not a valid address for this network.",
};

/** Fingerprint and account path for the signer: asked when the import lacks them or the path was guessed. */
export function useKeyOrigin(key: WalletKey | null) {
  const [fingerprint, setFingerprint] = useState(key?.fingerprint ?? "");
  const [accountPath, setAccountPath] = useState(key?.accountPath ?? "");
  const fpOk = isFingerprint(fingerprint);
  const pathOk = (() => { const p = parsePath(accountPath); return key !== null && p !== null && p.length === key.hdKey.depth; })();
  /** The path field shows when the path was guessed, is missing, or does not fit the key */
  const [askPath] = useState(() => !!key && (!key.fingerprint || key.accountPathGuessed || !key.accountPath || !pathOk));
  return { fingerprint, setFingerprint, accountPath, setAccountPath, fpOk, pathOk, askPath, askFp: !!key && !key.fingerprint, ok: fpOk && pathOk };
}

export function KeyOriginFields({ o }: { o: ReturnType<typeof useKeyOrigin> }) {
  const { t } = useTranslation();
  if (!o.askFp && !o.askPath) return null;
  return (
    <fieldset className="space-y-3 rounded-lg border border-hairline-strong p-4">
      <legend className="px-1 text-[13px] font-medium text-foreground">{t("wallet.psbt.originTitle", { defaultValue: "Key origin for the signer" })}</legend>
      <p className="text-[13px] text-muted leading-relaxed">{t("wallet.psbt.originHelp", { defaultValue: "This wallet was imported without its master fingerprint, which the signer needs to recognize its coins. Sparrow shows it under Settings (Master fingerprint); hardware wallets show it on their wallet info screen. Importing a descriptor or a wallet export file avoids this step." })}</p>
      {o.askFp && (
        <label className="block space-y-1">
          <span className="text-[13px] text-muted">{t("wallet.psbt.fingerprint", { defaultValue: "Master fingerprint (8 characters)" })}</span>
          <input value={o.fingerprint} onChange={e => o.setFingerprint(e.target.value.trim())} maxLength={8} spellCheck={false} autoComplete="off" placeholder="a1b2c3d4" data-testid="create-tx-fingerprint"
            className="w-full h-10 bg-surface-inset border border-card-border rounded-lg px-3 font-mono text-sm text-foreground focus:border-bitcoin/50 focus-visible:outline-none" aria-invalid={o.fingerprint !== "" && !o.fpOk} />
        </label>
      )}
      {o.askPath && (
        <label className="block space-y-1">
          <span className="text-[13px] text-muted">{t("wallet.psbt.accountPath", { defaultValue: "Account path" })}</span>
          <input value={o.accountPath} onChange={e => o.setAccountPath(e.target.value.trim())} spellCheck={false} autoComplete="off" placeholder="m/84'/0'/0'" data-testid="create-tx-path"
            className="w-full h-10 bg-surface-inset border border-card-border rounded-lg px-3 font-mono text-sm text-foreground focus:border-bitcoin/50 focus-visible:outline-none" aria-invalid={!o.pathOk} />
          <span className={`block text-[12px] ${o.pathOk ? "text-muted" : "text-severity-critical"}`}>
            {o.pathOk
              ? t("wallet.psbt.pathGuessed", { defaultValue: "The standard path for this key type. Change it if the signer uses another account path." })
              : t("wallet.psbt.err.bad-path", { defaultValue: ERR_EN["bad-path"] })}
          </span>
        </label>
      )}
    </fieldset>
  );
}
