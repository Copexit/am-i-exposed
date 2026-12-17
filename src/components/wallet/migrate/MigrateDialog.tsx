"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { motion } from "motion/react";
import { AlertTriangle, Loader2, X } from "lucide-react";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { useNetwork } from "@/context/NetworkContext";
import { useBookmarks } from "@/hooks/useBookmarks";
import { useMigrationPlan } from "@/hooks/useMigrationBroadcaster";
import { fetchTipHeight } from "@/hooks/useWalletAnalysis";
import { createApiClient, isLocalApi } from "@/lib/api/client";
import { isElectrumUrl } from "@/lib/api/normalize-api-url";
import { isPlaceholder } from "@/lib/backup/wallet-vault";
import { confirmDialog, nativeProxy } from "@/lib/platform";
import { fmtN } from "@/lib/format";
import { downloadBip329 } from "@/lib/wallet/bip329-io";
import { changeAddress, walletId, type WalletKey } from "@/lib/wallet/psbt-builder";
import { destinationKey, needsScriptType, sameKey } from "@/lib/wallet/migration/destination";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import { BLOCKS_PER_DAY, coinsTotal, planMigration, widenBand, WINDOW_DAYS, type MigrationCoin, type RowStatus } from "@/lib/wallet/migration/plan";
import { endMigration, saveMigration } from "@/lib/wallet/migration/store";
import { rowErrorText, WaveSigning } from "./WaveSigning";
import { migrationLabels, totals, waveRows, WAVE_BLOCKS, type MigrationPlan } from "@/lib/wallet/migration/wave";

// Inlined per module, not imported: Turbopack folds the env checks here
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";
const IS_MOBILE_APP = IS_NATIVE && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";

const BLOCK_MS = 600_000;
const STATUS_EN: Record<RowStatus, string> = { planned: "Planned", signed: "Signed", sent: "Sent", confirmed: "Confirmed", missed: "Missed", dead: "Dropped" };
const STATUS_TONE: Record<RowStatus, string> = { planned: "text-muted", signed: "text-foreground", sent: "text-bitcoin", confirmed: "text-severity-good", missed: "text-severity-medium", dead: "text-severity-high" };
const DEST_ERR_EN = {
  invalid: "Enter a single-sig xpub or descriptor.",
  multisig: "Multisig destinations are not supported yet.",
  network: "This key is for another network.",
  same: "This is the wallet being migrated.",
  type: "Choose the destination's address type.",
} as const;
const SKIP_EN = { unconfirmed: "not confirmed yet", dust: "too small for its fee", frozen: "frozen", locked: "in a Payjoin payment" } as const;
const SCRIPT_TYPES: readonly ScriptType[] = ["p2wpkh", "p2tr", "p2sh-p2wpkh", "p2pkh"];
const isScriptType = (s: unknown): s is ScriptType => SCRIPT_TYPES.includes(s as ScriptType);

const short = (s: string) => (s.length > 20 ? `${s.slice(0, 8)}...${s.slice(-6)}` : s);

/**
 * Migrate every coin of this single-sig wallet to another wallet of the user: one self-send
 * per coin, each at its own random height (nLockTime) and fee, signed in waves.
 * Design: docs/superpowers/specs/2026-12-13-wallet-migration-design.md
 */
export function MigrateDialog({ sourceKey, sourceQuery, coins, onClose }: { sourceKey: WalletKey; sourceQuery: string; coins: MigrationCoin[]; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const { network, config } = useNetwork();
  const dialogRef = useRef<HTMLDivElement>(null);
  const sourceId = useMemo(() => walletId(sourceKey), [sourceKey]);
  const plan = useMigrationPlan(sourceId);
  const [tip, setTip] = useState<number | null>(null);
  const [destInput, setDestInput] = useState("");
  /** Address type of a bare xpub/tpub destination: the source's by default, a saved wallet's own */
  const [destType, setDestType] = useState<ScriptType>(sourceKey.scriptType);
  const [windowDays, setWindowDays] = useState<number>(30);
  const [pool, setPool] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signing, setSigning] = useState(false);
  const { bookmarks } = useBookmarks();
  const sats = t("common.sats", { defaultValue: "sats" });

  useFocusTrap(dialogRef, true);
  useEffect(() => { dialogRef.current?.focus(); }, []);
  useEffect(() => {
    if (busy) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const base = config.mempoolBaseUrl;
  useEffect(() => {
    let live = true;
    void fetchTipHeight(base, AbortSignal.timeout(30_000)).then(h => { if (live && h !== null) setTip(h); });
    return () => { live = false; };
  }, [base, plan?.rows.length]);

  const destKey = useCallback((input: string, type: ScriptType | undefined): WalletKey | keyof typeof DEST_ERR_EN => {
    const k = destinationKey(input, network, type);
    // The same seed's account under another address type is still this wallet
    return typeof k === "string" ? k : sameKey(k, sourceKey) ? "same" : k;
  }, [network, sourceKey]);
  const dest = destInput.trim() ? destKey(destInput, destType) : null;
  const askType = needsScriptType(destInput);
  const saved = useMemo(() => bookmarks.filter(b => b.type === "wallet" && !isPlaceholder(b.input) && isScriptType(b.scriptType) && typeof destKey(b.input, b.scriptType) !== "string"), [bookmarks, destKey]);

  const poolAvailable = IS_NATIVE && !IS_MOBILE_APP && isElectrumUrl(base);
  const mode = plan?.mode ?? (pool && poolAvailable ? "pool" : "app");
  const gate = mode === "app" && !isLocalApi(base) && !nativeProxy();
  /** Coins frozen or in a Payjoin payment now: their rows are dropped when a wave is built */
  const blocked = useMemo(() => new Set(coins.filter(c => c.frozen || c.locked).map(c => `${c.txid}:${c.vout}`)), [coins]);
  const planDest = useMemo(() => (plan ? destinationKey(plan.destInput, plan.network, plan.destScriptType) : null), [plan]);

  async function makePlan() {
    if (!dest || typeof dest === "string") return;
    setBusy(true); setError(null);
    try {
      const [h, fees] = await Promise.all([fetchTipHeight(base, AbortSignal.timeout(30_000)), createApiClient(config).getRecommendedFees()]);
      if (h === null) throw new Error("tip");
      const top = widenBand({ lo: fees.hourFee, hi: fees.halfHourFee }).hi;
      const { rows, skipped } = planMigration({ coins, tip: h, windowDays, topRate: top, sampleDest: changeAddress(dest, 0) });
      if (rows.length === 0) { setError(t("wallet.migrate.nothing", { defaultValue: "No coin can be moved: every coin is unconfirmed or too small for its fee." })); return; }
      setTip(h);
      saveMigration({ v: 1, sourceId, network, destInput: destInput.trim(), ...(askType ? { destScriptType: destType } : {}), windowDays, createdTip: h, endHeight: h + windowDays * BLOCKS_PER_DAY, mode, nextIndex: 0, rows, skipped });
    } catch {
      setError(t("wallet.migrate.errBackend", { defaultValue: "The backend could not be reached. Try again." }));
    } finally {
      setBusy(false);
    }
  }

  async function end() {
    if (!plan) return;
    const done = !plan.rows.some(r => r.status === "planned" || r.status === "signed");
    if (!done && !(await confirmDialog(
      t("wallet.migrate.endConfirm", { defaultValue: "End this plan? Transactions not sent yet are discarded. Sent ones still confirm." }),
      t("wallet.migrate.title", { defaultValue: "Migrate to another wallet" }),
    ))) return;
    endMigration(sourceId);
  }

  const dateAt = (height: number) => (tip === null ? "" : new Date(Date.now() + (height - tip) * BLOCK_MS).toLocaleDateString(i18n.language, { month: "short", day: "numeric" }));

  return createPortal(
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.15 }}
      className="fixed inset-0 z-50 flex items-stretch sm:items-center justify-center sm:p-4 bg-black/60 backdrop-blur-sm"
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
    >
      <motion.div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="migrate-title"
        aria-busy={busy}
        data-testid="migrate-dialog"
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ type: "spring", stiffness: 300, damping: 30 }}
        className="relative w-full sm:max-w-3xl h-full sm:h-auto sm:max-h-[90vh] overflow-y-auto bg-surface-elevated sm:border border-hairline-strong sm:rounded-2xl shadow-2xl outline-none"
      >
        <div className="sticky top-0 z-10 flex items-center justify-between gap-3 px-5 sm:px-7 pt-[max(1rem,env(safe-area-inset-top))] pb-3 bg-surface-elevated border-b border-hairline">
          <h2 id="migrate-title" className="flex items-center gap-2 text-[17px] font-semibold text-foreground">
            {t("wallet.migrate.title", { defaultValue: "Migrate to another wallet" })}
            <span data-testid="migrate-experimental" className="inline-block shrink-0 rounded-full border border-severity-medium/40 bg-severity-medium/10 px-2 py-0.5 text-[11px] font-medium leading-none text-severity-medium">
              {t("wallet.migrate.experimental", { defaultValue: "Experimental" })}
            </span>
          </h2>
          {!busy && (
            <button type="button" onClick={onClose} aria-label={t("common.close", { defaultValue: "Close" })} className="p-2 -mr-2 text-muted hover:text-foreground cursor-pointer">
              <X size={18} />
            </button>
          )}
        </div>

        <div className="px-5 sm:px-7 py-5 space-y-5 text-sm pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          <p className="text-muted leading-relaxed max-w-[70ch]">
            {t("wallet.migrate.intro", { defaultValue: "Every coin moves in its own transaction to the destination wallet's change addresses, at random heights over the window, each with its own fee. Coins on one address move together. Try a dry run on testnet4 or signet first." })}
          </p>

          {!(plan && !plan.rows.some(r => r.status === "planned" || r.status === "signed" || r.status === "sent")) && (
            <p role="note" data-testid="migrate-no-spend" className="flex gap-2 rounded-lg border border-severity-medium/40 bg-severity-medium/10 px-4 py-3 text-foreground">
              <AlertTriangle size={15} className="shrink-0 mt-0.5 text-severity-medium" aria-hidden="true" />
              {t("wallet.migrate.noSpend", { defaultValue: "Do not spend from the destination wallet until the migration ends. Its next change addresses are reserved for the migrated coins, and its own change would land on one of them." })}
            </p>
          )}
          {gate && (
            <p role="note" data-testid="migrate-gate" className="flex gap-2 rounded-lg border border-severity-medium/40 bg-severity-medium/10 px-4 py-3 text-foreground">
              <AlertTriangle size={15} className="shrink-0 mt-0.5 text-severity-medium" aria-hidden="true" />
              {t("wallet.migrate.gate", { defaultValue: "The backend sees every broadcast and destination read of this plan. Your own node, Tor or a Broadcast Pool hides the batch." })}
            </p>
          )}

          {!plan ? (
            <section className="space-y-4" aria-label={t("wallet.migrate.setup", { defaultValue: "Plan" })}>
              <label className="block space-y-1">
                <span className="text-[13px] font-medium text-foreground">{t("wallet.migrate.dest", { defaultValue: "Destination wallet (xpub or descriptor)" })}</span>
                <textarea value={destInput} onChange={e => setDestInput(e.target.value)} rows={2} spellCheck={false} autoComplete="off" data-testid="migrate-dest"
                  aria-invalid={typeof dest === "string"}
                  className="w-full rounded-lg bg-surface-inset border border-card-border p-3 font-mono text-[12px] text-foreground focus:border-bitcoin/50 focus-visible:outline-none" />
              </label>
              {saved.length > 0 && (
                <label className="flex flex-wrap items-center gap-2 text-[13px] text-muted">
                  {t("wallet.migrate.pickSaved", { defaultValue: "Or a saved wallet" })}
                  <select value="" onChange={e => { const b = saved.find(x => x.input === e.target.value); if (b) { setDestInput(b.input); if (isScriptType(b.scriptType)) setDestType(b.scriptType); } }} data-testid="migrate-saved"
                    className="h-9 rounded-md bg-surface-inset border border-card-border px-2 text-foreground cursor-pointer">
                    <option value="">-</option>
                    {saved.map(b => <option key={b.input} value={b.input}>{b.label ?? short(b.input)}</option>)}
                  </select>
                </label>
              )}
              {askType && (
                <label className="flex flex-wrap items-center gap-2 text-[13px] text-foreground">
                  {t("wallet.migrate.destType", { defaultValue: "Address type of the destination wallet" })}
                  <select value={destType} onChange={e => setDestType(e.target.value as ScriptType)} data-testid="migrate-dest-type"
                    className="h-9 rounded-md bg-surface-inset border border-card-border px-2 text-foreground cursor-pointer">
                    {SCRIPT_TYPES.map(st => <option key={st} value={st}>{st}</option>)}
                  </select>
                </label>
              )}
              {typeof dest === "string" && (
                <p role="alert" data-testid="migrate-dest-error" className="text-severity-critical text-[13px]">{t(`wallet.migrate.destErr.${dest}`, { defaultValue: DEST_ERR_EN[dest] })}</p>
              )}
              <fieldset className="space-y-1">
                <legend className="text-[13px] font-medium text-foreground">{t("wallet.migrate.window", { defaultValue: "Spread over" })}</legend>
                <div className="flex gap-1 rounded-lg bg-surface-inset p-1 w-fit">
                  {WINDOW_DAYS.map(d => (
                    <button key={d} type="button" aria-pressed={windowDays === d} onClick={() => setWindowDays(d)} data-testid={`migrate-window-${d}`}
                      className={`h-9 px-3 rounded-md text-[13px] cursor-pointer ${windowDays === d ? "bg-surface-2 text-foreground shadow-(--shadow-card)" : "text-muted hover:text-foreground"}`}>
                      {t("wallet.migrate.days", { n: d, defaultValue: "{{n}} days" })}
                    </button>
                  ))}
                </div>
              </fieldset>
              {poolAvailable && (
                <label className="flex items-center gap-2 text-foreground cursor-pointer min-h-[44px]">
                  <input type="checkbox" checked={pool} onChange={e => setPool(e.target.checked)} className="accent-bitcoin size-4" data-testid="migrate-pool" />
                  {t("wallet.migrate.pool", { defaultValue: "My Electrum server is a Broadcast Pool" })}
                </label>
              )}
              {error && <p role="alert" className="text-severity-critical">{error}</p>}
              <div className="flex justify-end">
                <button type="button" data-testid="migrate-make" onClick={() => void makePlan()} disabled={busy || !dest || typeof dest === "string"}
                  className="inline-flex items-center justify-center gap-2 h-11 px-5 rounded-lg bg-bitcoin/90 hover:bg-bitcoin text-black font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-default">
                  {busy && <Loader2 size={15} className="animate-spin" aria-hidden="true" />}
                  {t("wallet.migrate.make", { defaultValue: "Make plan" })}
                </button>
              </div>
            </section>
          ) : plan.network !== network ? (
            <p role="alert" data-testid="migrate-other-network" className="text-severity-medium">
              {t("wallet.migrate.otherNetwork", { network: plan.network, defaultValue: "This plan is for {{network}}. Switch to that network to continue it." })}
            </p>
          ) : signing && tip !== null && planDest && typeof planDest !== "string" ? (
            <WaveSigning plan={plan} blocked={blocked} sourceKey={sourceKey} sourceQuery={sourceQuery} dest={planDest} tip={tip} onDone={() => setSigning(false)} />
          ) : (
            <PlanView plan={plan} tip={tip} dateAt={dateAt} sats={sats} poolLost={plan.mode === "pool" && !poolAvailable} onEnd={() => void end()} onSignWave={() => setSigning(true)} />
          )}

          {!IS_NATIVE && (
            <p className="text-[12px] text-muted">{t("wallet.migrate.storageWeb", { defaultValue: "This plan, with its signed transactions, is kept in this browser until it ends." })}</p>
          )}
        </div>
      </motion.div>
    </motion.div>,
    document.body,
  );
}

function PlanView({ plan, tip, dateAt, sats, poolLost, onEnd, onSignWave }: { plan: MigrationPlan; tip: number | null; dateAt: (h: number) => string; sats: string; poolLost: boolean; onEnd: () => void; onSignWave: () => void }) {
  const { t } = useTranslation();
  const sum = totals(plan);
  const rows = [...plan.rows].sort((a, b) => a.height - b.height);
  const assigned = plan.rows.filter(r => r.destIndex !== undefined && (r.status === "planned" || r.status === "signed")).sort((a, b) => a.destIndex! - b.destIndex!);
  const wave = tip === null ? [] : waveRows(plan, tip);
  const nextPlanned = rows.find(r => r.status === "planned");
  const labels = migrationLabels(plan);
  const done = !plan.rows.some(r => r.status === "planned" || r.status === "signed" || r.status === "sent");

  return (
    <section className="space-y-5" data-testid="migrate-plan">
      {done && <p role="status" data-testid="migrate-done" className="text-severity-good font-medium">{t("wallet.migrate.done", { defaultValue: "Migration complete. Download the labels, then end the plan." })}</p>}
      {done && (plan.skipped?.length ?? 0) > 0 && (
        <p data-testid="migrate-done-left" className="text-severity-medium text-[13px]">{t("wallet.migrate.doneLeft", { n: plan.skipped!.length, defaultValue: "{{n}} coins were left out of this plan and are still in this wallet." })}</p>
      )}

      {assigned.length > 0 && (
        <div className="rounded-lg bg-surface-inset px-4 py-3 text-[13px] space-y-1" data-testid="migrate-dest-check">
          <p className="text-foreground font-medium">{t("wallet.migrate.destCheck", { defaultValue: "Check these on the destination wallet before signing" })}</p>
          {[assigned[0]!, ...(assigned.length > 1 ? [assigned[assigned.length - 1]!] : [])].map(r => (
            <p key={r.id} className="text-muted"><span className="num text-foreground">/1/{r.destIndex}</span> <span className="font-mono text-foreground break-all selectable">{r.destAddress}</span></p>
          ))}
        </div>
      )}

      <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3" data-testid="migrate-totals">
        <Stat label={t("wallet.migrate.txs", { defaultValue: "Transactions" })} value={fmtN(sum.count)} />
        <Stat label={t("wallet.migrate.total", { defaultValue: "Total" })} value={`${fmtN(sum.sats)} ${sats}`} />
        <Stat label={t("wallet.migrate.fees", { defaultValue: "Fees so far" })} value={`${fmtN(sum.fees)} ${sats}`} />
        <Stat label={t("wallet.migrate.ends", { defaultValue: "Ends about" })} value={dateAt(sum.endHeight)} />
      </dl>

      <div className="overflow-x-auto -mx-5 sm:mx-0">
        <table className="w-full text-[13px]">
          <thead className="text-left text-muted">
            <tr>
              <th className="font-normal px-2 py-1.5">{t("wallet.migrate.colCoin", { defaultValue: "Coin" })}</th>
              <th className="font-normal px-2 py-1.5">{t("wallet.migrate.colDest", { defaultValue: "To" })}</th>
              <th className="font-normal px-2 py-1.5 text-right">{t("wallet.migrate.colAmount", { defaultValue: "Amount" })}</th>
              <th className="font-normal px-2 py-1.5 text-right">{t("wallet.migrate.colFee", { defaultValue: "Fee" })}</th>
              <th className="font-normal px-2 py-1.5 text-right">{t("wallet.migrate.colHeight", { defaultValue: "Height" })}</th>
              <th className="font-normal px-2 py-1.5">{t("wallet.migrate.colStatus", { defaultValue: "Status" })}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.id} data-testid="migrate-row" className="border-t border-hairline">
                <td className="px-2 py-1.5 font-mono whitespace-nowrap">{short(r.id)}{r.coins.length > 1 && <span className="text-muted"> +{r.coins.length - 1}</span>}</td>
                <td className="px-2 py-1.5 font-mono whitespace-nowrap">{r.destIndex === undefined ? <span className="text-muted">-</span> : <>/1/{r.destIndex} {short(r.destAddress!)}</>}</td>
                <td className="px-2 py-1.5 num text-right whitespace-nowrap">{fmtN(coinsTotal(r.coins) - (r.fee ?? 0))}</td>
                <td className="px-2 py-1.5 num text-right whitespace-nowrap">{r.fee === undefined ? "-" : fmtN(r.fee)}</td>
                <td className="px-2 py-1.5 num text-right whitespace-nowrap">{fmtN(r.height)} <span className="text-muted">{dateAt(r.height)}</span></td>
                <td className={`px-2 py-1.5 ${STATUS_TONE[r.status]}`}>
                  <span className="whitespace-nowrap">{t(`wallet.migrate.status.${r.status}`, { defaultValue: STATUS_EN[r.status] })}</span>
                  {r.error && <span data-testid="migrate-row-error" className="block text-[12px] text-severity-high min-w-[12rem]">{rowErrorText(r.error, t)}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {plan.skipped && plan.skipped.length > 0 && (
        <div className="space-y-1" data-testid="migrate-skipped">
          <p className="text-[13px] font-medium text-foreground">{t("wallet.migrate.skipped", { defaultValue: "Left out" })}</p>
          <ul className="text-[13px] text-muted space-y-0.5">
            {plan.skipped.map(s => (
              <li key={`${s.coin.txid}:${s.coin.vout}`}>
                <span className="font-mono">{short(`${s.coin.txid}:${s.coin.vout}`)}</span> <span className="num">{fmtN(s.coin.value)} {sats}</span>:{" "}
                {t(`wallet.migrate.skip.${s.reason}`, { defaultValue: SKIP_EN[s.reason] })}
              </li>
            ))}
          </ul>
        </div>
      )}

      <p className="text-[13px] text-muted">
        {plan.mode === "app"
          ? t("wallet.migrate.modeApp", { defaultValue: "Each signed transaction is broadcast when its height is reached, while this wallet is open here. One that misses its height by more than 6 blocks is rescheduled, never sent late." })
          : t("wallet.migrate.modePool", { defaultValue: "Each transaction is sent to the Broadcast Pool once signed; it holds it until its height." })}
      </p>
      {poolLost && (
        <p role="alert" data-testid="migrate-pool-lost" className="text-severity-medium text-[13px]">
          {t("wallet.migrate.poolLost", { defaultValue: "This plan sends to a Broadcast Pool, but the backend is no longer that Electrum server. Switch back to it before signing more transactions." })}
        </p>
      )}

      {labels.length > 0 && (
        <div className="space-y-2 border-t border-hairline pt-4">
          <button type="button" data-testid="migrate-labels" onClick={() => downloadBip329(labels, "migration-labels.jsonl")}
            className="h-10 px-4 rounded-lg border border-hairline-strong text-foreground hover:border-bitcoin/50 cursor-pointer">
            {t("wallet.migrate.labels", { defaultValue: "Download labels" })}
          </button>
          <p className="text-[13px] text-muted">{t("wallet.migrate.labelsNote", { defaultValue: "Keep migrated coins apart: spending them together links them again." })}</p>
        </div>
      )}

      <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-3">
        <button type="button" data-testid="migrate-end" onClick={onEnd} className="h-11 px-4 rounded-lg text-muted hover:text-foreground cursor-pointer">
          {t("wallet.migrate.end", { defaultValue: "End plan" })}
        </button>
        {!done && (wave.length === 0 && nextPlanned ? (
          <span className="text-[13px] text-muted" data-testid="migrate-next-wave">{t("wallet.migrate.nextWave", { date: dateAt(nextPlanned.height - WAVE_BLOCKS), defaultValue: "Next wave from {{date}}" })}</span>
        ) : wave.length > 0 && (
          <button type="button" data-testid="migrate-sign-wave" onClick={onSignWave}
            className="h-11 px-5 rounded-lg bg-bitcoin/90 hover:bg-bitcoin text-black font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-default">
            {t("wallet.migrate.signWave", { n: wave.length, defaultValue: "Sign the next wave ({{n}})" })}
          </button>
        ))}
      </div>
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[12px] text-muted">{label}</dt>
      <dd className="num text-foreground truncate">{value}</dd>
    </div>
  );
}
