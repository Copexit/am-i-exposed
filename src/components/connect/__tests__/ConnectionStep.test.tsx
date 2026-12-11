// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";
import type { TorStatus } from "@/hooks/useTorDetection";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, n: string) => (n in o ? String(o[n]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }), initReactI18next: { type: "3rdParty", init: () => {} } };
});

const net: { isUmbrel: boolean; customApiUrl: string | null; torStatus: TorStatus } = { isUmbrel: false, customApiUrl: null, torStatus: "clearnet" };
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => net }));
vi.mock("@/components/settings/NetworkSettings", () => ({ NetworkSettings: () => <div data-testid="network-settings" /> }));

import { ConnectionStep } from "../ConnectionStep";

const SEES = "mempool.space sees this IP with every address of this wallet.";

beforeAll(() => { MotionGlobalConfig.skipAnimations = true; });
beforeEach(() => Object.assign(net, { isUmbrel: false, customApiUrl: null, torStatus: "clearnet" }));
afterEach(cleanup);

describe("ConnectionStep", () => {
  it("hosted + mempool.space shows Exposed, the sentence and three buttons", () => {
    const onContinue = vi.fn();
    render(<ConnectionStep onContinue={onContinue} />);
    expect(screen.getByText("Exposed")).toBeTruthy();
    expect(screen.getByText(SEES)).toBeTruthy();
    expect(screen.getByTestId("route-line")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Use my node" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Get the app" }).getAttribute("href")).toMatch(/^\/install\/?$/);
    fireEvent.click(screen.getByRole("button", { name: "Continue anyway" }));
    expect(onContinue).toHaveBeenCalledTimes(1);
    // Who sees what: mempool.space gets the IP and the linked addresses, the page comes from am-i.exposed
    const cells = within(screen.getByRole("table")).getAllByRole("cell").map((c) => c.textContent);
    expect(cells).toEqual(["mempool.space", "mempool.space", "am-i.exposed, every visit"]);
  });

  it("Continue anyway is a text button with no severity-critical or severity-high classes", () => {
    render(<ConnectionStep onContinue={() => {}} />);
    const btn = screen.getByRole("button", { name: "Continue anyway" });
    expect(btn.className).toMatch(/text-muted/);
    expect(btn.className).toMatch(/hover:underline/);
    expect(btn.className).not.toMatch(/severity-(critical|high)|bg-bitcoin/);
  });

  it("checking shows the neutral chip, no sentence, Continue disabled, and never the Exposed label", () => {
    net.torStatus = "checking";
    const onContinue = vi.fn();
    render(<ConnectionStep onContinue={onContinue} />);
    expect(screen.getByText("Checking connection...").className).toMatch(/text-muted/);
    expect(screen.queryByText("Exposed")).toBeNull();
    expect(screen.queryByText(SEES)).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    const btn = screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(onContinue).not.toHaveBeenCalled();
  });

  it("unknown Tor status grades as clearnet", () => {
    net.torStatus = "unknown";
    render(<ConnectionStep onContinue={() => {}} />);
    expect(screen.getByText("Exposed")).toBeTruthy();
  });

  it("a public custom URL is named in the sentence and the table", () => {
    // Tor detection reports clearnet when skipped for a custom URL
    Object.assign(net, { customApiUrl: "https://mempool.example.org/api", torStatus: "clearnet" });
    render(<ConnectionStep onContinue={() => {}} />);
    expect(screen.getByText("mempool.example.org sees this IP with every address of this wallet.")).toBeTruthy();
    expect(screen.queryByText(/mempool\.space/)).toBeNull();
    expect(within(screen.getByRole("table")).getAllByText("mempool.example.org")).toHaveLength(2);
  });

  it("Tor shows Partly private with the Tor sentence and a Continue text button", () => {
    net.torStatus = "tor";
    render(<ConnectionStep onContinue={() => {}} />);
    expect(screen.getByText("Partly private")).toBeTruthy();
    expect(screen.getByText("Tor hides the IP, not the lookups: mempool.space can still link these addresses as one wallet.")).toBeTruthy();
    expect(screen.getByText("hidden by Tor")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Use my node" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue" }).className).not.toMatch(/bg-bitcoin/);
  });

  it("hosted + own node names the server and shows the low note", () => {
    net.customApiUrl = "http://192.168.1.5:3006/api";
    render(<ConnectionStep onContinue={() => {}} />);
    // A named server cannot be checked as the user's own: never the plain green "Private"
    expect(screen.queryByText("Private")).toBeNull();
    expect(screen.getByText("Private only if you run this server").className).toMatch(/text-severity-low/);
    expect(screen.getByText("Lookups go only to the server at 192.168.1.5.")).toBeTruthy();
    expect(screen.queryByText("Lookups go only to your node.")).toBeNull();
    expect(screen.getByText("The page itself still loads from am-i.exposed on every visit.").className).toMatch(/text-severity-low/);
    expect(screen.getByText("the server at 192.168.1.5")).toBeTruthy();
    expect(screen.getByText("only the server at 192.168.1.5")).toBeTruthy();
    expect(screen.getByText("am-i.exposed, every visit").className).toMatch(/text-severity-low/);
  });

  it("self-hosted shows Private and an orange Continue", () => {
    net.isUmbrel = true;
    const onContinue = vi.fn();
    render(<ConnectionStep onContinue={onContinue} />);
    expect(screen.getByText("Private")).toBeTruthy();
    expect(screen.getByText("Lookups and the app stay on your node.")).toBeTruthy();
    // No host to name: the node serving this page
    expect(within(screen.getByRole("table")).getAllByRole("cell").map((c) => c.textContent)).toEqual(["your node", "your node only", "your node"]);
    const btn = screen.getByRole("button", { name: "Continue" });
    expect(btn.className).toMatch(/bg-bitcoin/);
    expect(screen.queryByRole("button", { name: "Use my node" })).toBeNull();
    fireEvent.click(btn);
    expect(onContinue).toHaveBeenCalledTimes(1);
  });

  it("Use my node expands NetworkSettings in place", () => {
    render(<ConnectionStep onContinue={() => {}} />);
    expect(screen.queryByTestId("network-settings")).toBeNull();
    const btn = screen.getByRole("button", { name: "Use my node" });
    fireEvent.click(btn);
    expect(screen.getByTestId("network-settings")).toBeTruthy();
    expect(btn.getAttribute("aria-expanded")).toBe("true");
  });

  it("readOnly hides Continue", () => {
    render(<ConnectionStep readOnly />);
    expect(screen.queryByRole("button", { name: /^Continue/ })).toBeNull();
    expect(screen.getByText("Exposed")).toBeTruthy();
  });
});
