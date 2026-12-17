// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import statusEnv from "@/lib/observatory/__tests__/fixtures/wabisator/coordinators-status.json";
import summaryFixture from "@/lib/observatory/__tests__/fixtures/whirlpool-summary.json";
import panel9 from "@/lib/observatory/__tests__/fixtures/payjoin/panel-9.json";
import { parseLatestWeek } from "@/lib/observatory/payjoin-client";

vi.mock("next/navigation", () => ({ usePathname: () => window.location.pathname }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      ((opts?.defaultValue as string) ?? key).replace(/\{\{(\w+)\}\}/g, (m, k: string) => (opts && k in opts ? String(opts[k]) : m)),
    i18n: { language: "en" },
  }),
}));
const net = vi.hoisted(() => ({ network: "mainnet", isUmbrel: false, routeReady: true }));
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => net }));
vi.mock("@/components/PageShell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));

const clients = vi.hoisted(() => ({ status: vi.fn(), summary: vi.fn(), payjoin: vi.fn() }));
vi.mock("@/lib/observatory/wabisator-client", async (orig) => ({ ...(await orig<object>()), getCoordinatorsStatus: clients.status }));
vi.mock("@/lib/observatory/whirlpool-client", async (orig) => ({ ...(await orig<object>()), getWhirlpoolSummary: clients.summary }));
vi.mock("@/lib/observatory/payjoin-client", async (orig) => ({ ...(await orig<object>()), getPayjoinLatest: clients.payjoin }));

import ObservatoryHub from "@/app/observatory/page";

const fetchSpy = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/observatory/");
  Object.assign(net, { network: "mainnet" });
  clients.status.mockResolvedValue(statusEnv.result);
  clients.summary.mockResolvedValue(summaryFixture);
  clients.payjoin.mockResolvedValue(parseLatestWeek(panel9));
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => { vi.unstubAllGlobals(); fetchSpy.mockReset(); });

const card = (id: string) => screen.getByTestId(`overview-${id}`);

describe("Observatory overview hub", () => {
  it("is its own page: Privacy Observatory, Overview selected, one card per tab linking into it", async () => {
    render(<ObservatoryHub />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Privacy Observatory");
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
    for (const id of ["wabisabi", "whirlpool", "payjoin", "p2p"]) {
      expect(within(card(id)).getByRole("link").getAttribute("href")).toMatch(new RegExp(`^/observatory/${id}/?$`));
    }
    await waitFor(() => expect(within(card("payjoin")).getByTestId("overview-number").textContent).toBe("4,262"));
    expect(within(card("wabisabi")).getByTestId("overview-number").textContent).toBe("5");
    expect(card("wabisabi").textContent).toContain("862.75 BTC");
    expect(within(card("whirlpool")).getByTestId("overview-number").textContent).toBe("76.40 BTC");
    // P2P: venues and sources only, no live number and no request
    expect(within(card("p2p")).queryByTestId("overview-number")).toBeNull();
    expect(card("p2p").textContent).toContain("RoboSats");
    expect(fetchSpy).not.toHaveBeenCalled();
    // Each source is asked once (no polling)
    expect(clients.status).toHaveBeenCalledTimes(1);
    expect(clients.summary).toHaveBeenCalledTimes(1);
    expect(clients.payjoin).toHaveBeenCalledTimes(1);
  });

  it("a failing source keeps its card and link, with an unavailable line", async () => {
    clients.payjoin.mockRejectedValue(new Error("down"));
    render(<ObservatoryHub />);
    await waitFor(() => expect(card("payjoin").textContent).toContain("unavailable"));
    expect(within(card("payjoin")).queryByTestId("overview-number")).toBeNull();
    expect(within(card("payjoin")).getByRole("link").getAttribute("href")).toMatch(/^\/observatory\/payjoin\/?$/);
    await waitFor(() => expect(within(card("whirlpool")).getByTestId("overview-number").textContent).toBe("76.40 BTC"));
  });

  it("an unavailable card retries its source on demand", async () => {
    clients.payjoin.mockRejectedValueOnce(new Error("down"));
    render(<ObservatoryHub />);
    const retry = await within(card("payjoin")).findByRole("button", { name: "Try again" });
    fireEvent.click(retry);
    await waitFor(() => expect(within(card("payjoin")).getByTestId("overview-number").textContent).toBe("4,262"));
    expect(clients.payjoin).toHaveBeenCalledTimes(2);
  });

  it("an empty Payjoin report shows no number rather than 0", async () => {
    clients.payjoin.mockResolvedValue([]);
    render(<ObservatoryHub />);
    await waitFor(() => expect(card("payjoin").textContent).toContain("unavailable"));
    expect(within(card("payjoin")).queryByTestId("overview-number")).toBeNull();
  });

  it("off mainnet the hub shows the mainnet-only notice and fetches nothing", () => {
    Object.assign(net, { network: "testnet4" });
    render(<ObservatoryHub />);
    expect(screen.getByText(/mainnet only/i)).toBeTruthy();
    expect(clients.status).not.toHaveBeenCalled();
  });
});
