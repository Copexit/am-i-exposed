"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { animate, useReducedMotion, type AnimationPlaybackControls } from "motion/react";
import { Eye, Link2, Maximize2, X } from "lucide-react";
import { useFullscreen } from "@/hooks/useFullscreen";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { findingKeys } from "@/lib/finding-utils";
import { formatSats, calcFeeRate, calcVsize } from "@/lib/format";
import { buildBoltzmannLookup, type BoltzmannLookup } from "@/components/viz/buildFlowGraph";
import type { MempoolTransaction, MempoolOutspend } from "@/lib/api/types";
import type { BoltzmannWorkerResult } from "@/lib/analysis/boltzmann-pool";
import type { ResultViewModel } from "@/lib/view/tx-view-model";
import type { Party, PayjoinClaim, PayjoinView } from "@/lib/view/payjoin-claim";
import { buildStageRows, groupsTiers, type StageSide } from "./stage-layout";
import { buildAnalystReadings, type TxReadings } from "./analyst";
import { StageContext, type StageCtx } from "./StageContext";
import { StageDiagram } from "./StageDiagram";
import { AnalystSummary, LinkLegend } from "./StageNotes";
import { PayjoinViewSwitch } from "./PayjoinViewSwitch";

export interface TxStageProps {
  tx: MempoolTransaction;
  vm: ResultViewModel;
  outspends?: MempoolOutspend[] | null;
  usdPrice?: number | null;
  boltzmannResult?: BoltzmannWorkerResult | null;
  onAddressClick?: (address: string) => void;
  onFindingClick?: (findingId: string) => void;
  /** Rescan a related transaction (the child that co-spent outputs, a shared parent). */
  onTxClick?: (txid: string) => void;
  highlightFindingId?: string | null;
  reveal?: { isRevealed: (findingId: string) => boolean; playing: boolean };
  /**
   * A Payjoin ownership claim from the link: it replaces the Analyst view toggle.
   * "clear" draws the party overlay, "outsider" the Analyst view.
   */
  payjoin?: { claim: PayjoinClaim; view: PayjoinView; onViewChange: (v: PayjoinView) => void; /** This party is labelled "You" */ you?: Party } | null;
}

/** Rows per side before the rest collapses into a "more" row. */
const LIMIT = 12;
/** Below this width the stage stacks inputs above outputs. */
const STACK_BELOW = 640;

/**
 * The transaction stage: value flow from inputs to outputs, with every tag
 * taken from the view model (vm.io) and linked to the finding behind it.
 * Spend status comes from vm.io, or from `outspends` when the view model was
 * built before they arrived.
 */
export function TxStage({ tx, vm, outspends, usdPrice, boltzmannResult, onAddressClick, onFindingClick, onTxClick, highlightFindingId = null, reveal, payjoin = null }: TxStageProps) {
  const { t } = useTranslation();
  const [linkMode, setLinkMode] = useState(false);
  const [analyst, setAnalyst] = useState(false);
  const [open, setOpen] = useState<Record<StageSide, boolean>>({ input: false, output: false });
  // Showing every row (fullscreen, "+N more") keeps a CoinJoin's equal outputs grouped;
  // only the explicit "Show individual outputs" lists them one by one.
  const [individual, setIndividual] = useState(false);
  const { isExpanded: full, expand, collapse } = useFullscreen();
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(null);

  const lookup = useMemo(() => buildBoltzmannLookup(boltzmannResult, true, tx), [boltzmannResult, tx]);
  const analystOn = payjoin ? payjoin.view === "outsider" : analyst;
  const parties = payjoin?.view === "clear" ? payjoin.claim : null;
  const readings = useMemo(() => (analystOn ? buildAnalystReadings(vm) : null), [analystOn, vm]);
  const byId = useMemo(() => new Map(vm.all.map((f) => [f.id as string, f])), [vm.all]);
  const isRevealed = reveal?.isRevealed;

  const ctx = useMemo<StageCtx>(() => ({
    findingTitle: (id) => {
      const f = byId.get(id);
      return f ? t(findingKeys(f.id, "title", f.params), { ...f.params, defaultValue: f.title }) : null;
    },
    onFindingClick,
    onTxClick,
    highlightFindingId,
    isRevealed: isRevealed ?? (() => true),
    showTip: (el, text) => {
      const r = el.getBoundingClientRect();
      setTip({ text, x: r.left + r.width / 2, y: r.top });
    },
    hideTip: () => setTip(null),
    you: payjoin?.you,
  }), [byId, t, onFindingClick, onTxClick, highlightFindingId, isRevealed, payjoin?.you]);

  const title = t("stage.title", { defaultValue: "Transaction flow" });
  const toggles = (
    <div className="flex flex-wrap items-center gap-1.5">
      {lookup && (
        <Toggle pressed={linkMode} onClick={() => setLinkMode((v) => !v)} icon={<Link2 size={13} aria-hidden="true" />}>
          {t("stage.linkability", { defaultValue: "Linkability" })}
        </Toggle>
      )}
      {!payjoin && (
        <Toggle pressed={analyst} onClick={() => setAnalyst((v) => !v)} icon={<Eye size={13} aria-hidden="true" />}>
          {t("stage.analystView", { defaultValue: "Analyst view" })}
        </Toggle>
      )}
    </div>
  );

  if (!vm.io) return null;
  const body = (forceAll: boolean) => (
    <StageBody
      tx={tx} vm={vm} outspends={outspends} usdPrice={usdPrice} lookup={lookup} linkMode={linkMode} readings={readings} parties={parties}
      open={forceAll ? { input: true, output: true } : open} setOpen={setOpen} scroll={!forceAll}
      individual={individual} setIndividual={setIndividual}
      onAddressClick={onAddressClick}
    />
  );

  return (
    <StageContext.Provider value={ctx}>
      <section data-testid="tx-stage" aria-label={title} className="w-full rounded-xl border border-hairline bg-surface-1 shadow-(--shadow-card)">
        <header className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3 pb-2 sm:px-5">
          <h3 className="eyebrow">{title}</h3>
          <div className="flex items-center gap-1.5">
            {toggles}
            <button
              type="button"
              onClick={expand}
              aria-label={t("stage.fullscreen", { defaultValue: "Open fullscreen" })}
              title={t("stage.fullscreen", { defaultValue: "Open fullscreen" })}
              className="inline-flex items-center justify-center size-11 sm:size-8 rounded-lg text-muted hover:text-foreground hover:bg-surface-2 cursor-pointer focus-visible:outline-2 focus-visible:outline-bitcoin"
            >
              <Maximize2 size={14} aria-hidden="true" />
            </button>
          </div>
        </header>
        {!full && body(false)}
      </section>

      {full && (
        <FullscreenStage
          title={title}
          toggles={payjoin ? <><PayjoinViewSwitch view={payjoin.view} onChange={payjoin.onViewChange} />{toggles}</> : toggles}
          onClose={collapse}
        >
          {body(true)}
        </FullscreenStage>
      )}

      {tip && (
        <div
          role="presentation"
          className="fixed z-[70] pointer-events-none max-w-[280px] -translate-x-1/2 -translate-y-full rounded-lg border border-hairline-strong bg-surface-float shadow-(--shadow-card) px-2.5 py-1.5 text-[12px] leading-snug text-foreground shadow-lg"
          style={{ left: Math.min(Math.max(tip.x, 150), (typeof window !== "undefined" ? window.innerWidth : 1000) - 150), top: tip.y - 6 }}
        >
          {tip.text}
        </div>
      )}
    </StageContext.Provider>
  );
}

function Toggle({ pressed, onClick, icon, children }: { pressed: boolean; onClick: () => void; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 h-11 sm:h-8 px-3 rounded-lg border text-[12px] transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-bitcoin ${
        pressed ? "border-bitcoin/50 bg-bitcoin/10 text-bitcoin" : "border-hairline-strong text-muted hover:text-foreground hover:border-foreground/25"
      }`}
    >
      {icon}
      {children}
    </button>
  );
}

interface StageBodyProps {
  tx: MempoolTransaction;
  vm: ResultViewModel;
  outspends?: MempoolOutspend[] | null;
  usdPrice?: number | null;
  lookup: BoltzmannLookup | null;
  linkMode: boolean;
  readings: TxReadings | null;
  /** Claimed owners, drawn only in the Payjoin clear view. */
  parties: PayjoinClaim | null;
  open: Record<StageSide, boolean>;
  setOpen: React.Dispatch<React.SetStateAction<Record<StageSide, boolean>>>;
  /** Equal CoinJoin outputs listed one by one instead of as tiers. */
  individual: boolean;
  setIndividual: (v: boolean) => void;
  /** Cap the height and scroll inside (inline stage); the fullscreen view scrolls itself. */
  scroll: boolean;
  onAddressClick?: (address: string) => void;
}

function StageBody({ tx, vm, outspends, usdPrice, lookup, linkMode, readings, parties, open, setOpen, individual, setIndividual, scroll, onAddressClick }: StageBodyProps) {
  const { t, i18n } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(e!.contentRect.width));
    ro.observe(el);
    setWidth(el.getBoundingClientRect().width);
    return () => ro.disconnect();
  }, []);

  const io = vm.io!;
  const outputs = useMemo(
    () => (outspends ? io.outputs.map((o) => (o.spent === null && outspends[o.index] ? { ...o, spent: outspends[o.index]!.spent } : o)) : io.outputs),
    [io.outputs, outspends],
  );
  // Tiers group a CoinJoin's equal outputs; linkability needs individual outputs.
  const grouped = groupsTiers(vm.isCoinJoin, individual, linkMode);
  const inRows = useMemo(() => buildStageRows(io.inputs, "input", { groupTiers: false, limit: open.input ? null : LIMIT }), [io.inputs, open.input]);
  const outRows = useMemo(() => buildStageRows(outputs, "output", { groupTiers: grouped, limit: open.output ? null : LIMIT }), [outputs, grouped, open.output]);
  const onShowMore = useCallback((side: StageSide) => setOpen((o) => ({ ...o, [side]: true })), [setOpen]);
  const tall = scroll && Math.max(inRows.length, outRows.length) > 14;
  const lang = i18n.language;
  const { scope, inner } = useViewHeight(`${!!readings}|${!!parties}`);

  return (
    <div ref={ref} className="px-1 pb-3 sm:px-2">
      <div ref={scope}>
        <div ref={inner} className="flow-root">
          {readings && <AnalystSummary readings={readings} hasLookup={!!lookup} />}
          {linkMode && lookup && <LinkLegend timedOut={lookup.timedOut} />}
          {width > 0 && (
            <div className={tall ? "max-h-[72vh] overflow-y-auto overscroll-contain" : ""}>
              <StageDiagram
                tx={tx} inRows={inRows} outRows={outRows} stacked={width < STACK_BELOW} usdPrice={usdPrice}
                lookup={lookup} linkMode={linkMode} readings={readings} parties={parties} onAddressClick={onAddressClick} onShowMore={onShowMore}
              />
            </div>
          )}
          <footer className="mt-3 mx-3 pt-3 border-t border-hairline flex flex-wrap items-center gap-x-4 gap-y-2 text-[12px] text-muted">
            <span className="num">{t("stage.fee", { amount: formatSats(tx.fee, lang), defaultValue: "fee {{amount}}" })}</span>
            <span className="num">{t("stage.feeRate", { rate: calcFeeRate(tx), defaultValue: "{{rate}} sat/vB" })}</span>
            <span className="num">{t("stage.vsize", { vsize: calcVsize(tx.weight).toLocaleString(lang), defaultValue: "{{vsize}} vB" })}</span>
            <span className="num">{t("stage.weight", { weight: tx.weight.toLocaleString(lang), defaultValue: "{{weight}} WU" })}</span>
            <span className="flex-1" />
            {grouped && outRows.some((r) => r.kind === "tier") && (
              <FooterButton onClick={() => { setIndividual(true); onShowMore("output"); }}>{t("stage.showIndividual", { defaultValue: "Show individual outputs" })}</FooterButton>
            )}
            {vm.isCoinJoin && individual && !linkMode && (
              <FooterButton onClick={() => setIndividual(false)}>{t("stage.showGrouped", { defaultValue: "Group equal outputs" })}</FooterButton>
            )}
            {scroll && (open.input || open.output) && (
              <FooterButton onClick={() => { setOpen({ input: false, output: false }); setIndividual(false); }}>{t("stage.collapse", { defaultValue: "Collapse" })}</FooterButton>
            )}
          </footer>
        </div>
      </div>
    </div>
  );
}

/**
 * Eases the stage's height when the view changes (Analyst, Payjoin parties).
 * The content inside renders at its final size at once, so port and ribbon measurement
 * sees one change; only the outer clip height animates. Height is auto at rest and
 * overflow hidden only while animating; first render and resizes are not animated.
 */
function useViewHeight(viewKey: string) {
  const scope = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotion();
  const lastH = useRef(0);
  const running = useRef<AnimationPlaybackControls | null>(null);
  const first = useRef(true);

  const run = useCallback((to: number) => {
    const outer = scope.current;
    if (!outer) return;
    // Mid-animation the outer box holds an inline height: start from where it is now.
    const from = outer.style.height ? outer.getBoundingClientRect().height : lastH.current;
    running.current?.stop();
    lastH.current = to;
    if (Math.abs(from - to) < 1) { outer.style.height = ""; outer.style.overflow = ""; running.current = null; return; }
    outer.style.height = `${from}px`;
    outer.style.overflow = "hidden";
    const a = animate(outer, { height: to }, { duration: 0.45, ease: [0.22, 1, 0.36, 1] });
    running.current = a;
    void a.then(() => {
      if (running.current !== a) return;
      running.current = null;
      outer.style.height = "";
      outer.style.overflow = "";
    });
  }, []);

  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const h = el.getBoundingClientRect().height;
      // A late size change while easing (fonts, lazy rows) retargets; otherwise just record it.
      if (!running.current) lastH.current = h;
      else if (Math.abs(h - lastH.current) >= 1) run(h);
    });
    ro.observe(el);
    lastH.current = el.getBoundingClientRect().height;
    return () => { ro.disconnect(); running.current?.stop(); };
  }, [run]);

  useLayoutEffect(() => {
    if (first.current) { first.current = false; return; }
    const el = inner.current;
    if (!el) return;
    const to = el.getBoundingClientRect().height;
    if (reduce) { lastH.current = to; return; }
    run(to);
  }, [viewKey, reduce, run]);

  return { scope, inner };
}

function FooterButton({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="min-h-11 sm:min-h-0 px-1 text-bitcoin/85 hover:text-bitcoin cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-bitcoin">
      {children}
    </button>
  );
}

function FullscreenStage({ title, toggles, onClose, children }: { title: string; toggles: React.ReactNode; onClose: () => void; children: React.ReactNode }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useFocusTrap(ref, true);
  useEffect(() => { closeRef.current?.focus(); }, []);
  return createPortal(
    <div ref={ref} role="dialog" aria-modal="true" aria-label={title} className="fixed inset-0 z-[60] flex flex-col bg-background">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-hairline sm:px-6">
        <h2 className="eyebrow">{title}</h2>
        <div className="flex items-center gap-1.5">
          {toggles}
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label={t("common.close", { defaultValue: "Close" })}
            className="inline-flex items-center justify-center size-11 sm:size-9 rounded-lg text-muted hover:text-foreground hover:bg-surface-2 cursor-pointer focus-visible:outline-2 focus-visible:outline-bitcoin"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[1360px] py-4 sm:px-4">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
