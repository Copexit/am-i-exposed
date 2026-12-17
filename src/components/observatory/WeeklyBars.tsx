"use client";

import { useMemo, useState } from "react";
import { ParentSize } from "@visx/responsive";
import { scaleBand, scaleLinear } from "@visx/scale";
import { Group } from "@visx/group";
import { AxisBottom, AxisLeft } from "@visx/axis";
import { tooltipStyles } from "./TrendChart";

export interface WeeklyBarsWeek { end: number; byOperator: Record<string, number> }
export interface WeeklyBarsSeries { id: string; label: string; color: string }

interface WeeklyBarsProps {
  weeks: WeeklyBarsWeek[];
  /** Stack order, bottom first. Values of ids not listed are not drawn. */
  series: WeeklyBarsSeries[];
  ariaLabel: string;
  formatDate: (ms: number) => string;
  locale: string;
  /** Tooltip heading for a week, given its formatted end date. */
  weekLabel?: (date: string) => string;
  /** Tooltip label for the week's sum (omitted for a single series). */
  totalLabel?: string;
  height?: number;
}

const MARGIN = { top: 12, right: 8, bottom: 26, left: 52 };

/** Stacked weekly bars, raw values (no smoothing). Each bar is the week ending on its date. */
export function WeeklyBars({ height = 240, ...props }: WeeklyBarsProps) {
  return (
    <div style={{ width: "100%", height }}>
      <ParentSize>{({ width }) => (width > 0 ? <WeeklyBarsSvg {...props} width={width} height={height} /> : null)}</ParentSize>
    </div>
  );
}

interface Hover { week: WeeklyBarsWeek; op: WeeklyBarsSeries; left: number; top: number }

export function WeeklyBarsSvg({ weeks, series, ariaLabel, formatDate, locale, weekLabel = (d) => d, totalLabel, width, height }: Omit<WeeklyBarsProps, "height"> & { width: number; height: number }) {
  const [hover, setHover] = useState<Hover | null>(null);
  const innerW = Math.max(0, width - MARGIN.left - MARGIN.right);
  const innerH = Math.max(0, height - MARGIN.top - MARGIN.bottom);
  const total = (w: WeeklyBarsWeek) => series.reduce((a, s) => a + (w.byOperator[s.id] ?? 0), 0);
  const { x, y } = useMemo(() => ({
    x: scaleBand({ domain: weeks.map((w) => w.end), range: [0, innerW], padding: 0.25 }),
    y: scaleLinear({ domain: [0, Math.max(1, ...weeks.map((w) => series.reduce((a, s) => a + (w.byOperator[s.id] ?? 0), 0)))], range: [innerH, 0], nice: true }),
  }), [weeks, series, innerW, innerH]);
  if (weeks.length === 0 || innerW <= 0 || innerH <= 0) return null;
  const fmt = (n: number) => Math.round(n).toLocaleString(locale);
  // Keep x labels from colliding: about one per 56 px.
  const every = Math.max(1, Math.ceil(weeks.length / Math.max(1, Math.floor(innerW / 56))));

  return (
    <div style={{ position: "relative", width, height }} onMouseLeave={() => setHover(null)}>
      <svg width={width} height={height} role="img" aria-label={ariaLabel}>
        <Group left={MARGIN.left} top={MARGIN.top}>
          {y.ticks(4).map((t) => (
            <line key={t} x1={0} x2={innerW} y1={y(t)} y2={y(t)} stroke="currentColor" strokeOpacity={0.08} strokeDasharray="2,3" />
          ))}
          {weeks.map((w) => {
            let base = 0;
            return series.map((s) => {
              const v = w.byOperator[s.id] ?? 0;
              if (v <= 0) return null;
              const top = y(base + v);
              const h = y(base) - top;
              base += v;
              const bx = x(w.end) ?? 0;
              const show = () => setHover({ week: w, op: s, left: MARGIN.left + bx + x.bandwidth() / 2, top: MARGIN.top + top });
              return (
                <rect
                  key={`${w.end}-${s.id}`}
                  data-week={w.end}
                  data-op={s.id}
                  x={bx}
                  y={top}
                  width={x.bandwidth()}
                  height={h}
                  fill={s.color}
                  opacity={hover && (hover.week !== w || hover.op !== s) ? 0.55 : 1}
                  onMouseMove={show}
                  onTouchStart={show}
                />
              );
            });
          })}
          <AxisBottom
            top={innerH}
            scale={x}
            tickValues={weeks.filter((_, i) => (weeks.length - 1 - i) % every === 0).map((w) => w.end)}
            tickFormat={(v) => formatDate(Number(v))}
            stroke="currentColor"
            strokeWidth={0.2}
            hideTicks
            tickLabelProps={() => ({ fill: "currentColor", fillOpacity: 0.6, fontSize: 10, textAnchor: "middle", dy: 4 })}
          />
          <AxisLeft
            scale={y}
            numTicks={4}
            tickFormat={(v) => fmt(Number(v))}
            hideAxisLine
            hideTicks
            tickLabelProps={() => ({ fill: "currentColor", fillOpacity: 0.6, fontSize: 10, textAnchor: "end", dx: -4, dy: 3 })}
          />
        </Group>
      </svg>
      {hover && (
        <div role="tooltip" style={{ ...tooltipStyles, position: "absolute", left: Math.min(hover.left, width - 150), top: Math.max(0, hover.top - 56) }}>
          <div style={{ fontSize: 11, opacity: 0.7, marginBottom: 2 }}>{weekLabel(formatDate(hover.week.end))}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span style={{ width: 8, height: 8, borderRadius: 999, background: hover.op.color, display: "inline-block" }} />
            <span style={{ flex: 1 }}>{hover.op.label}</span>
            <span style={{ fontWeight: 600 }}>{fmt(hover.week.byOperator[hover.op.id] ?? 0)}</span>
          </div>
          {series.length > 1 && (
            <div style={{ opacity: 0.7, marginTop: 2 }}>{totalLabel ?? "Total"}: {fmt(total(hover.week))}</div>
          )}
        </div>
      )}
    </div>
  );
}
