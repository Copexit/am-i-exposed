// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, act, waitFor } from "@testing-library/react";
import type { WalletAuditResult } from "@/lib/analysis/wallet-audit";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, name: string) => (name in o ? String(o[name]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }) };
});
vi.mock("@/context/NetworkContext", () => ({
  useNetwork: () => ({ network: "mainnet", config: { mempoolBaseUrl: "https://mempool.space/api" }, apiReady: true }),
}));
// The wallet graph: counts its renders (the real one re-lays out hundreds of SVG nodes).
const graphRenders = vi.fn();
vi.mock("@/components/wallet/WalletGraphExplorerPanel", () => ({ WalletGraphExplorerPanel: () => { graphRenders(); return null; } }));
vi.mock("@/components/wallet/WalletLabelsPanel", () => ({ WalletLabelsPanel: () => null }));

import { WalletWorkspace } from "../WalletWorkspace";
import { testerHistory } from "@/lib/analysis/__tests__/fixtures/wallet-history";

const { h, addresses } = testerHistory();
const infos = h.infos(addresses);
const result = { totalTxs: 12, activeAddresses: 0 } as WalletAuditResult;
const onScan = () => {};
const onLabels = () => {};

beforeEach(() => { Element.prototype.scrollIntoView = vi.fn(); graphRenders.mockReset(); });
afterEach(cleanup);

describe("WalletWorkspace", () => {
  it("typing in the advisor and pressing Suggest do not re-render the wallet graph (11-coin tester wallet)", async () => {
    render(<WalletWorkspace result={result} addressInfos={infos} utxoTraces={null} onScan={onScan} addressesOpen={false} onAddressesOpenChange={() => {}} xpub="xpubTEST" labelRecords={[]} onLabelsChange={onLabels} />);
    await act(async () => {}); // the lazy graph panel loads
    const before = graphRenders.mock.calls.length;
    expect(before).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: /Coin Selection Advisor/ }));
    fireEvent.change(screen.getByLabelText("Recipient address (optional)"), { target: { value: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4" } });
    fireEvent.change(screen.getByLabelText("Amount (sats)"), { target: { value: "600000" } });
    const t0 = performance.now();
    fireEvent.click(screen.getByRole("button", { name: "Suggest selection" }));
    const ms = performance.now() - t0;
    expect(screen.getAllByTestId(/^coin-plan-/).length).toBeGreaterThan(0);
    expect(graphRenders.mock.calls.length).toBe(before);
    // jsdom renders far slower than a browser; this only catches a blocking regression (an ANR is 5 s).
    expect(ms).toBeLessThan(4_000);
  }, 20_000);

  it("Send opens the Coin Selection Advisor panel", async () => {
    const props = { result, addressInfos: infos, utxoTraces: null, onScan, addressesOpen: false, onAddressesOpenChange: () => {}, xpub: "xpubTEST", labelRecords: [], onLabelsChange: onLabels };
    const { rerender } = render(<WalletWorkspace {...props} />);
    expect(screen.queryByLabelText("Amount (sats)")).toBeNull();
    rerender(<WalletWorkspace {...props} open={{ panel: "advisor", seq: 1 }} />);
    expect(screen.getByLabelText("Amount (sats)")).toBeTruthy();
    expect(screen.getByText("Paste a payment link; BIP77 links pay by Payjoin")).toBeTruthy();
    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalled());
  });

  it("Labels opens the labels panel", () => {
    const props = { result, addressInfos: infos, utxoTraces: null, onScan, addressesOpen: false, onAddressesOpenChange: () => {}, xpub: "xpubTEST", labelRecords: [], onLabelsChange: onLabels };
    const { rerender } = render(<WalletWorkspace {...props} />);
    const toggle = () => screen.getByRole("button", { name: /Labels \(BIP329\)/ });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    rerender(<WalletWorkspace {...props} open={{ panel: "labels", seq: 1 }} />);
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    // Closed by hand, a second press opens it again
    fireEvent.click(toggle());
    rerender(<WalletWorkspace {...props} open={{ panel: "labels", seq: 2 }} />);
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
  });
});
