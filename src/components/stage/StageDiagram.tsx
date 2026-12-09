"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { probColor } from "@/components/viz/shared/linkabilityColors";
import type { BoltzmannLookup } from "@/components/viz/buildFlowGraph";
import type { MempoolTransaction } from "@/lib/api/types";
import type { Severity } from "@/lib/types";
import type { Party, PayjoinClaim } from "@/lib/view/payjoin-claim";
import { layoutFlow, curve, type StageRow as Row, type StageSide, type Port } from "./stage-layout";
import { bestLinkProb, type TxReadings } from "./analyst";
import { StageRow } from "./StageRow";
import { VerticalFlowBand } from "./VerticalFlowBand";
import { useStage } from "./StageContext";
import { PARTY_EASE, PARTY_VAR } from "./PayjoinViewSwitch";

export interface StageDiagramProps {
  tx: MempoolTransaction;
  inRows: Row[];
  outRows: Row[];
  stacked: boolean;
  usdPrice?: number | null;
  /** Real Boltzmann link probabilities, when computed. */
  lookup: BoltzmannLookup | null;
  /** Linkability mode: draw links by probability instead of value ribbons. */
  linkMode: boolean;
  /** Analyst view readings, or null when the view is off. */
  readings: TxReadings | null;
  /** Claimed owners (Payjoin clear view), or null. */
  parties: PayjoinClaim | null;
  onAddressClick?: (address: string) => void;
  onShowMore: (side: StageSide) => void;
}

const SEV_RANK: Severity[] = ["critical", "high", "medium", "low", "good"];
/** Above this many input x output pairs, only the active row's links are drawn. */
const MAX_LINKS = 2500;

/** Flow color of a row: its most severe finding-backed tag, green for anon sets, neutral otherwise. */
function rowTone(row: Row): { color: string; toned: boolean } {
  if (row.kind === "more") return { color: "var(--muted)", toned: false };
  const sev = SEV_RANK.find((s) => row.tags.some((t) => t.source.kind === "finding" && t.severity === s));
  if (sev && sev !== "good") return { color: `var(--severity-${sev})`, toned: true };
  if (row.kind === "tier" || row.tags.some((t) => t.kind === "anon-set") || sev === "good") return { color: "var(--severity-good)", toned: true };
  return { color: "var(--muted)", toned: false };
}

/** Claimed owner of a row: tiers only when every member shares it, never a "more" row. */
function partyOf(row: Row, claim: PayjoinClaim | null): Party | null {
  if (!claim || row.kind === "more") return null;
  const list = row.side === "input" ? claim.inputs : claim.outputs;
  const idx = row.kind === "io" ? [row.io.index] : row.members.map((m) => m.index);
  const p = list[idx[0]!];
  return p && idx.every((i) => list[i] === p) ? p : null;
}

const gradId = (side: StageSide, color: string) => `stg-${side}-${color.replace(/[^a-z]/gi, "")}`;

function usePorts(ref: React.RefObject<HTMLDivElement | null>, midRef: React.RefObject<HTMLDivElement | null>, enabled: boolean, deps: unknown) {
  const [state, setState] = useState<{ ports: Map<string, number>; width: number; height: number }>({ ports: new Map(), width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!enabled || !el) return;
    const measure = () => {
      const box = el.getBoundingClientRect();
      const ports = new Map<string, number>();
      el.querySelectorAll<HTMLElement>("[data-port]").forEach((n) => {
        const r = n.getBoundingClientRect();
        ports.set(n.dataset.port!, r.top - box.top + r.height / 2);
      });
      setState({ ports, width: midRef.current?.getBoundingClientRect().width ?? 0, height: box.height });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    for (const c of Array.from(el.children)) ro.observe(c);
    return () => ro.disconnect();
  }, [ref, midRef, enabled, deps]);
  return state;
}

export function StageDiagram({ tx, inRows, outRows, stacked, usdPrice, lookup, linkMode, readings, parties, onAddressClick, onShowMore }: StageDiagramProps) {
  const { t } = useTranslation();
  const reduce = useReducedMotion();
  // The last claim stays drawn (at zero opacity) so leaving the clear view fades out.
  const [kept, setKept] = useState(parties);
  if (parties && parties !== kept) setKept(parties);
  const partyOn = parties !== null;
  const { highlightFindingId, onFindingClick, isRevealed } = useStage();
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const midRef = useRef<HTMLDivElement>(null);
  const { ports, width, height } = usePorts(gridRef, midRef, !stacked, `${inRows.length}:${outRows.length}:${!!readings}:${linkMode}:${partyOn}`);

  const all = useMemo(() => [...inRows, ...outRows], [inRows, outRows]);
  const active = all.find((r) => r.key === activeKey) ?? null;
  const hotKeys = useMemo(() => new Set(highlightFindingId
    ? all.filter((r) => r.kind !== "more" && r.tags.some((t) => t.source.kind === "finding" && t.source.findingId === highlightFindingId)).map((r) => r.key)
    : []), [all, highlightFindingId]);
  const onActivate = useCallback((key: string | null) => setActiveKey(key), []);

  const probOf = (row: Row): number | null => {
    if (!lookup || !linkMode || !active || active.kind !== "io" || row.kind !== "io" || active.side === row.side) return null;
    return active.side === "input" ? lookup.getProb(active.io.index, row.io.index) : lookup.getProb(row.io.index, active.io.index);
  };
  const sums = { input: inRows.reduce((s, r) => s + r.value, 0), output: outRows.reduce((s, r) => s + r.value, 0) };

  const flow = useMemo(() => {
    if (stacked || linkMode || width <= 0) return null;
    const toPorts = (rows: Row[]): Port[] => rows.flatMap((r) => (ports.has(r.key) ? [{ key: r.key, y: ports.get(r.key)!, value: r.value }] : []));
    return layoutFlow(toPorts(inRows), toPorts(outRows), { width, maxBand: 36, maxJunction: Math.min(280, height * 0.6) });
  }, [stacked, linkMode, width, height, ports, inRows, outRows]);
  const portWidths = useMemo(() => new Map(flow?.ribbons.map((r) => [r.key, r.width]) ?? []), [flow]);
  const tones = useMemo(() => new Map(all.map((r) => [r.key, rowTone(r)])), [all]);
  const partyKeys = useMemo(() => new Map(all.map((r) => [r.key, partyOf(r, kept)])), [all, kept]);

  const links = useMemo(() => {
    if (stacked || !lookup || !linkMode || width <= 0) return [];
    const ins = inRows.filter((r) => r.kind === "io" && ports.has(r.key));
    const outs = outRows.filter((r) => r.kind === "io" && ports.has(r.key));
    const drawAll = ins.length * outs.length <= MAX_LINKS;
    const out: { key: string; d: string; p: number; unreliable: boolean; ends: [string, string] }[] = [];
    for (const a of ins) for (const b of outs) {
      if (a.kind !== "io" || b.kind !== "io") continue;
      if (!drawAll && activeKey !== a.key && activeKey !== b.key) continue;
      const p = lookup.getProb(a.io.index, b.io.index);
      if (p <= 0) continue;
      out.push({ key: `${a.key}>${b.key}`, d: curve(0, ports.get(a.key)!, width, ports.get(b.key)!), p, unreliable: lookup.timedOut, ends: [a.key, b.key] });
    }
    return out;
  }, [stacked, lookup, linkMode, width, ports, inRows, outRows, activeKey]);

  const renderRow = (row: Row) => {
    const outIdx = row.kind === "io" ? [row.io.index] : row.kind === "tier" ? row.members.map((m) => m.index) : [];
    const reading = readings && row.side === "output" && outIdx.length ? readings.outputs.get(outIdx[0]!) ?? null : null;
    const best = lookup && reading?.kind === "blinded"
      ? Math.max(...outIdx.map((o) => bestLinkProb(lookup.getProb, tx.vin.length, o)))
      : null;
    const prob = probOf(row);
    return (
      <StageRow
        key={row.key}
        row={row}
        tx={tx}
        usdPrice={usdPrice}
        stacked={stacked}
        active={row.key === activeKey || hotKeys.has(row.key)}
        dimmed={prob !== null && prob <= 0}
        linkProb={prob}
        reading={reading}
        bestProb={best}
        share={sums[row.side] > 0 ? row.value / sums[row.side] : 0}
        tone={tones.get(row.key)!.color}
        party={partyOn ? partyKeys.get(row.key) ?? null : null}
        portWidth={linkMode ? 2 : portWidths.get(row.key)}
        onActivate={onActivate}
        onAddressClick={onAddressClick}
        onShowMore={onShowMore}
      />
    );
  };

  const cluster = readings?.cluster && isRevealed(readings.cluster.findingId) ? readings.cluster : null;
  // The bracket fades in (with a slight settle unless reduced motion) when the Analyst view turns on.
  const bracketIn = reduce ? { opacity: 0 } : { opacity: 0, scale: 0.985 };
  const inputsCol = (
    <div className={`relative flex flex-col gap-1 min-w-0 transition-[padding] duration-300 ${cluster ? "p-1 pt-7" : ""}`}>
      <AnimatePresence>
        {cluster && (
          <motion.div
            key="cluster"
            initial={bracketIn}
            animate={{ opacity: 1, scale: 1 }}
            exit={bracketIn}
            transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
            className="absolute inset-0 rounded-xl border border-dashed border-bitcoin/45 pointer-events-none"
          >
            <button
              type="button"
              onClick={() => onFindingClick?.(cluster.findingId)}
              className="pointer-events-auto absolute top-1.5 left-3 text-[11px] text-bitcoin hover:underline cursor-pointer rounded focus-visible:outline-2 focus-visible:outline-bitcoin"
            >
              {t("stage.analyst.cluster", { n: cluster.inputCount, defaultValue: "Read as one owner: {{n}} inputs (common input ownership)" })}
            </button>
          </motion.div>
        )}
      </AnimatePresence>
      {inRows.map(renderRow)}
    </div>
  );
  const outputsCol = <div className="flex flex-col gap-1 min-w-0">{outRows.map(renderRow)}</div>;
  const eyebrow = (side: StageSide) => side === "input"
    ? t("stage.inputs", { n: tx.vin.length, defaultValue: "Inputs · {{n}}" })
    : t("stage.outputs", { n: tx.vout.length, defaultValue: "Outputs · {{n}}" });

  if (stacked) {
    return (
      <div className="flex flex-col gap-2">
        <p className="eyebrow px-3">{eyebrow("input")}</p>
        {inputsCol}
        <VerticalFlowBand
          inRows={inRows}
          outRows={outRows}
          tones={tones}
          parties={kept ? partyKeys : null}
          partyOn={partyOn}
          lookup={lookup}
          linkMode={linkMode}
          activeKey={activeKey}
          hotKeys={hotKeys}
          onActivate={onActivate}
        />
        <p className="eyebrow px-3">{eyebrow("output")}</p>
        {outputsCol}
      </div>
    );
  }

  const dimAll = activeKey !== null || hotKeys.size > 0;
  const gradients = [...new Set([...tones.values()].map((x) => x.color))]
    .flatMap((color) => (["input", "output"] as const).map((side) => [gradId(side, color), color, side] as const));
  const isLit = (key: string) => key === activeKey || hotKeys.has(key);
  return (
    <div>
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(72px,24%)_minmax(0,1fr)] mb-2">
        <p className="eyebrow px-3">{eyebrow("input")}</p>
        <span />
        <p className="eyebrow px-3">{eyebrow("output")}</p>
      </div>
      {/* Long lists align to the top so the first rows of both sides stay in view. */}
      <div ref={gridRef} className={`grid grid-cols-[minmax(0,1fr)_minmax(72px,24%)_minmax(0,1fr)] ${Math.max(inRows.length, outRows.length) > 14 ? "items-start" : "items-center"}`}>
        {inputsCol}
        <div ref={midRef} className="self-stretch relative">
          {width > 0 && (
            <svg width={width} height={height} className="absolute inset-0 overflow-visible" aria-hidden="true">
              {flow && (
                <>
                  <defs>
                    {gradients.map(([id, color, side]) => (
                      <linearGradient key={id} id={id}>
                        <stop offset="0%" stopColor={side === "input" ? "var(--muted)" : color} stopOpacity={side === "input" ? 0.35 : 0.45} />
                        <stop offset="100%" stopColor={color} stopOpacity={side === "input" ? 0.7 : 1} />
                      </linearGradient>
                    ))}
                    {/* Party ribbons: full color at the row, thinning toward the junction where both parties mix. */}
                    {kept && (["s", "r"] as const).flatMap((p) => (["input", "output"] as const).map((side) => (
                      <linearGradient key={`p-${p}-${side}`} id={`stg-party-${p}-${side}`}>
                        <stop offset="0%" stopColor={PARTY_VAR[p]} stopOpacity={side === "input" ? 0.95 : 0.3} />
                        <stop offset="100%" stopColor={PARTY_VAR[p]} stopOpacity={side === "input" ? 0.3 : 0.95} />
                      </linearGradient>
                    )))}
                  </defs>
                  {flow.ribbons.map((r) => {
                    const tone = tones.get(r.key)!;
                    const party = partyKeys.get(r.key) ?? null;
                    const op = dimAll ? (isLit(r.key) ? 0.85 : 0.1) : tone.toned ? 0.5 : 0.32;
                    return (
                      <g key={r.key}>
                        {/* The on-chain tone; hidden under the party color on screen, kept for print. */}
                        <path
                          d={r.d}
                          fill={`url(#${gradId(r.side, tone.color)})`}
                          className={partyOn && party ? "opacity-0 print:opacity-100" : ""}
                          style={{ fillOpacity: op, transition: `fill-opacity 150ms ease-out, opacity ${PARTY_EASE}` }}
                        />
                        {party && (
                          <path
                            d={r.d}
                            data-party-ribbon={partyOn ? party : undefined}
                            fill={`url(#stg-party-${party}-${r.side})`}
                            className="print:hidden"
                            style={{ opacity: partyOn ? 1 : 0, fillOpacity: dimAll ? (isLit(r.key) ? 0.9 : 0.1) : 0.62, transition: `fill-opacity 150ms ease-out, opacity ${PARTY_EASE}` }}
                          />
                        )}
                      </g>
                    );
                  })}
                  <rect x={flow.junction.x - 2} y={flow.junction.y0 - 2} width={4} height={Math.max(4, flow.junction.y1 - flow.junction.y0 + 4)} rx={2} style={{ fill: "var(--foreground)", fillOpacity: 0.6 }} />
                </>
              )}
              {links.map((l) => {
                const lit = activeKey === null || l.ends.includes(activeKey);
                return (
                  <path
                    key={l.key}
                    d={l.d}
                    fill="none"
                    strokeLinecap="round"
                    strokeDasharray={l.unreliable ? "3 4" : undefined}
                    style={{
                      stroke: l.unreliable ? "var(--hairline-strong)" : probColor(l.p),
                      strokeWidth: 1 + l.p * 3,
                      strokeOpacity: lit ? 0.35 + l.p * 0.6 : 0.06,
                      transition: "stroke-opacity 150ms ease-out",
                    }}
                  />
                );
              })}
            </svg>
          )}
        </div>
        {outputsCol}
      </div>
    </div>
  );
}
