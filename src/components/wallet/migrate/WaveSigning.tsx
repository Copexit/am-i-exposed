"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Copy, FileDown, FileUp, Loader2 } from "lucide-react";
import { useNetwork } from "@/context/NetworkContext";
import { createApiClient } from "@/lib/api/client";
import { broadcastTx } from "@/lib/api/broadcast";
import { copyToClipboard } from "@/lib/clipboard";
import { saveBlob } from "@/lib/download";
import { fmtN } from "@/lib/format";
import { readInputFile } from "@/lib/input/file";
import { parseLocalTx } from "@/lib/input/local-tx";
import { buildPsbt, changeAddress, freshCoins, matchSigned, StaleCoinsError, type WalletKey } from "@/lib/wallet/psbt-builder";
import { nextUnusedChange } from "@/lib/wallet/migration/destination";
import { coinsTotal, seededRandom, type MigrationRow } from "@/lib/wallet/migration/plan";
import { assignWave, markDead, setStatus, waveRows, type MigrationPlan } from "@/lib/wallet/migration/wave";
import { commitMigration, loadMigration } from "@/lib/wallet/migration/store";
import { fetchTipHeight } from "@/hooks/useWalletAnalysis";
import { buildErrorText, KeyOriginFields, useKeyOrigin } from "../sign/build";
import { SignStep, type Built } from "../sign/SignStep";

/** A row's last broadcast problem, for display */
export function rowErrorText(error: string, t: ReturnType<typeof useTranslation>["t"]): string {
  if (error === "dropped") return t("wallet.migrate.errDropped", { defaultValue: "No longer seen on the network after it was sent. It is sent again while its height allows, else rescheduled." });
  if (error === "blocked") return t("wallet.migrate.errBlocked", { defaultValue: "Dropped: the coin was frozen or put in a Payjoin payment." });
  if (error === "unknown") return t("wallet.migrate.errUnknown", { defaultValue: "The backend gave no answer. Copy the raw transaction to send it another way." });
  return t("wallet.migrate.errRejected", { message: error, defaultValue: "Not accepted: {{message}}" });
}

const BTN = "inline-flex items-center gap-2 h-10 px-4 rounded-lg border border-hairline-strong text-foreground hover:border-bitcoin/50 cursor-pointer disabled:opacity-50 disabled:cursor-default";

/**
 * One wave of a migration: destination indexes and fees assigned, one unsigned PSBT per row
 * (no change, nLockTime = the row's height), signed one by one or as a batch of files.
 * Signed copies are kept only when matchSigned finds them identical to a row's draft.
 */
export function WaveSigning({ plan, blocked = new Set(), sourceKey, sourceQuery, dest, tip, onDone }: {
  plan: MigrationPlan;
  /** Outpoints frozen or in a Payjoin payment now: their rows are dropped, never signed */
  blocked?: ReadonlySet<string>;
  sourceKey: WalletKey; sourceQuery: string; dest: WalletKey; tip: number; onDone: () => void;
}) {
  const { t } = useTranslation();
  const { network, config } = useNetwork();
  const origin = useKeyOrigin(sourceKey, sourceQuery);
  const [built, setBuilt] = useState<Map<string, Built>>(new Map());
  const [rowErrors, setRowErrors] = useState<Map<string, string>>(new Map());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rejected, setRejected] = useState<string[]>([]);
  const [openRow, setOpenRow] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // Several files are kept in one go: each step works on the plan the previous one produced
  const planRef = useRef(plan);
  useEffect(() => { planRef.current = plan; }, [plan]);
  const sats = t("common.sats", { defaultValue: "sats" });
  /** `out` (from `start`) onto the stored plan: a tick or another tab may have changed it meanwhile */
  const commit = (start: MigrationPlan, out: MigrationPlan) => { planRef.current = commitMigration(start, out) ?? loadMigration(start.sourceId) ?? out; };

  async function build() {
    setBusy(true); setError(null);
    try {
      const start = plan;
      const fresh = createApiClient(config, undefined, { fresh: true });
      const [first, fees, now] = await Promise.all([
        nextUnusedChange(fresh, dest, start.nextIndex), fresh.getRecommendedFees(), fetchTipHeight(config.mempoolBaseUrl, AbortSignal.timeout(30_000)),
      ]);
      const height = now ?? tip;
      // Indexes of dead rows, reused first, unless something was paid there meanwhile
      const free: number[] = [];
      for (const i of start.freeIndexes ?? []) {
        const a = await fresh.getAddress(changeAddress(dest, i));
        if (a.chain_stats.tx_count + a.mempool_stats.tx_count === 0) free.push(i);
      }
      let p = start;
      for (const r of start.rows) if (r.status === "planned" && r.coins.some(c => blocked.has(`${c.txid}:${c.vout}`))) p = markDead(p, r.id, "blocked");
      p = assignWave(p, height, first, { lo: fees.hourFee, hi: fees.halfHourFee }, dest, undefined, free);
      const drafts = new Map<string, Built>();
      const errors = new Map<string, string>();
      for (const r of waveRows(p, height).filter(x => x.destIndex !== undefined && x.fee !== undefined)) {
        try {
          const coins = await freshCoins(fresh, r.coins, sourceKey.scriptType);
          const { psbt, draft } = buildPsbt({
            key: sourceKey, fingerprint: origin.fingerprint, accountPath: origin.accountPath, coins,
            recipient: r.destAddress!, amount: coinsTotal(r.coins) - r.fee!, change: null, fee: r.fee!, lockTime: r.height,
            // Same input order on every build of this row: a file signed from an earlier build still matches
            random: seededRandom(r.id),
          });
          drafts.set(r.id, { psbt, draft, changeIndex: null, changeAddr: null });
        } catch (e) {
          // Spent since the plan was made: dropped, never signed
          if (e instanceof StaleCoinsError) p = markDead(p, r.id);
          else errors.set(r.id, buildErrorText(e, t));
        }
      }
      origin.remember();
      commit(start, p);
      setBuilt(drafts);
      setRowErrors(errors);
    } catch {
      setError(t("wallet.migrate.errBackend", { defaultValue: "The backend could not be reached. Try again." }));
    } finally {
      setBusy(false);
    }
  }

  /** Keeps a signed copy for the row whose draft it matches; false when it matches none */
  async function keep(payload: string, only?: string): Promise<boolean> {
    const start = planRef.current;
    // The draft must still be the row's (a tick may have rescheduled it since the build)
    const fits = (r: MigrationRow, d: Built["draft"]) => d.lockTime === r.height && d.fee === r.fee && d.outputs[0]?.address === r.destAddress;
    const row = start.rows.find(r => r.status === "planned" && built.has(r.id) && (!only || r.id === only) && fits(r, built.get(r.id)!.draft) && matchSigned(built.get(r.id)!.draft, payload, network).length === 0);
    if (!row) return false;
    let local;
    try { local = parseLocalTx(payload, network); } catch { return false; }
    if (local.status !== "signed" || !local.signedHex) return false;
    const { signedHex } = local;
    const txid = local.tx.txid;
    commit(start, setStatus(start, row.id, { status: "signed", signedHex, txid }));
    setOpenRow(null);
    if (planRef.current.mode === "pool") {
      // The Broadcast Pool holds it until its locktime height
      const out = await broadcastTx(config.mempoolBaseUrl, signedHex, txid);
      const before = planRef.current;
      if (out.kind === "sent" || out.kind === "already-confirmed") commit(before, setStatus(before, row.id, { status: "sent", error: undefined }));
      else commit(before, setStatus(before, row.id, { error: out.kind === "rejected" ? out.message : "unknown" }));
    }
    return true;
  }

  async function loadFiles(files: FileList | null) {
    if (!files) return;
    const bad: string[] = [];
    for (const f of Array.from(files)) {
      let payload: string;
      try { payload = await readInputFile(f); } catch { bad.push(f.name); continue; }
      if (!(await keep(payload))) bad.push(f.name);
    }
    setRejected(bad);
    if (fileRef.current) fileRef.current.value = "";
  }

  async function downloadAll() {
    const list = rows.filter(r => r.status === "planned" && built.has(r.id));
    for (const [i, r] of list.entries()) {
      await saveBlob(`migrate-${r.height}-${i + 1}.psbt`, new Blob([built.get(r.id)!.psbt as BlobPart], { type: "application/octet-stream" }));
    }
  }

  const rows: MigrationRow[] = plan.rows.filter(r => built.has(r.id) || rowErrors.has(r.id) || r.status === "signed").sort((a, b) => a.height - b.height);
  const waiting = rows.filter(r => r.status === "planned" && built.has(r.id)).length;

  return (
    <section className="space-y-5" data-testid="migrate-wave">
      <h3 className="text-[15px] font-medium text-foreground">{t("wallet.migrate.waveTitle", { defaultValue: "Sign the next wave" })}</h3>
      {built.size === 0 && rowErrors.size === 0 ? (
        <>
          <p className="text-[13px] text-muted leading-relaxed">
            {t("wallet.migrate.waveHelp", { defaultValue: "The coins are checked with the backend, the destination's next unused change addresses are found, and each transaction gets its fee now." })}
          </p>
          <KeyOriginFields o={origin} />
          {error && <p role="alert" className="text-severity-critical">{error}</p>}
          <div className="flex justify-end gap-3">
            <button type="button" onClick={onDone} className="h-11 px-4 rounded-lg text-muted hover:text-foreground cursor-pointer">{t("common.cancel", { defaultValue: "Cancel" })}</button>
            <button type="button" data-testid="migrate-build" onClick={() => void build()} disabled={busy || !origin.ok}
              className="inline-flex items-center justify-center gap-2 h-11 px-5 rounded-lg bg-bitcoin/90 hover:bg-bitcoin text-black font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-default">
              {busy && <Loader2 size={15} className="animate-spin" aria-hidden="true" />}
              {t("wallet.migrate.build", { defaultValue: "Build wave" })}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            <button type="button" data-testid="migrate-download-all" onClick={() => void downloadAll()} disabled={waiting === 0} className={BTN}>
              <FileDown size={15} aria-hidden="true" />{t("wallet.migrate.downloadAll", { defaultValue: "Download all PSBTs of this wave" })}
            </button>
            <button type="button" data-testid="migrate-load" onClick={() => fileRef.current?.click()} disabled={waiting === 0} className={BTN}>
              <FileUp size={15} aria-hidden="true" />{t("wallet.migrate.loadSigned", { defaultValue: "Load signed files" })}
            </button>
            <input ref={fileRef} type="file" multiple hidden data-testid="migrate-files" onChange={e => void loadFiles(e.target.files)} />
          </div>
          {rejected.length > 0 && (
            <p role="alert" data-testid="migrate-rejected" className="text-severity-critical text-[13px]">
              {t("wallet.migrate.rejected", { files: rejected.join(", "), defaultValue: "Not kept, they match no transaction of this wave: {{files}}" })}
            </p>
          )}
          <ul className="space-y-2">
            {rows.map(r => (
              <li key={r.id} data-testid="migrate-wave-row" className="rounded-lg border border-hairline px-3 py-2 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
                  <span className="num text-foreground">{fmtN(r.height)} <span className="text-muted">/1/{r.destIndex}</span> {fmtN(coinsTotal(r.coins) - (r.fee ?? 0))} {sats}</span>
                  <span className="flex items-center gap-2">
                    {r.status === "planned" && built.has(r.id) && (
                      <button type="button" aria-expanded={openRow === r.id} onClick={() => setOpenRow(openRow === r.id ? null : r.id)} className="text-bitcoin hover:underline cursor-pointer">
                        {t("wallet.migrate.signOne", { defaultValue: "Sign" })}
                      </button>
                    )}
                    {r.signedHex && (
                      <button type="button" data-testid="migrate-copy-raw" onClick={() => void copyToClipboard(r.signedHex!).then(ok => { if (ok) setCopied(r.id); })} className="inline-flex items-center gap-1 text-bitcoin hover:underline cursor-pointer">
                        {copied === r.id ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                        {t("wallet.migrate.copyRaw", { defaultValue: "Copy raw transaction" })}
                      </button>
                    )}
                    <span className="text-muted" data-testid="migrate-wave-status">{t(`wallet.migrate.status.${r.status}`, { defaultValue: r.status })}</span>
                  </span>
                </div>
                {rowErrors.has(r.id) && <p role="alert" className="text-severity-critical text-[13px]">{rowErrors.get(r.id)}</p>}
                {r.error && <p role="alert" data-testid="migrate-row-error" className="text-severity-high text-[13px] break-words">{rowErrorText(r.error, t)}</p>}
                {openRow === r.id && built.has(r.id) && (
                  <SignStep built={built.get(r.id)!} amount={coinsTotal(r.coins) - r.fee!} network={network} onExported={() => {}}
                    onSigned={(payload) => void keep(payload, r.id)}
                    continueLabel={t("wallet.migrate.keepSigned", { defaultValue: "Keep signed transaction" })}
                    deviceLines={(
                      <>
                        <p className="text-muted">
                          {t("wallet.migrate.verifyPay", { amount: fmtN(coinsTotal(r.coins) - r.fee!), index: r.destIndex, defaultValue: "Pays {{amount}} sats to the destination wallet's change address /1/{{index}}" })}{" "}
                          <span className="font-mono text-foreground break-all">{r.destAddress}</span>
                        </p>
                        <p className="text-muted num">{t("wallet.psbt.verifyFee", { fee: fmtN(r.fee!), defaultValue: "Fee {{fee}} sats" })}</p>
                        <p className="text-muted num">{t("wallet.migrate.verifyLocktime", { height: r.height, defaultValue: "Locktime {{height}}" })}</p>
                      </>
                    )} />
                )}
              </li>
            ))}
          </ul>
          <div className="flex justify-end">
            <button type="button" data-testid="migrate-wave-done" onClick={onDone} className="h-11 px-5 rounded-lg border border-hairline-strong text-foreground hover:border-bitcoin/50 cursor-pointer">
              {t("wallet.migrate.backToPlan", { defaultValue: "Back to the plan" })}
            </button>
          </div>
        </>
      )}
    </section>
  );
}
