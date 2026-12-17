/**
 * Payjoin Dev Kit public dashboard (payjoin.grafana.net): weekly aggregate
 * counts that the mailroom operators report voluntarily. Panels: 5 requests
 * completed by operator, 7 mailbox entries by operator, 9 latest week table.
 * Each bar is labelled with its sample date: the week ENDING that date.
 */

import { serviceFixedPost } from "@/lib/services/client";
import { getService } from "@/lib/services/registry";
import { withObservatoryCache } from "./cache";

export interface PayjoinWeek { end: number; byOperator: Record<string, number> }
export interface PayjoinWeekTotal { end: number; total: number }
export interface PayjoinOperatorWeek { operator: string; mailbox: number; completed: number; started: number; sheds: number }
/** Each panel is null when it failed: a failing panel only hides its own part of the tab. */
export interface PayjoinMetrics { weeks: PayjoinWeek[] | null; completed: PayjoinWeekTotal[] | null; latest: PayjoinOperatorWeek[] | null }

interface Opts { isUmbrel: boolean; signal?: AbortSignal }
interface Frame { schema?: { fields?: { name?: string; labels?: Record<string, string> }[] }; data?: { values?: unknown[][] } }

const SERVICE = "payjoin-metrics";
const TTL_MS = 3_600_000;
export const WEEK_MS = 7 * 86_400_000;

const METRIC: Record<string, keyof Omit<PayjoinOperatorWeek, "operator">> = {
  db_entries_weekly: "mailbox",
  http_requests_weekly: "completed",
  http_requests_started_weekly: "started",
  bootstrap_tunnel_sheds_weekly: "sheds",
};

/** Query result frames; throws when the answer is not a Grafana query result or carries a query error. */
function framesOf(raw: unknown): Frame[] {
  const a = (raw as { results?: { A?: { error?: unknown; frames?: unknown } } } | null)?.results?.A;
  if (!a || typeof a !== "object" || a.error) throw new Error("Unparsable Payjoin metrics response");
  if (a.frames === undefined || a.frames === null) return [];
  if (!Array.isArray(a.frames)) throw new Error("Unparsable Payjoin metrics response");
  return a.frames as Frame[];
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** One point per frame value: [operator, metric field name, time, value]. Frames without an operator are skipped. */
function points(raw: unknown): { op: string; metric: string; t: number; v: number }[] {
  return framesOf(raw).flatMap((f) => {
    const field = f.schema?.fields?.[1];
    const op = field?.labels?.operator_domain;
    const [ts, vs] = f.data?.values ?? [];
    if (!op || !Array.isArray(ts) || !Array.isArray(vs)) return [];
    const metric = field.labels?.__name__ ?? field.name ?? "";
    return ts.flatMap((t, i) => {
      const time = num(t);
      const v = num(vs[i]);
      return time === null || v === null ? [] : [{ op, metric, t: time, v }];
    });
  });
}

/** Ragged per-operator series to weeks: the union of sample dates; an operator without a point that week is absent; duplicate series are summed. */
export function parseWeeklySeries(raw: unknown): PayjoinWeek[] {
  const byEnd = new Map<number, Record<string, number>>();
  for (const { op, t, v } of points(raw)) {
    const week = byEnd.get(t) ?? {};
    week[op] = (week[op] ?? 0) + v;
    byEnd.set(t, week);
  }
  return [...byEnd].sort(([a], [b]) => a - b).map(([end, byOperator]) => ({ end, byOperator }));
}

export const weekTotals = (weeks: PayjoinWeek[]): PayjoinWeekTotal[] =>
  weeks.map((w) => ({ end: w.end, total: Object.values(w.byOperator).reduce((a, b) => a + b, 0) }));

/** Latest weekly report per operator, largest mailbox first. Missing metrics count 0; duplicate series (several instances) are summed. */
export function parseLatestWeek(raw: unknown): PayjoinOperatorWeek[] {
  const rows = new Map<string, PayjoinOperatorWeek>();
  for (const { op, metric, v } of points(raw)) {
    const key = METRIC[metric];
    if (!key) continue;
    const row = rows.get(op) ?? { operator: op, mailbox: 0, completed: 0, started: 0, sheds: 0 };
    row[key] += v;
    rows.set(op, row);
  }
  return [...rows.values()].sort((a, b) => b.mailbox - a.mailbox || a.operator.localeCompare(b.operator));
}

/** A negotiation normally stores two mailbox entries, so half of them is an upper bound on sessions that got a reply. */
export function sessionCeiling(rows: PayjoinOperatorWeek[]): { entries: number; ceiling: number } {
  const entries = rows.reduce((a, r) => a + r.mailbox, 0);
  return { entries, ceiling: Math.floor(entries / 2) };
}

/**
 * The end date of the week the headline (panel 9) describes. Panel 9 carries no week, only the query
 * time, so the last bar of panel 7 names it, but only when that bar's total equals panel 9's: an
 * operator report that landed after the last sample would otherwise sit under the previous week's dates.
 * Null: label it "latest weekly report" without dates.
 */
export function headlineWeekEnd(weeks: PayjoinWeek[] | null, latest: PayjoinOperatorWeek[] | null): number | null {
  const last = weeks?.at(-1);
  if (!last || !latest) return null;
  return weekTotals([last])[0]!.total === sessionCeiling(latest).entries ? last.end : null;
}

/** The registry path of a panel: the token lives in the registry only, so a rotated token is one edit there. */
function panelPath(id: number): string {
  const route = getService(SERVICE)?.routes.find((r) => r.path.endsWith(`/panels/${id}/query`));
  if (!route) throw new Error(`Payjoin panel ${id} is not in the registry`);
  return route.path;
}

const panel = <T>(id: number, parse: (raw: unknown) => T, opts: Opts): Promise<T> =>
  withObservatoryCache(`payjoin:panel:${id}`, async () => parse(await serviceFixedPost<unknown>(SERVICE, panelPath(id), opts)), TTL_MS);

export const getPayjoinLatest = (opts: Opts): Promise<PayjoinOperatorWeek[]> => panel(9, parseLatestWeek, opts);

/** All three panels; rejects only when every one failed. */
export async function getPayjoinMetrics(opts: Opts): Promise<PayjoinMetrics> {
  const results = await Promise.allSettled([
    panel(7, parseWeeklySeries, opts),
    panel(5, (raw) => weekTotals(parseWeeklySeries(raw)), opts),
    getPayjoinLatest(opts),
  ] as const);
  if (results.every((r) => r.status === "rejected")) throw (results[0] as PromiseRejectedResult).reason;
  const [weeks, completed, latest] = results.map((r) => (r.status === "fulfilled" ? r.value : null)) as [PayjoinWeek[] | null, PayjoinWeekTotal[] | null, PayjoinOperatorWeek[] | null];
  return { weeks, completed, latest };
}

/** The public dashboard page, from the registry token. */
export const PAYJOIN_DASHBOARD_URL = (() => {
  const s = getService(SERVICE);
  const token = /\/dashboards\/([^/]+)\//.exec(s?.routes[0]?.path ?? "")?.[1] ?? "";
  return `${s?.base ?? "https://payjoin.grafana.net"}/public-dashboards/${token}`;
})();
