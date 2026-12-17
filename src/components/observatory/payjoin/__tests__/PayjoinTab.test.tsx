// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import panel5 from "@/lib/observatory/__tests__/fixtures/payjoin/panel-5.json";
import panel7 from "@/lib/observatory/__tests__/fixtures/payjoin/panel-7.json";
import panel9 from "@/lib/observatory/__tests__/fixtures/payjoin/panel-9.json";
import { parseLatestWeek, parseWeeklySeries, weekTotals, type PayjoinMetrics } from "@/lib/observatory/payjoin-client";
import type { Polled } from "@/hooks/usePolled";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      ((opts?.defaultValue as string) ?? key).replace(/\{\{(\w+)\}\}/g, (m, k: string) => (opts && k in opts ? String(opts[k]) : m)),
    i18n: { language: "en" },
  }),
}));
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

const metrics: PayjoinMetrics = { weeks: parseWeeklySeries(panel7), completed: weekTotals(parseWeeklySeries(panel5)), latest: parseLatestWeek(panel9) };
const hook = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("@/hooks/usePayjoinMetrics", () => ({ usePayjoinMetrics: () => hook.value }));
const refresh = vi.fn();
const polled = (data: PayjoinMetrics | null, error: Error | null = null, loading = false): Polled<PayjoinMetrics> =>
  ({ data, error, loading, updatedAt: data ? 1 : null, refresh });

import { PayjoinTab } from "../PayjoinTab";

beforeEach(() => { hook.value = polled(metrics); });

describe("PayjoinTab", () => {
  it("headline: a ceiling of half the latest mailbox entries, the raw count beside it, the week as a date range", () => {
    render(<PayjoinTab />);
    const h = screen.getByTestId("payjoin-headline");
    expect(h.textContent).toContain("At most about 4,262 Payjoin v2 sessions got a reply last week, across all networks");
    expect(h.textContent).toContain("8,525 mailbox entries");
    expect(h.textContent).toContain("Counted from reporting relay traffic, not on-chain Payjoins.");
    expect(h.textContent).toContain("Dec 10, 2026 to Dec 17, 2026");
    expect(h.textContent).not.toMatch(/%/);
  });

  it("labels the headline 'Latest weekly report' without dates when panel 7's last bar does not match panel 9", () => {
    hook.value = polled({ ...metrics, weeks: metrics.weeks!.slice(0, -1) });
    render(<PayjoinTab />);
    const h = screen.getByTestId("payjoin-headline");
    expect(h.textContent).toContain("Latest weekly report");
    expect(h.textContent).not.toMatch(/Dec \d+, 2026/);
    expect(h.textContent).toContain("4,262");
  });

  it("caveats are always shown, also when the data is unavailable", () => {
    render(<PayjoinTab />);
    const box = screen.getByTestId("payjoin-caveats");
    expect(within(box).getByRole("heading").textContent).toBe("What these numbers mean");
    expect(box.textContent).toMatch(/voluntarily/);
    expect(box.textContent).toMatch(/upper bound/);
    expect(box.textContent).toMatch(/Payjoin v1 is not counted/);
    hook.value = polled(null, new Error("down"));
    render(<PayjoinTab />);
    expect(screen.getAllByTestId("payjoin-caveats").length).toBe(2);
  });

  it("operators table for the latest week, domains as plain text, with the operator list link", () => {
    render(<PayjoinTab />);
    const table = screen.getByRole("table", { name: /Latest week by operator/ });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.length).toBe(5);
    expect(rows[0]!.textContent).toContain("payjo.in");
    expect(rows[0]!.textContent).toContain("6,402");
    expect(rows[0]!.textContent).toContain("1,559,130");
    expect(within(table).queryByRole("link")).toBeNull();
    expect(screen.getByRole("link", { name: /payjoin\.org\/mailroom/ }).getAttribute("href")).toBe("https://payjoin.org/mailroom");
  });

  it("states that Payjoins are never detected on chain", () => {
    render(<PayjoinTab />);
    expect(screen.getByText(/never tries to detect them on chain/)).toBeTruthy();
  });

  it("an upstream failure shows the unavailable line with the dashboard link", () => {
    hook.value = polled(null, new Error("down"));
    render(<PayjoinTab />);
    expect(screen.getByText("Payjoin data is unavailable right now.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Payjoin dashboard/ }).getAttribute("href")).toMatch(/^https:\/\/payjoin\.grafana\.net\/public-dashboards\/[0-9a-f]{32}$/);
    expect(screen.queryByTestId("payjoin-headline")).toBeNull();
  });

  it("a failing panel hides only its own part: no requests chart without panel 5, no bars without panel 7", () => {
    hook.value = polled({ ...metrics, completed: null });
    const { unmount } = render(<PayjoinTab />);
    expect(screen.getByTestId("payjoin-headline")).toBeTruthy();
    expect(document.querySelector("#payjoin-requests")).toBeNull();
    expect(screen.getByRole("table", { name: /Latest week by operator/ })).toBeTruthy();
    unmount();
    hook.value = polled({ ...metrics, weeks: null });
    render(<PayjoinTab />);
    expect(screen.getByTestId("payjoin-headline")).toBeTruthy();
    expect(within(document.querySelector("#payjoin-weekly")!).getByText("Payjoin data is unavailable right now.")).toBeTruthy();
  });

  it("without panel 9 the headline and table give way to the unavailable line; the bars stay", () => {
    hook.value = polled({ ...metrics, latest: null });
    render(<PayjoinTab />);
    expect(screen.queryByTestId("payjoin-headline")).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText("Payjoin data is unavailable right now.")).toBeTruthy();
    expect(document.querySelector("#payjoin-weekly")).toBeTruthy();
  });

  it("an empty latest report says so instead of claiming 0 sessions", () => {
    hook.value = polled({ ...metrics, latest: [] });
    render(<PayjoinTab />);
    expect(screen.getByTestId("payjoin-no-report").textContent).toBe("No mailroom has a weekly report right now.");
    expect(screen.queryByTestId("payjoin-headline")).toBeNull();
  });

  it("the unavailable state has a retry button", () => {
    hook.value = polled(null, new Error("down"));
    refresh.mockClear();
    render(<PayjoinTab />);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("reports when its data was fetched", () => {
    const onUpdated = vi.fn();
    render(<PayjoinTab onUpdated={onUpdated} />);
    expect(onUpdated).toHaveBeenCalledWith(1);
  });
});
