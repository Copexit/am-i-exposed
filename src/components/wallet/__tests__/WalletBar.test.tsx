// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, within, waitFor } from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";

vi.mock("react-i18next", async () => {
  const en = (await import("../../../../public/locales/en/common.json")).default as Record<string, string>;
  const t = (k: string, o: Record<string, unknown> = {}) =>
    (en[k] ?? (typeof o.defaultValue === "string" ? o.defaultValue : k)).replace(/\{\{(\w+)\}\}/g, (raw, n: string) => (n in o ? String(o[n]) : raw));
  return { useTranslation: () => ({ t, i18n: { language: "en" } }), initReactI18next: { type: "3rdParty", init: () => {} } };
});
vi.mock("@/context/NetworkContext", () => ({ useNetwork: () => ({ network: "mainnet", isUmbrel: false, customApiUrl: null, torStatus: "clearnet" }) }));
vi.mock("@/components/settings/NetworkSettings", () => ({ NetworkSettings: () => null }));

import { WalletBar } from "../WalletBar";

const base = {
  name: null, scriptType: "p2wpkh", locked: false, balance: 1_250_000, grade: "B" as const,
  saved: null, saveError: null, bookmark: null, onSend: () => {}, onCoins: () => {}, onLabels: () => {},
};

beforeAll(() => {
  MotionGlobalConfig.skipAnimations = true;
  // jsdom has no matchMedia: report a wide screen (centered dialog)
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
});
beforeEach(() => { Element.prototype.scrollIntoView = vi.fn(); });
afterEach(cleanup);

describe("WalletBar", () => {
  it("renders for a pasted wallet with Wallet + script type, balance and grade", () => {
    render(<WalletBar {...base} />);
    const bar = screen.getByTestId("wallet-bar");
    expect(bar.textContent).toContain("Wallet");
    expect(bar.textContent).toContain("p2wpkh");
    expect(screen.getByText("1,250,000 sats")).toBeTruthy();
    const verdict = document.createElement("section");
    verdict.id = "wallet-verdict";
    document.body.appendChild(verdict);
    fireEvent.click(screen.getByRole("button", { name: /Grade B/ }));
    expect(verdict.scrollIntoView).toHaveBeenCalled();
    verdict.remove();
  });

  it("renders a bookmark name for a connected wallet", () => {
    render(<WalletBar {...base} name="My Coldcard" />);
    expect(screen.getByText("My Coldcard")).toBeTruthy();
    expect(screen.getByTestId("wallet-bar").textContent).not.toContain("p2wpkh");
  });

  it("a locked wallet shows the lock glyph and nothing about the wallet", () => {
    render(<WalletBar {...base} scriptType={null} locked />);
    expect(screen.getByTestId("wallet-bar-locked")).toBeTruthy();
    expect(screen.getByTestId("wallet-bar").textContent).not.toContain("p2wpkh");
  });

  it("the actions call their handlers", () => {
    const onSend = vi.fn(), onCoins = vi.fn(), onLabels = vi.fn();
    render(<WalletBar {...base} onSend={onSend} onCoins={onCoins} onLabels={onLabels} />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(screen.getByRole("button", { name: "Coins" }));
    fireEvent.click(screen.getByRole("button", { name: "Labels" }));
    expect([onSend, onCoins, onLabels].map((f) => f.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it("the backend chip opens the read-only connection view without Continue", async () => {
    render(<WalletBar {...base} />);
    fireEvent.click(screen.getByRole("button", { name: /mempool\.space/ }));
    const dialog = screen.getByRole("dialog", { name: "Who sees this wallet" });
    expect(within(dialog).getByText("Exposed")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /Continue/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("no Receive button", () => {
    render(<WalletBar {...base} />);
    expect(screen.queryByRole("button", { name: /Receive/ })).toBeNull();
  });
});
