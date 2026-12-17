import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import panel5 from "./fixtures/payjoin/panel-5.json";
import panel7 from "./fixtures/payjoin/panel-7.json";
import panel9 from "./fixtures/payjoin/panel-9.json";

const cacheSpy = vi.hoisted(() => vi.fn());
vi.mock("../cache", () => ({ withObservatoryCache: (k: string, fn: () => Promise<unknown>, ttl: number) => { cacheSpy(k, ttl); return fn(); } }));
import { getPayjoinLatest, getPayjoinMetrics, headlineWeekEnd, parseLatestWeek, parseWeeklySeries, sessionCeiling, weekTotals } from "../payjoin-client";

const fetchMock = vi.fn();
beforeEach(() => vi.stubGlobal("fetch", fetchMock));
afterEach(() => { fetchMock.mockReset(); cacheSpy.mockReset(); vi.unstubAllGlobals(); });
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const byPanel = (url: string) => ({ 5: panel5, 7: panel7, 9: panel9 })[Number(/panels\/(\d+)\/query$/.exec(url)?.[1])];

const DEC_17 = Date.UTC(2026, 11, 17);
const OCT_08 = Date.UTC(2026, 9, 8);
const frame = (op: string, ts: number[], vs: (number | null)[]) => ({
  schema: { fields: [{ name: "Time", type: "time" }, { name: "Value", type: "number", labels: { operator_domain: op } }] },
  data: { values: [ts, vs] },
});
const resp = (frames: unknown[]) => ({ results: { A: { status: 200, frames } } });

describe("payjoin client: weekly series (panels 5 and 7)", () => {
  it("unions the ragged operator series into weeks sorted by sample date", () => {
    const weeks = parseWeeklySeries(panel7);
    expect(weeks[0]!.end).toBe(OCT_08);
    expect(weeks.at(-1)!.end).toBe(DEC_17);
    expect(weeks.map((w) => w.end)).toEqual([...weeks.map((w) => w.end)].sort((a, b) => a - b));
    // plan-b starts on 2026-11-05: absent before, present after
    expect(weeks[0]!.byOperator).not.toHaveProperty("pj.pow.plan-b.foundation");
    expect(weeks.at(-1)!.byOperator).toEqual({ "payjo.in": 6402, "payjoin.achow101.com": 0, "payjoin.lab.vinteum.org": 989, "pj.bobspacebkk.com": 99, "pj.pow.plan-b.foundation": 1035 });
    // The week to Dec 10 is the payjo.in spike, kept raw.
    expect(weeks.at(-2)!.byOperator["payjo.in"]).toBe(19739);
  });

  it("the last bar agrees with the latest-week table", () => {
    const last = weekTotals(parseWeeklySeries(panel7)).at(-1)!;
    expect(last.total).toBe(sessionCeiling(parseLatestWeek(panel9)).entries);
  });

  it("the headline week is panel 7's last date only when that bar matches panel 9", () => {
    const weeks = parseWeeklySeries(panel7);
    const latest = parseLatestWeek(panel9);
    expect(headlineWeekEnd(weeks, latest)).toBe(DEC_17);
    // A report that landed after the last sample: panel 9 is ahead, so no dates
    expect(headlineWeekEnd(weeks.slice(0, -1), latest)).toBeNull();
    expect(headlineWeekEnd(null, latest)).toBeNull();
    expect(headlineWeekEnd(weeks, null)).toBeNull();
  });

  it("weekTotals sums every operator per week", () => {
    const totals = weekTotals(parseWeeklySeries(panel5));
    expect(totals.at(-1)).toEqual({ end: DEC_17, total: 1559130 + 313955 + 17558 + 534825 + 18592 });
  });

  it("is tolerant: empty frames, missing labels, null and non-numeric values", () => {
    expect(parseWeeklySeries(resp([]))).toEqual([]);
    expect(parseWeeklySeries({ results: { A: { status: 200 } } })).toEqual([]);
    const weeks = parseWeeklySeries(resp([
      frame("a.example", [1, 2], [5, null]),
      frame("b.example", [2, 3, 4], [1, 2]),
      { schema: { fields: [] }, data: { values: [] } },
      { schema: { fields: [{}, { labels: {} }] }, data: { values: [[1], [9]] } },
    ]));
    expect(weeks).toEqual([
      { end: 1, byOperator: { "a.example": 5 } },
      { end: 2, byOperator: { "b.example": 1 } },
      { end: 3, byOperator: { "b.example": 2 } },
    ]);
  });

  it("throws on an unparsable response or a query error", () => {
    for (const bad of [null, "x", {}, { results: {} }, { results: { A: { error: "boom", frames: [] } } }, { results: { A: { frames: "x" } } }]) {
      expect(() => parseWeeklySeries(bad), JSON.stringify(bad)).toThrow();
    }
  });
});

describe("payjoin client: latest week (panel 9)", () => {
  it("one row per operator with the four metrics, largest mailbox first", () => {
    const rows = parseLatestWeek(panel9);
    expect(rows[0]).toEqual({ operator: "payjo.in", mailbox: 6402, completed: 1559130, started: 1623617, sheds: 0 });
    expect(rows.map((r) => r.operator)).toEqual(["payjo.in", "pj.pow.plan-b.foundation", "payjoin.lab.vinteum.org", "pj.bobspacebkk.com", "payjoin.achow101.com"]);
    expect(rows.at(-1)).toEqual({ operator: "payjoin.achow101.com", mailbox: 0, completed: 313955, started: 325627, sheds: 0 });
  });

  it("the ceiling is half the mailbox entries, rounded down", () => {
    expect(sessionCeiling(parseLatestWeek(panel9))).toEqual({ entries: 8525, ceiling: 4262 });
    expect(sessionCeiling([])).toEqual({ entries: 0, ceiling: 0 });
  });

  it("missing metrics count 0 and unknown metrics are ignored", () => {
    const f = (name: string, op: string, v: number) => ({
      schema: { fields: [{ name: "Time" }, { name, labels: { __name__: name, operator_domain: op } }] },
      data: { values: [[1], [v]] },
    });
    expect(parseLatestWeek(resp([f("db_entries_weekly", "x.example", 3), f("other_metric", "x.example", 99)]))).toEqual([
      { operator: "x.example", mailbox: 3, completed: 0, started: 0, sheds: 0 },
    ]);
    expect(parseLatestWeek(resp([]))).toEqual([]);
  });

  it("sums duplicate series of one operator (two instances) instead of keeping the last", () => {
    const f = (name: string, v: number, instance: string) => ({
      schema: { fields: [{ name: "Time" }, { name, labels: { __name__: name, operator_domain: "x.example", instance } }] },
      data: { values: [[1], [v]] },
    });
    expect(parseLatestWeek(resp([f("db_entries_weekly", 3, "a"), f("db_entries_weekly", 4, "b")]))[0]!.mailbox).toBe(7);
    expect(parseWeeklySeries(resp([frame("x.example", [1, 2], [3, 1]), frame("x.example", [1], [4])]))).toEqual([
      { end: 1, byOperator: { "x.example": 7 } },
      { end: 2, byOperator: { "x.example": 1 } },
    ]);
  });
});

describe("payjoin client: fetching", () => {
  it("posts each panel's fixed body to the worker and caches the normalized result for an hour", async () => {
    fetchMock.mockImplementation(async (url: string) => json(byPanel(url)));
    const m = await getPayjoinMetrics({ isUmbrel: false });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [url, init] of fetchMock.mock.calls as [string, RequestInit][]) {
      expect(url).toMatch(/^https:\/\/coinjoin-stats\.copexit\.workers\.dev\/svc\/payjoin-metrics\/api\/public\/dashboards\/[0-9a-f]{32}\/panels\/[579]\/query$/);
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({ intervalMs: 604800000, maxDataPoints: 200, timeRange: { from: "now-1y", to: "now" } });
    }
    expect(m.weeks?.length).toBe(11);
    expect(m.completed?.length).toBe(11);
    expect(m.latest?.length).toBe(5);
    expect(cacheSpy.mock.calls.map(([k]) => k).sort()).toEqual(["payjoin:panel:5", "payjoin:panel:7", "payjoin:panel:9"]);
    for (const [, ttl] of cacheSpy.mock.calls) expect(ttl).toBe(3_600_000);
  });

  it("uses the sidecar on Umbrel; getPayjoinLatest asks only panel 9", async () => {
    fetchMock.mockImplementation(async (url: string) => json(byPanel(url)));
    const rows = await getPayjoinLatest({ isUmbrel: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toMatch(/^\/tor-proxy\/svc\/payjoin-metrics\/.*\/panels\/9\/query$/);
    expect(rows.length).toBe(5);
  });

  it("one failing panel degrades only its own part; all failing rejects", async () => {
    fetchMock.mockImplementation(async (url: string) => (url.endsWith("/panels/5/query") ? new Response("{}", { status: 502 }) : json(byPanel(url))));
    const m = await getPayjoinMetrics({ isUmbrel: false });
    expect(m.completed).toBeNull();
    expect(m.weeks?.length).toBe(11);
    expect(m.latest?.length).toBe(5);
    fetchMock.mockImplementation(async (url: string) => (url.endsWith("/panels/9/query") ? json({ results: { A: { error: "timeout" } } }) : json(byPanel(url))));
    expect((await getPayjoinMetrics({ isUmbrel: false })).latest).toBeNull();
    fetchMock.mockResolvedValue(new Response("{}", { status: 502 }));
    await expect(getPayjoinMetrics({ isUmbrel: false })).rejects.toThrow();
  });

  it("rejects on an upstream error or an unparsable answer", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 502 }));
    await expect(getPayjoinLatest({ isUmbrel: false })).rejects.toThrow();
    fetchMock.mockResolvedValue(json({ message: "dashboard not found" }));
    await expect(getPayjoinLatest({ isUmbrel: false })).rejects.toThrow();
  });
});
