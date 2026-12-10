"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { createApiClient } from "@/lib/api/client";
import { bookmarkAccountPath, bookmarkFingerprint, setBookmarkAccountPath, setBookmarkFingerprint } from "@/hooks/useBookmarks";
import { forgetFingerprint, keepInSessionIfLocked, primeAccountPath, sessionAccountPath, storedFingerprint, storeFingerprint } from "@/lib/wallet/fingerprint-memory";
import { updateVaultEntry } from "@/hooks/walletVault";
import { isLockOn, placeholderFor } from "@/lib/backup/wallet-vault";
import { setSigner, type SignerDevice } from "@/lib/payjoin/signer";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import type { NetworkConfig } from "@/lib/bitcoin/networks";
import { fetchTipHeight } from "@/hooks/useWalletAnalysis";
import type { CoinSelectionPlan } from "@/lib/analysis/coin-selection";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import {
  antiSnipingLockTime, buildPsbt, CHANGE_GAP, changeAddress, freshCoins, isFingerprint, nextChangeIndex, parsePath,
  PsbtBuildError, reservedChange, StaleCoinsError, walletId, walletKey, type WalletKey,
} from "@/lib/wallet/psbt-builder";
import type { Built } from "./SignStep";
import { HwError, hwFingerprint, hwList, hwXpub, sameXpub } from "@/lib/hw";
import { hwErrorText } from "./UsbPanel";

// Inlined per module, not imported: Turbopack folds the env checks here
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";
const IS_MOBILE_APP = IS_NATIVE && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";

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

/**
 * A bare xpub's master fingerprint, remembered per wallet: while the wallet lock is on,
 * in session memory and on the wallet's vault entry (a locked bookmark); else on its
 * wallet bookmark when one exists, otherwise in the hashed fallback entry
 * (src/lib/wallet/fingerprint-memory.ts). `query` is the wallet as scanned.
 */
export function rememberedFingerprint(query: string): string | null {
  return bookmarkFingerprint(query) ?? storedFingerprint(query);
}

export function rememberFingerprint(query: string, fingerprint: string): void {
  if (keepInSessionIfLocked(query, fingerprint)) {
    void updateVaultEntry(placeholderFor(query), { fingerprint });
    return;
  }
  if (setBookmarkFingerprint(query, fingerprint)) return forgetFingerprint(query);
  storeFingerprint(query, fingerprint);
}

/**
 * The account path confirmed at import for a key without origin, as the fingerprint is kept:
 * session memory and the vault entry while the lock is on, else the wallet bookmark (memory
 * only without one). `session` keeps it in memory only.
 */
export function rememberAccountPath(query: string, path: string, session = false): void {
  if (session) return primeAccountPath(query, path);
  if (isLockOn()) {
    primeAccountPath(query, path);
    void updateVaultEntry(placeholderFor(query), { accountPath: path });
    return;
  }
  if (!setBookmarkAccountPath(query, path)) primeAccountPath(query, path);
}

export function rememberedAccountPath(query: string): string | null {
  return bookmarkAccountPath(query) ?? sessionAccountPath(query);
}

/** Which device signs for a wallet: as setSigner, plus the wallet's vault entry while the lock is on. */
export function rememberSigner(query: string, scriptType: ScriptType, d: SignerDevice): void {
  setSigner(walletId(walletKey(query, scriptType)), d);
  if (isLockOn()) void updateVaultEntry(placeholderFor(query), { signer: d });
}

/**
 * Fingerprint and account path for the signer: asked when the import lacks them or the path was guessed.
 * `query` (the wallet as scanned) finds a fingerprint remembered for a bare xpub.
 */
export function useKeyOrigin(key: WalletKey | null, query?: string) {
  const [remembered] = useState(() => (key && !key.fingerprint && query ? rememberedFingerprint(query) : null));
  const knownFp = key?.fingerprint ?? remembered;
  const [fingerprint, setFp] = useState(knownFp ?? "");
  /** A guessed path corrected at import (Connect a wallet) replaces the guess */
  const [rememberedPath] = useState(() => (key && (key.accountPathGuessed || !key.accountPath) && query ? rememberedAccountPath(query) : null));
  const [accountPath, setAccountPath] = useState(rememberedPath ?? key?.accountPath ?? "");
  /** A known fingerprint (import or remembered) shows read-only until Edit */
  const [editFp, setEditFp] = useState(false);
  const fpOk = isFingerprint(fingerprint);
  const pathOk = (() => { const p = parsePath(accountPath); return key !== null && p !== null && p.length === key.hdKey.depth; })();
  /** The path field shows when the path was guessed, is missing, or does not fit the key */
  const [askPath] = useState(() => !!key && (!pathOk || (!rememberedPath && (!key.fingerprint || key.accountPathGuessed || !key.accountPath))));
  return {
    fingerprint, setFingerprint: setFp, accountPath, setAccountPath, fpOk, pathOk, askPath,
    askFp: !!key && (!knownFp || editFp), knownFp, editFingerprint: () => setEditFp(true),
    ok: fpOk && pathOk,
    key,
    /** After a PSBT was built with it: a typed fingerprint of a bare xpub is remembered for the wallet */
    remember: () => { if (key && !key.fingerprint && query && fpOk) rememberFingerprint(query, fingerprint.trim().toLowerCase()); },
  };
}

export function KeyOriginFields({ o }: { o: ReturnType<typeof useKeyOrigin> }) {
  const { t } = useTranslation();
  if (!o.askFp && !o.askPath && !o.knownFp) return null;
  const fpBad = o.fingerprint !== "" && !o.fpOk;
  return (
    <fieldset className="space-y-3 rounded-lg border border-hairline-strong p-4">
      <legend className="px-1 text-[13px] font-medium text-foreground">{t("wallet.psbt.originTitle", { defaultValue: "Key origin for the signer" })}</legend>
      {o.askFp ? (
        <div className="space-y-1">
          <label htmlFor="create-tx-fingerprint" className="block text-[13px] font-medium text-foreground">{t("wallet.psbt.fingerprint", { defaultValue: "Master fingerprint (required)" })}</label>
          <p className="text-[13px] text-muted leading-relaxed">{t("wallet.psbt.originHelp", { defaultValue: "Your signing device needs it to recognize its own coins. Importing a descriptor or a wallet export file fills it in." })}</p>
          <p className="text-[13px] text-muted leading-relaxed">{t("wallet.psbt.fpWhere", { defaultValue: "Sparrow: the wallet's Settings tab, under Keystores. Coldcard: Advanced > View Identity. Trezor, Ledger, BitBox: shown when exporting the xpub." })}</p>
          <input id="create-tx-fingerprint" value={o.fingerprint} onChange={e => o.setFingerprint(e.target.value.trim())} maxLength={8} spellCheck={false} autoComplete="off" placeholder="a1b2c3d4" data-testid="create-tx-fingerprint"
            aria-required="true" aria-invalid={fpBad} aria-describedby="create-tx-fingerprint-hint"
            className={`w-full h-10 bg-surface-inset border rounded-lg px-3 font-mono text-sm text-foreground focus:border-bitcoin/50 focus-visible:outline-none ${fpBad ? "border-severity-critical" : "border-card-border"}`} />
          {IS_NATIVE && !IS_MOBILE_APP && <ReadFromDevice onFingerprint={o.setFingerprint} fingerprint={o.fingerprint} walletKey={o.key} accountPath={o.pathOk ? o.accountPath : null} />}
          {/* Says why Create stays disabled; empty is a hint, a wrong value an error */}
          <span id="create-tx-fingerprint-hint" className={`block text-[12px] ${fpBad ? "text-severity-critical" : "text-muted"}`}>
            {!o.fpOk && t("wallet.psbt.err.no-fingerprint", { defaultValue: ERR_EN["no-fingerprint"] })}
          </span>
        </div>
      ) : o.knownFp && (
        <div className="flex items-center justify-between gap-3 text-[13px]">
          <span className="text-muted">{t("wallet.psbt.fingerprintKnown", { defaultValue: "Master fingerprint" })}</span>
          <span className="flex items-center gap-3">
            <span className="font-mono text-foreground" data-testid="create-tx-fingerprint-known">{o.knownFp}</span>
            <button type="button" onClick={o.editFingerprint} data-testid="create-tx-fingerprint-edit" className="text-bitcoin hover:underline cursor-pointer">{t("wallet.psbt.fpEdit", { defaultValue: "Edit" })}</button>
          </span>
        </div>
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

/**
 * Desktop app: fills the master fingerprint from the one connected USB hardware wallet.
 * With a known account path, the device's xpub there must be the wallet's, or nothing is filled.
 */
export function ReadFromDevice({ onFingerprint, fingerprint, walletKey, accountPath }: { onFingerprint: (fp: string) => void; fingerprint?: string; walletKey: WalletKey | null; accountPath: string | null }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** What the device filled and the path its xpub check passed for */
  const filled = useRef<{ fp: string; path: string } | null>(null);
  // The check no longer covers a fingerprint filled for another path
  useEffect(() => {
    const f = filled.current;
    if (f && accountPath !== f.path) {
      if (fingerprint === f.fp) onFingerprint("");
      filled.current = null;
    }
  }, [accountPath, fingerprint, onFingerprint]);
  async function read() {
    setBusy(true); setError(null);
    try {
      const list = await hwList();
      const only = list.length === 1 ? list[0] : undefined;
      if (only && walletKey) {
        // The device API knows mainnet and testnet4 only: testnet and signet use testnet4's coin type
        const network = walletKey.network === "mainnet" ? "mainnet" : "testnet4";
        const fp = await hwFingerprint(only.id, network);
        if (accountPath && !sameXpub(await hwXpub(only.id, accountPath, network), walletKey.hdKey)) {
          setError(t("wallet.psbt.usb.otherWallet", { defaultValue: "This device holds a different wallet." }));
        } else { onFingerprint(fp); filled.current = accountPath ? { fp, path: accountPath } : null; }
      } else if (only) setError(hwErrorText("unsupported", t));
      else setError(list.length === 0
        ? t("wallet.psbt.usb.none", { defaultValue: "No hardware wallet found." })
        : t("wallet.psbt.usb.onlyOne", { defaultValue: "Several devices are connected. Leave only the one that signs for this wallet." }));
    } catch (e) {
      setError(hwErrorText(e instanceof HwError ? e.code : "transport", t));
    } finally { setBusy(false); }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" data-testid="create-tx-fingerprint-device" onClick={() => void read()} disabled={busy || !accountPath}
        className="h-9 px-3 rounded-md border border-hairline-strong text-[13px] text-foreground hover:border-bitcoin/50 cursor-pointer disabled:opacity-50 disabled:cursor-default">
        {busy ? t("wallet.psbt.usb.reading", { defaultValue: "Reading the device..." }) : t("wallet.psbt.usb.readFp", { defaultValue: "Read from device (USB)" })}
      </button>
      {!accountPath && <span className="text-[12px] text-muted">{t("wallet.psbt.usb.needPath", { defaultValue: "Enter the account path first" })}</span>}
      {error && <span role="alert" className="text-[12px] text-severity-critical">{error}</span>}
    </div>
  );
}
